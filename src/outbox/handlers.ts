import { logger } from '../logger.js';
import type { EventHandler, EventHandlerRegistry } from './types.js';

/**
 * No-op handler — logs the event and returns success.
 *
 * Phase 13 will replace these with real side effects:
 *   - InvoiceCreated → send merchant "invoice created" email
 *   - SettlementRecorded → send merchant + customer "payment received" email
 *   - RefundCompleted → send customer "refund arrived" email
 *
 * For now, having a registered handler prevents the dispatcher from
 * dead-lettering every event with "no handler registered" — which is
 * itself a signal that Phase 13 hasn't shipped yet.
 */
const noop: EventHandler = async (event) => {
  logger.info(
    {
      eventId: event.id,
      eventType: event.eventType,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
    },
    'outbox: no-op handler (Phase 13 will implement side effects)',
  );
};

export function buildDefaultHandlers(): EventHandlerRegistry {
  const handlers: EventHandlerRegistry = new Map();
  handlers.set('InvoiceCreated', noop);
  handlers.set('SettlementRecorded', noop);
  handlers.set('RefundCompleted', noop);
  handlers.set('InvoiceExpired', noop);
  return handlers;
}