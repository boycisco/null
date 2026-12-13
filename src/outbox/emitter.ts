import { db } from '../db/index.js';
import { outboxEvents } from '../db/schema.js';
import type { OutboxEvent } from './types.js';

/**
 * A Drizzle connection handle — either the singleton `db` or a
 * transaction-scoped handle from `db.transaction(async (tx) => ...)`.
 *
 * The type is intentionally loose (`any` on `tx`) because Drizzle's
 * transaction type is a complex generic that varies slightly by driver.
 * Callers who need strictness can pass `tx` from a `db.transaction` block.
 */
/**
 * A Drizzle connection handle — either the singleton `db` or a
 * transaction-scoped handle from `db.transaction(async (tx) => ...)`.
 *
 * Drizzle's transaction type is a complex generic that varies by driver;
 * we capture it structurally via Parameters extraction instead of `any`.
 */
type DBConn =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface EmitArgs {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  /**
   * If provided, the insert happens inside this transaction. Callers
   * should ALWAYS provide `tx` when they're already inside a
   * transaction, so the outbox row commits or rolls back atomically
   * with the domain change (per DATABASE.md §16.1).
   */
  tx?: DBConn;
}

/**
 * Write an outbox event.
 *
 * Returns the new event's id.
 *
 * Idempotency: emitting the same event twice creates two rows. Handlers
 * are responsible for idempotency based on the event payload (e.g.,
 * "invoice X was paid" should be a no-op if invoice X is already paid).
 * If you need emit-side deduplication, include a unique correlation id
 * in the payload and check for it.
 */
export async function emitEvent(args: EmitArgs): Promise<string> {
  const conn = args.tx ?? db;
  const [row] = await conn
    .insert(outboxEvents)
    .values({
      eventType: args.eventType,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      payload: args.payload,
      status: 'pending',
      availableAt: new Date(),
    })
    .returning({ id: outboxEvents.id });
  if (!row) throw new Error('failed to emit outbox event');
  return row.id;
}

/**
 * Convenience helper for callers already inside a `db.transaction`.
 *
 *   await db.transaction(async (tx) => {
 *     await tx.insert(invoices).values(...);
 *     await emitInTx(tx, {
 *       eventType: 'InvoiceCreated',
 *       aggregateType: 'invoice',
 *       aggregateId: invoice.id,
 *       payload: { ... },
 *     });
 *   });
 */
export async function emitInTx(
  tx: DBConn,
  args: Omit<EmitArgs, 'tx'>,
): Promise<string> {
  return emitEvent({ ...args, tx });
}

export type { OutboxEvent };