/**
 * Outbox event lifecycle (ADR-069).
 *
 *   pending     — ready to process (available_at <= now())
 *   processing  — claimed by a worker (available_at is the lease expiry)
 *   processed   — handler succeeded
 *   dead        — permanent failure (max retries or missing handler)
 *
 * `available_at` serves dual purpose:
 *   - status=pending: the earliest time the event is ready (retry backoff)
 *   - status=processing: the lease expiry (if not marked done by then, revert)
 */
export interface OutboxEvent {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'processed' | 'dead';
  attemptCount: number;
  availableAt: Date;
  processedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

/**
 * Handlers are called once per event, but at-least-once delivery means
 * the SAME event may be delivered multiple times (e.g., if the process
 * crashes between the handler succeeding and the DB update landing).
 *
 * Every handler MUST be idempotent — safe to run multiple times with
 * the same event data.
 */
export type EventHandler = (event: OutboxEvent) => Promise<void>;

export type EventHandlerRegistry = Map<string, EventHandler>;