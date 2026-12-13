import { and, eq, lte } from 'drizzle-orm';
import { db } from '../db/index.js';
import { outboxEvents } from '../db/schema.js';
import { logger } from '../logger.js';
import type {
  EventHandlerRegistry,
  OutboxEvent,
} from './types.js';

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 5000;
const PROCESSING_LEASE_MS = 60_000;

function toEvent(row: typeof outboxEvents.$inferSelect): OutboxEvent {
  return {
    id: row.id,
    eventType: row.eventType,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    payload: row.payload as Record<string, unknown>,
    status: row.status as OutboxEvent['status'],
    attemptCount: row.attemptCount,
    availableAt: row.availableAt,
    processedAt: row.processedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
  };
}

export interface DispatchResult {
  processed: number;
  failed: number;
  dead: number;
  skipped: number;
}

/**
 * Reset `processing` events whose lease has expired back to `pending`.
 *
 * Protects against worker crashes: if a worker claimed an event and then
 * died before marking it done, the event would be stuck in `processing`
 * forever. This function returns those to `pending` so another worker
 * (or the same worker on its next iteration) can retry.
 */
async function reclaimStaleLeases(): Promise<number> {
  const now = new Date();
  const rows = await db
    .update(outboxEvents)
    .set({ status: 'pending' })
    .where(
      and(
        eq(outboxEvents.status, 'processing'),
        lte(outboxEvents.availableAt, now),
      ),
    )
    .returning({ id: outboxEvents.id });
  return rows.length;
}

/**
 * Run one dispatch pass.
 *
 * Flow:
 *   1. Reclaim stale leases (crashed workers)
 *   2. Select up to `batchSize` pending events ready to process
 *   3. For each: try to claim via UPDATE...WHERE status='pending'
 *   4. If claimed, call handler → mark processed / failed / dead
 *   5. If not claimed (another worker got it), skip
 *
 * Returns counts for logging/testing.
 */
export async function dispatchOnce(args: {
  handlers: EventHandlerRegistry;
  batchSize?: number;
  maxAttempts?: number;
}): Promise<DispatchResult> {
  const batchSize = args.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxAttempts = args.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  await reclaimStaleLeases();

  const now = new Date();
  const candidates = await db
    .select()
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.status, 'pending'),
        lte(outboxEvents.availableAt, now),
      ),
    )
    .limit(batchSize);

  let processed = 0;
  let failed = 0;
  let dead = 0;
  let skipped = 0;

  for (const row of candidates) {
    const event = toEvent(row);
    const leaseUntil = new Date(Date.now() + PROCESSING_LEASE_MS);

    // Claim: CAS from 'pending' to 'processing'. If 0 rows updated, another
    // worker claimed it between our SELECT and this UPDATE.
    const [claimed] = await db
      .update(outboxEvents)
      .set({ status: 'processing', availableAt: leaseUntil })
      .where(
        and(
          eq(outboxEvents.id, event.id),
          eq(outboxEvents.status, 'pending'),
        ),
      )
      .returning();
    if (!claimed) {
      skipped++;
      continue;
    }

    const handler = args.handlers.get(event.eventType);
    if (!handler) {
      logger.warn(
        { eventId: event.id, eventType: event.eventType },
        'no handler for outbox event',
      );
      await db
        .update(outboxEvents)
        .set({
          status: 'dead',
          lastError: `no handler registered for ${event.eventType}`,
          processedAt: new Date(),
        })
        .where(eq(outboxEvents.id, event.id));
      dead++;
      continue;
    }

    try {
      await handler(event);
      await db
        .update(outboxEvents)
        .set({ status: 'processed', processedAt: new Date() })
        .where(eq(outboxEvents.id, event.id));
      processed++;
    } catch (err) {
      const newAttemptCount = event.attemptCount + 1;
      const errMessage = err instanceof Error ? err.message : String(err);

      if (newAttemptCount >= maxAttempts) {
        await db
          .update(outboxEvents)
          .set({
            status: 'dead',
            attemptCount: newAttemptCount,
            lastError: errMessage.slice(0, 1000),
            processedAt: new Date(),
          })
          .where(eq(outboxEvents.id, event.id));
        logger.error(
          { eventId: event.id, eventType: event.eventType, err: errMessage },
          'outbox event permanently failed',
        );
        dead++;
      } else {
        const backoffMs = BACKOFF_BASE_MS * Math.pow(2, newAttemptCount - 1);
        await db
          .update(outboxEvents)
          .set({
            status: 'pending',
            attemptCount: newAttemptCount,
            lastError: errMessage.slice(0, 1000),
            availableAt: new Date(Date.now() + backoffMs),
          })
          .where(eq(outboxEvents.id, event.id));
        logger.warn(
          {
            eventId: event.id,
            eventType: event.eventType,
            attemptCount: newAttemptCount,
            backoffMs,
          },
          'outbox event retry scheduled',
        );
        failed++;
      }
    }
  }

  return { processed, failed, dead, skipped };
}

/**
 * Run the dispatcher in a loop.
 *
 * Terminates when:
 *   - `signal` is aborted (SIGTERM/SIGINT graceful shutdown), OR
 *   - `maxIterations` is reached (for tests)
 *
 * Each iteration:
 *   - Runs one dispatchOnce
 *   - If a full batch was processed, immediately continues (likely more ready)
 *   - Otherwise waits `pollIntervalMs` (interrupted by abort)
 */
export async function runOutboxDispatcher(args: {
  handlers: EventHandlerRegistry;
  pollIntervalMs?: number;
  batchSize?: number;
  maxAttempts?: number;
  maxIterations?: number;
  signal?: AbortSignal;
  onIteration?: (result: DispatchResult, iteration: number) => void;
}): Promise<void> {
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let iteration = 0;

  while (true) {
    if (args.signal?.aborted) return;
    if (args.maxIterations !== undefined && iteration >= args.maxIterations) {
      return;
    }

    // AUD-012: wrap dispatchOnce in try/catch so a transient DB error
    // (e.g., connection drop, deadlock) doesn't propagate up through
    // Promise.all and terminate every worker process. Log, back off one
    // poll interval, continue.
    let result: DispatchResult;
    try {
      result = await dispatchOnce({
        handlers: args.handlers,
        ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        ...(args.maxAttempts !== undefined
          ? { maxAttempts: args.maxAttempts }
          : {}),
      });
    } catch (err) {
      iteration++;
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          iteration,
        },
        'outbox dispatcher: iteration crashed, continuing',
      );
      args.onIteration?.(
        { processed: 0, failed: 0, dead: 0, skipped: 0 },
        iteration,
      );
      await new Promise<void>((resolve) => {
        if (args.signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, pollIntervalMs);
        args.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      continue;
    }

    iteration++;
    args.onIteration?.(result, iteration);

    const totalProcessed = result.processed + result.failed + result.dead;
    const wasFull = totalProcessed >= (args.batchSize ?? DEFAULT_BATCH_SIZE);
    if (wasFull) continue;

    await new Promise<void>((resolve) => {
      // Race guard: if the signal aborted between the last iteration
      // check and now, `addEventListener` will never fire (already-aborted
      // signals don't replay). Check first.
      if (args.signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, pollIntervalMs);
      args.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
}