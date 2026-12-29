import { afterEach, expect, it, vi } from "vitest";
import { workerActivity } from "../src/services/workerActivity";

afterEach(() => vi.unstubAllEnvs());

it("bounds idle sweeps while keeping the first tick and resuming work immediately", () => {
  let now = 0;
  const worker = workerActivity(() => now);
  let channel = 0, maintenance = 0;
  for (; now < 3_600_000; now += 1000) {
    if (worker.chatDue()) channel++;
    if (now % 60000 === 0 && worker.maintenanceDue()) maintenance++;
  }
  expect({channel, maintenance}).toEqual({channel: 4, maintenance: 4});
  now -= 10_000;
  expect(worker.chatDue()).toBe(false);
  expect(worker.maintenanceDue()).toBe(false);
  worker.wakeChat();
  expect(worker.chatDue()).toBe(true);
  expect(worker.maintenanceDue()).toBe(true);
  now += 17000;
  expect(worker.chatDue()).toBe(true);
});

it("keeps the minute checks active for pending work without polling chat every second", () => {
  let now = 0;
  const worker = workerActivity(() => now);
  worker.maintenanceDue();
  worker.chatDue();
  for (let i = 0; i < 30; i++) {
    worker.wakeMaintenance();
    now += 60001;
    expect(worker.maintenanceDue()).toBe(true);
    if ((i+1) % 15) expect(worker.chatDue()).toBe(false);
    else expect(worker.chatDue()).toBe(true);
  }
});

it("supports the original cadence as an operational fallback", () => {
  vi.stubEnv("FLYRAUDAH_IDLE_MODE", "off");
  const worker = workerActivity(() => 1);
  for (let i = 0; i < 5; i++) {
    expect(worker.chatDue()).toBe(true);
    expect(worker.maintenanceDue()).toBe(true);
  }
});
