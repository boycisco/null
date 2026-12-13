import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { buildDefaultHandlers } from '../src/outbox/handlers.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { startWorkers } from '../src/workers/index.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
  await testSql`TRUNCATE outbox_events`;
}

beforeAll(async () => {
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('workers - orchestrator', () => {
  it('starts all three workers and resolves when maxIterations reached', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const handle = startWorkers({
      rpc,
      handlers: buildDefaultHandlers(),
      outboxPollIntervalMs: 10,
      reconcilePollIntervalMs: 10,
      expiryPollIntervalMs: 10,
      maxIterations: 2,
    });

    // Should resolve cleanly after all loops hit maxIterations
    await expect(handle.done).resolves.toBeUndefined();
  });

  it('stops cleanly when stop() is called', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const handle = startWorkers({
      rpc,
      handlers: buildDefaultHandlers(),
      outboxPollIntervalMs: 10,
      reconcilePollIntervalMs: 10,
      expiryPollIntervalMs: 10,
    });

    // Stop immediately
    handle.stop();

    const start = Date.now();
    await handle.done;
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);
  });

  it('respects an externally provided abort signal', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const controller = new AbortController();
    const handle = startWorkers({
      rpc,
      handlers: buildDefaultHandlers(),
      outboxPollIntervalMs: 60_000,
      reconcilePollIntervalMs: 60_000,
      expiryPollIntervalMs: 60_000,
      signal: controller.signal,
    });

    // Abort after a tiny delay to prove it responds to external signals
    setTimeout(() => controller.abort(), 50);

    const start = Date.now();
    await handle.done;
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it('processes a pending outbox event emitted during the run', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    // Seed an event
    await testSql`
      INSERT INTO outbox_events (
        event_type, aggregate_type, aggregate_id, payload, status, available_at
      )
      VALUES (
        'InvoiceCreated', 'invoice', ${crypto.randomUUID()},
        '{}'::jsonb, 'pending', NOW()
      )
    `;

    const handle = startWorkers({
      rpc,
      handlers: buildDefaultHandlers(),
      outboxPollIntervalMs: 10,
      reconcilePollIntervalMs: 10,
      expiryPollIntervalMs: 10,
      maxIterations: 5,
    });

    await handle.done;

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM outbox_events WHERE event_type = 'InvoiceCreated' LIMIT 1
    `;
    expect(row!.status).toBe('processed');
  });
});