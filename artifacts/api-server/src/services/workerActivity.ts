// Process-local hints only. PostgreSQL still owns job ordering, leases and retries.
// Waking a worker never starts a second consumer or runs inside a caller's transaction.
const minute = 60_000;
export const idleSweepMs = 15 * minute;

export function workerActivity(clock = Date.now) {
  let chatUntil = 0;
  let maintenanceUntil = 0;
  let retryAt = Infinity;
  let nextSweep = 0;
  let nextChatSweep = 0;
  let inboxCheck = false;

  // Recover a missed enqueue signal on the next tick. Coalesce staff refreshes
  // across tabs without keeping unrelated maintenance active.
  function requestInboxCheck() {
    inboxCheck = true;
  }

  function wakeMaintenance() {
    maintenanceUntil = clock() + 2 * minute;
  }

  function scheduleRetry(delayMs: number) {
    retryAt = Math.min(retryAt, clock() + delayMs);
  }

  function wakeChat() {
    // A failed send currently backs off for at most 16s before the sixth attempt.
    chatUntil = clock() + 35_000;
    wakeMaintenance();
  }

  function chatDue() {
    const now = clock();
    const requested = inboxCheck;
    inboxCheck = false;
    if (now >= nextChatSweep || nextChatSweep - now > idleSweepMs) {
      nextChatSweep = now + idleSweepMs;
      return true;
    }
    return requested || process.env.FLYRAUDAH_IDLE_MODE === "off" || now < chatUntil;
  }

  function maintenanceDue() {
    const now = clock();
    if (now >= retryAt) {
      retryAt = Infinity;
      return true;
    }
    if (process.env.FLYRAUDAH_IDLE_MODE === "off") return true;
    if (now >= nextSweep || nextSweep - now > idleSweepMs) {
      nextSweep = now + idleSweepMs;
      return true;
    }
    return now < maintenanceUntil;
  }

  return { wakeChat, wakeMaintenance, scheduleRetry, requestInboxCheck, chatDue, maintenanceDue };
}

export const workers = workerActivity(() => Date.now());
