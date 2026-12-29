import { AsyncLocalStorage } from "node:async_hooks";
import { db } from "@workspace/db";

type Executor = Pick<typeof db, "query" | "execute" | "select" | "insert" | "update" | "delete">;
type Turn = { executor: Executor; afterCommit: Array<() => void> };
const context = new AsyncLocalStorage<Turn>();

// All intake/review writes share the caller's transaction, including nested
// booking creation. AsyncLocalStorage isolates simultaneous requests.
export const registrationDb = new Proxy({} as Executor, {
  get(_target, key) {
    const executor = context.getStore()?.executor ?? db;
    const value = Reflect.get(executor, key);
    return typeof value === "function" ? value.bind(executor) : value;
  },
});

export async function registrationTransaction<T>(action: () => Promise<T>): Promise<T> {
  if (context.getStore()) return action();
  const afterCommit: Turn["afterCommit"] = [];
  const result = await db.transaction((executor) => context.run({ executor, afterCommit }, action));
  for (const launch of afterCommit) launch();
  return result;
}

/** Launch detached work only once the outer transaction has committed. */
export function afterRegistrationCommit(launch: () => void) {
  const turn = context.getStore();
  if (turn) turn.afterCommit.push(launch);
  else launch();
}

/** A failed worker attempt can roll back to its savepoint and commit retry metadata. */
export function registrationCommitCheckpoint() {
  const callbacks = context.getStore()?.afterCommit;
  const length = callbacks?.length ?? 0;
  return () => { if (callbacks) callbacks.length = length; };
}

/** Exit any active registrationTransaction AsyncLocalStorage scope (for detached post-commit work). */
export function runOutsideTransaction<T>(fn: () => T): T {
  return context.exit(fn);
}
