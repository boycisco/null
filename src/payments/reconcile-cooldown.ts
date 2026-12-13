/**
 * AUD-021: in-memory cooldown gate for opportunistic reconcile triggered
 * by HTTP status polling.
 *
 * Without this, every `GET /pay/.../attempt/:id` or `GET /refunds/:id/status`
 * during a normal 5-second customer poll cycle invokes `rpc.getTransaction`,
 * causing 1:1 HTTP-to-RPC amplification. Under adversarial polling (e.g.
 * 20 req/s) this exhausts RPC rate limits.
 *
 * Single-node map. If the API scales to multiple replicas, this becomes a
 * Redis key with TTL. Until then, in-process state is correct: each replica
 * coalesces its own incoming polling traffic.
 */
const DEFAULT_COOLDOWN_MS = 5_000;
const lastReconciled = new Map<string, number>();

/**
 * Returns true if the given key hasn't been reconciled within the
 * cooldown window. Records the current timestamp when it returns true.
 */
export function shouldReconcile(
  key: string,
  cooldownMs: number = DEFAULT_COOLDOWN_MS,
): boolean {
  const now = Date.now();
  const last = lastReconciled.get(key);
  if (last !== undefined && now - last < cooldownMs) {
    return false;
  }
  lastReconciled.set(key, now);
  return true;
}

/**
 * Clear the cooldown state for one key, or all keys.
 * Exposed for tests — do not call from production code.
 */
export function resetReconcileCooldown(key?: string): void {
  if (key === undefined) lastReconciled.clear();
  else lastReconciled.delete(key);
}