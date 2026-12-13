import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { dispatchOnce, runOutboxDispatcher } from '../src/outbox/dispatcher.js';
import { emitEvent } from '../src/outbox/emitter.js';
import type {
  EventHandler,
  EventHandlerRegistry,
  OutboxEvent,
} from '../src/outbox/types.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE outbox_events`;
}

async function seedEvent(args: {
  eventType: string;
  aggregateType?: string;
  aggregateId?: string;
  payload?: Record<string, unknown>;
  status?: 'pending' | 'processing' | 'processed' | 'dead';
  attemptCount?: number;
  availableAt?: Date;
}): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`
    INSERT INTO outbox_events (
      event_type, aggregate_type, aggregate_id, payload, status, attempt_count, available_at
    ) VALUES (
      ${args.eventType},
      ${args.aggregateType ?? 'test'},
      ${args.aggregateId ?? crypto.randomUUID()},
      ${JSON.stringify(args.payload ?? {})}::jsonb,
      ${args.status ?? 'pending'},
      ${args.attemptCount ?? 0},
      ${args.availableAt ?? new Date()}
    )
    RETURNING id
  `;
  return row!.id;
}

async function readEvent(id: string): Promise<{
  status: string;
  attempt_count: number;
  last_error: string | null;
  available_at: Date;
  processed_at: Date | null;
}> {
  const [row] = await testSql<[{
    status: string;
    attempt_count: number;
    last_error: string | null;
    available_at: Date;
    processed_at: Date | null;
  }]>`
    SELECT status, attempt_count, last_error, available_at, processed_at
    FROM outbox_events WHERE id = ${id}
  `;
  return row!;
}

beforeAll(async () => {
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

// =============================================================================
// dispatchOnce — happy path
// =============================================================================

describe('outbox - dispatchOnce happy path', () => {
  it('processes a pending event via its handler and marks it processed', async () => {
    const seen: OutboxEvent[] = [];
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async (event) => { seen.push(event); }],
    ]);

    await seedEvent({ eventType: 'TestEvent', payload: { hello: 'world' } });
    const result = await dispatchOnce({ handlers });

    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.dead).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.eventType).toBe('TestEvent');
    expect(seen[0]!.payload).toEqual({ hello: 'world' });

    const [row] = await testSql<[{ status: string; processed_at: Date | null }]>`
      SELECT status, processed_at FROM outbox_events
    `;
    expect(row!.status).toBe('processed');
    expect(row!.processed_at).not.toBeNull();
  });

  it('processes multiple ready events in one batch', async () => {
    const seen: string[] = [];
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async (e) => { seen.push(e.id); }],
    ]);

    const id1 = await seedEvent({ eventType: 'TestEvent' });
    const id2 = await seedEvent({ eventType: 'TestEvent' });
    const id3 = await seedEvent({ eventType: 'TestEvent' });

    const result = await dispatchOnce({ handlers, batchSize: 10 });

    expect(result.processed).toBe(3);
    expect(seen).toHaveLength(3);
    expect(seen).toContain(id1);
    expect(seen).toContain(id2);
    expect(seen).toContain(id3);
  });

  it('ignores events whose available_at is in the future (backoff)', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => { throw new Error('should not run'); }],
    ]);

    await seedEvent({
      eventType: 'TestEvent',
      availableAt: new Date(Date.now() + 60_000),
    });
    const result = await dispatchOnce({ handlers });

    expect(result.processed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.dead).toBe(0);
  });

  it('returns zero counts when no events are ready', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>();
    const result = await dispatchOnce({ handlers });

    expect(result).toEqual({ processed: 0, failed: 0, dead: 0, skipped: 0 });
  });
});

// =============================================================================
// dispatchOnce — failure / retry / dead-letter
// =============================================================================

describe('outbox - failure handling', () => {
  it('schedules a retry when the handler throws', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => { throw new Error('boom'); }],
    ]);

    const id = await seedEvent({ eventType: 'TestEvent' });
    const result = await dispatchOnce({ handlers });

    expect(result.failed).toBe(1);
    expect(result.processed).toBe(0);

    const row = await readEvent(id);
    expect(row.status).toBe('pending');
    expect(row.attempt_count).toBe(1);
    expect(row.last_error).toContain('boom');
    // available_at should be ~5s in the future
    expect(row.available_at.getTime()).toBeGreaterThan(Date.now() + 4000);
    expect(row.available_at.getTime()).toBeLessThan(Date.now() + 6500);
  });

  it('backs off exponentially across successive failures', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => { throw new Error('boom'); }],
    ]);

    // Seed an event with attempt_count=2 (would be 3rd attempt)
    const id = await seedEvent({
      eventType: 'TestEvent',
      attemptCount: 2,
    });

    const result = await dispatchOnce({ handlers, maxAttempts: 10 });
    expect(result.failed).toBe(1);

    const row = await readEvent(id);
    expect(row.attempt_count).toBe(3);
    // Backoff for attempt 3 = 5s * 2^(3-1) = 20s
    const expectedMin = Date.now() + 18_000;
    const expectedMax = Date.now() + 22_000;
    expect(row.available_at.getTime()).toBeGreaterThan(expectedMin);
    expect(row.available_at.getTime()).toBeLessThan(expectedMax);
  });

  it('marks the event dead after max attempts', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => { throw new Error('boom'); }],
    ]);

    const id = await seedEvent({
      eventType: 'TestEvent',
      attemptCount: 4, // One more attempt and it hits the limit
    });

    const result = await dispatchOnce({ handlers, maxAttempts: 5 });
    expect(result.dead).toBe(1);

    const row = await readEvent(id);
    expect(row.status).toBe('dead');
    expect(row.attempt_count).toBe(5);
    expect(row.last_error).toContain('boom');
    expect(row.processed_at).not.toBeNull();
  });

  it('marks the event dead when no handler is registered', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>();

    const id = await seedEvent({ eventType: 'UnknownEvent' });
    const result = await dispatchOnce({ handlers });

    expect(result.dead).toBe(1);

    const row = await readEvent(id);
    expect(row.status).toBe('dead');
    expect(row.last_error).toContain('no handler registered');
    expect(row.processed_at).not.toBeNull();
  });
});

// =============================================================================
// Multi-worker safety (CAS claim)
// =============================================================================

describe('outbox - concurrent claim', () => {
  it('two workers racing on the same event: exactly one processes it', async () => {
    const seen: string[] = [];
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async (e) => { seen.push(e.id); }],
    ]);

    const id = await seedEvent({ eventType: 'TestEvent' });

    const [r1, r2] = await Promise.all([
      dispatchOnce({ handlers }),
      dispatchOnce({ handlers }),
    ]);

    const totalProcessed = r1.processed + r2.processed;
    expect(totalProcessed).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(id);
  });
});

// =============================================================================
// Stale lease recovery
// =============================================================================

describe('outbox - stale lease recovery', () => {
  it('reclaims a processing event whose lease has expired', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => {}],
    ]);

    // Simulate a crashed worker: event is 'processing' with a past lease
    const id = await seedEvent({
      eventType: 'TestEvent',
      status: 'processing',
      availableAt: new Date(Date.now() - 10_000),
    });

    const result = await dispatchOnce({ handlers });

    // The stale lease was reclaimed and the event processed
    expect(result.processed).toBe(1);

    const row = await readEvent(id);
    expect(row.status).toBe('processed');
  });

  it('does NOT reclaim a processing event whose lease is still valid', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async () => { throw new Error('should not run'); }],
    ]);

    await seedEvent({
      eventType: 'TestEvent',
      status: 'processing',
      availableAt: new Date(Date.now() + 30_000), // lease still active
    });

    const result = await dispatchOnce({ handlers });
    expect(result.processed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.dead).toBe(0);
  });
});

// =============================================================================
// runOutboxDispatcher loop
// =============================================================================

describe('outbox - dispatcher loop', () => {
  it('processes events across multiple iterations', async () => {
    const seen: string[] = [];
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async (e) => { seen.push(e.id); }],
    ]);

    await seedEvent({ eventType: 'TestEvent' });
    await seedEvent({ eventType: 'TestEvent' });
    await seedEvent({ eventType: 'TestEvent' });

    await runOutboxDispatcher({
      handlers,
      batchSize: 2, // force 2 iterations (2 + 1)
      pollIntervalMs: 50,
      maxIterations: 5,
    });

    expect(seen).toHaveLength(3);
  });

  it('stops cleanly when signal is aborted', async () => {
    const controller = new AbortController();
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>();

    // Abort immediately
    controller.abort();

    const start = Date.now();
    await runOutboxDispatcher({
      handlers,
      pollIntervalMs: 10_000,
      signal: controller.signal,
    });
    expect(Date.now() - start).toBeLessThan(500); // exited fast
  });

  it('respects maxIterations', async () => {
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>();
    let iterationCount = 0;

    await runOutboxDispatcher({
      handlers,
      pollIntervalMs: 10,
      maxIterations: 3,
      onIteration: () => { iterationCount++; },
    });

    expect(iterationCount).toBe(3);
  });
});

// =============================================================================
// emitEvent
// =============================================================================

describe('outbox - emitEvent', () => {
  it('creates a pending event ready for dispatch', async () => {
    const id = await emitEvent({
      eventType: 'TestEvent',
      aggregateType: 'test',
      aggregateId: crypto.randomUUID(),
      payload: { foo: 'bar' },
    });

    const [row] = await testSql<[{
      id: string;
      status: string;
      event_type: string;
      payload: Record<string, unknown>;
    }]>`
      SELECT id, status, event_type, payload FROM outbox_events WHERE id = ${id}
    `;
    expect(row!.status).toBe('pending');
    expect(row!.event_type).toBe('TestEvent');
    expect(row!.payload).toEqual({ foo: 'bar' });
  });

  it('emitEvent + dispatchOnce round-trip', async () => {
    const seen: string[] = [];
    const handlers: EventHandlerRegistry = new Map<string, EventHandler>([
      ['TestEvent', async (e) => { seen.push(e.id); }],
    ]);

    const id = await emitEvent({
      eventType: 'TestEvent',
      aggregateType: 'test',
      aggregateId: crypto.randomUUID(),
      payload: {},
    });

    await dispatchOnce({ handlers });

    expect(seen).toEqual([id]);

    const row = await readEvent(id);
    expect(row.status).toBe('processed');
  });
});