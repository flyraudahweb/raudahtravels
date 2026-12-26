import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { trackTestPool } from "./helpers/test-pool";

it("waits for every client to close even if pool.end resolves first", async () => {
  const pool = Object.assign(new EventEmitter(), { end: vi.fn(async () => {}) });
  const close = trackTestPool(pool);
  const first = {}, last = {};
  pool.emit("connect", first);
  pool.emit("connect", last);
  const stopPostgres = vi.fn();
  const shutdown = close().then(stopPostgres);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(pool.end).toHaveBeenCalledOnce();
  expect(stopPostgres).not.toHaveBeenCalled();
  pool.emit("remove", first);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(stopPostgres).not.toHaveBeenCalled();
  pool.emit("remove", last);
  await shutdown;
  expect(stopPostgres).toHaveBeenCalledOnce();
  expect(pool.listenerCount("remove")).toBe(0);
  expect(pool.listenerCount("connect")).toBe(0);
});

it("handles clients removed during shutdown and surfaces pool errors", async () => {
  const client = {};
  const pool = Object.assign(new EventEmitter(), { end: vi.fn(async () => {}) });
  pool.end.mockImplementationOnce(async () => { pool.emit("remove", client); });
  const close = trackTestPool(pool);
  pool.emit("connect", client);
  await close();
  pool.end.mockRejectedValueOnce(new Error("pool shutdown failed"));
  await expect(trackTestPool(pool)()).rejects.toThrow("pool shutdown failed");
});
