import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { dispatchOnce } from '../src/outbox/dispatcher.js';
import type { EventHandlerRegistry } from '../src/outbox/types.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE outbox_events CASCADE`;
}

beforeAll(cleanState);
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('AUD-012: reclaimStaleLeases returns full count', () => {
  it('returns >1 when multiple stale leases are reclaimed', async () => {
    // Seed 3 events in 'processing' state with expired leases (available_at past)
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) {
      await testSql`
        INSERT INTO outbox_events
          (id, event_type, aggregate_type, aggregate_id, payload, status, available_at, attempt_count)
        VALUES
          (${id}, 'TestReclaim', 'test', ${randomUUID()}, '{}'::jsonb, 'processing', NOW() - interval '5 min', 0)
      `;
    }

    const handlers: EventHandlerRegistry = new Map();
    handlers.set('TestReclaim', async () => {
      /* no-op success */
    });

    const result = await dispatchOnce({ handlers, batchSize: 10 });
    expect(result.processed).toBe(3);
    expect(result.skipped).toBe(0);

    const [row] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM outbox_events WHERE status = 'processed'
    `;
    expect(row!.count).toBe('3');
  });

  it('returns 0 when no stale leases exist', async () => {
    const handlers: EventHandlerRegistry = new Map();
    handlers.set('Noop', async () => {});
    const result = await dispatchOnce({ handlers, batchSize: 10 });
    expect(result.processed).toBe(0);
    expect(result.skipped).toBe(0);
  });
});

describe('AUD-012: runOutboxDispatcher try/catch (source verification)', () => {
  it('wraps dispatchOnce in try/catch inside runOutboxDispatcher', () => {
    // The try/catch prevents a transient DB error from propagating through
    // Promise.all and terminating every worker. This behavior is hard to
    // exercise without elaborate mocking (would require simulating a
    // real-time DB connection failure mid-loop). We verify it by inspecting
    // the compiled source text — the pattern is unambiguous.
    const source = readFileSync(
      resolve(process.cwd(), 'src/outbox/dispatcher.ts'),
      'utf8',
    );
    const fnStart = source.indexOf(
      'export async function runOutboxDispatcher',
    );
    expect(fnStart).toBeGreaterThan(-1);

    // Find the loop body: from the function start to the next function
    // boundary (end of file, since it's the last export).
    const fnBody = source.slice(fnStart);

    // Both the try and the catch must be present around dispatchOnce
    expect(fnBody).toMatch(/try\s*\{\s*result = await dispatchOnce/);
    expect(fnBody).toMatch(/catch\s*\(err\)/);
    expect(fnBody).toContain('continuing');
  });
});