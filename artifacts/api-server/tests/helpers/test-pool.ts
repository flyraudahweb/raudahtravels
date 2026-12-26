interface TestPool {
  on(event: "connect" | "remove", listener: (client: object) => void): unknown;
  off(event: "connect" | "remove", listener: (client: object) => void): unknown;
  end(): Promise<void>;
}

// Attach before the first query. pg-pool can resolve end() after starting
// client shutdown, but emits "remove" only after each client has closed.
export function trackTestPool(pool: TestPool) {
  const open = new Set<object>();
  let drained: (() => void) | undefined;
  const connected = (client: object) => { open.add(client); };
  const removed = (client: object) => {
    open.delete(client);
    if (!open.size) drained?.();
  };
  pool.on("connect", connected);
  pool.on("remove", removed);

  return async () => {
    try {
      await pool.end();
      if (open.size) {
        await new Promise<void>((resolve) => { drained = resolve; });
      }
    } finally {
      pool.off("connect", connected);
      pool.off("remove", removed);
    }
  };
}
