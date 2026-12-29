import { afterEach, expect, it, vi } from "vitest";
vi.mock("@workspace/db", () => ({
  db: {},
  bookingsTable: {},
  otaBookingsTable: {},
  otaEventsTable: {},
  siteSettingsTable: {},
  otaDuffelEventsTable: {},
  otaPaymentJobsTable: {},
}));
vi.mock("../src/utils/email", () => ({ sendEmail: vi.fn() }));
vi.mock("../src/lib/logger", () => ({ logger: { warn: vi.fn() } }));
import { startOtaMaintenance } from "../src/services/ota/maintenance";
import { workerActivity } from "../src/services/workerActivity";

afterEach(() => vi.useRealTimers());
it("checks at startup and after writes, falls back to every minute on probe failure, and stops", async () => {
  vi.useFakeTimers();
  const workers = workerActivity();
  const work = vi.fn().mockResolvedValue(undefined);
  const probe = vi.fn().mockResolvedValue({ chat: false, maintenance: false });
  const stop = startOtaMaintenance([{ name: "test", run: work }], probe, workers);
  try {
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(work).toHaveBeenCalledTimes(1);
    workers.wakeMaintenance();
    probe.mockRejectedValueOnce(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(work).toHaveBeenCalledTimes(2);
    expect(workers.chatDue()).toBe(true);
    expect(workers.chatDue()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(work).toHaveBeenCalledTimes(3);
    probe.mockResolvedValue({ chat: false, maintenance: true });
    workers.wakeMaintenance();
    await vi.advanceTimersByTimeAsync(4 * 60000);
    expect(work).toHaveBeenCalledTimes(7);
  } finally {
    stop();
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(work).toHaveBeenCalledTimes(7);
});
it("keeps independent OTA stages running while another stage is blocked or fails", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const slow = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const failing = vi.fn().mockRejectedValue(new Error("Supplier unavailable"));
  const notifications = vi.fn().mockResolvedValue(undefined);
  const stop = startOtaMaintenance([
    { name: "slow payments", run: slow },
    { name: "failed supplier", run: failing },
    { name: "notifications", run: notifications },
  ]);
  try {
    await vi.advanceTimersByTimeAsync(60000);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(notifications).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    release();
  }
  await vi.advanceTimersByTimeAsync(60000);
  expect(notifications).toHaveBeenCalledTimes(2);
});

it("keeps expiring package holds while a reminder email is blocked", async () => {
  vi.useFakeTimers();
  const holds = await import("../src/services/payments/packageHolds");
  let release!: () => void;
  const reminder = vi.spyOn(holds, "maintainReminders").mockImplementation(() =>
    new Promise<void>(resolve => { release = resolve; }));
  const expiry = vi.spyOn(holds, "maintainPackageHolds").mockResolvedValue();
  const stop = startOtaMaintenance();
  try {
    await vi.advanceTimersByTimeAsync(120000);
    expect(reminder).toHaveBeenCalledTimes(1);
    expect(expiry).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    release?.();
    vi.restoreAllMocks();
  }
});
