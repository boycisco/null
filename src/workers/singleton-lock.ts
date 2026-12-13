import postgres from 'postgres';
import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * AUD-008: enforce single-replica worker deployment via Postgres advisory
 * lock.
 *
 * V1 topology is single-replica (see docs/operations/DEPLOYMENT.md). The
 * reconcile worker uses deterministic ordering and CAS transitions, so a
 * second replica cannot corrupt state — but it wastes RPC calls, doubles
 * the reconcile cooldown window (in-process only, per AUD-021), and can
 * cause the same attempt to be reconciled twice in the same cycle.
 *
 * Advisory locks in Postgres are session-scoped: the lock is held by the
 * connection that acquired it and released automatically when that
 * connection closes (process exit, SIGKILL, network drop). This makes the
 * primitive crash-safe without a lease table or heartbeat.
 *
 * Uses a dedicated `postgres()` client (max=1) held for the worker's
 * lifetime. The shared `sql` pool is unusable for advisory locks because
 * pool connections are freely recycled between calls — the lock would
 * bind to an arbitrary pool connection and could be released when the
 * pool closes it.
 */
const WORKER_LOCK_ID = 0x6e756c6c; // arbitrary constant ("null" hex)

export class WorkerSingletonLock {
  private client: postgres.Sql | null = null;
  private locked = false;

  /**
   * Attempt to acquire the worker singleton lock.
   *
   * Returns true if acquired (this process is the sole worker).
   * Returns false if another worker already holds the lock.
   * Throws on connection failure (caller should treat as fatal).
   */
  async acquire(): Promise<boolean> {
    if (this.locked) return true;

    this.client = postgres(config.DATABASE_URL, {
      max: 1,
      onnotice: () => {},
    });

    try {
      const rows = await this.client<[{ locked: boolean }]>`
        SELECT pg_try_advisory_lock(${WORKER_LOCK_ID}) AS locked
      `;
      const gotLock = rows[0]?.locked === true;
      this.locked = gotLock;

      if (!gotLock) {
        // Release the unused connection immediately.
        await this.client.end().catch(() => {});
        this.client = null;
        logger.warn(
          { lockId: WORKER_LOCK_ID },
          'worker singleton lock not acquired (another worker is running)',
        );
      } else {
        logger.info(
          { lockId: WORKER_LOCK_ID },
          'worker singleton lock acquired',
        );
      }
      return gotLock;
    } catch (err) {
      if (this.client) {
        await this.client.end().catch(() => {});
        this.client = null;
      }
      this.locked = false;
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          lockId: WORKER_LOCK_ID,
        },
        'worker singleton lock acquisition failed',
      );
      throw err;
    }
  }

  /**
   * Release the lock explicitly. Idempotent. Also implicitly released on
   * process exit when the client connection closes.
   */
  async release(): Promise<void> {
    if (!this.locked || !this.client) return;

    try {
      await this.client`SELECT pg_advisory_unlock(${WORKER_LOCK_ID})`;
    } catch (err) {
      // Best-effort — the connection close will release the lock anyway.
      logger.warn(
        {
          err: err instanceof Error ? err.message : String(err),
          lockId: WORKER_LOCK_ID,
        },
        'worker singleton lock release failed (connection close will release)',
      );
    } finally {
      await this.client.end().catch(() => {});
      this.client = null;
      this.locked = false;
    }
  }
}