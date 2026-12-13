import 'dotenv/config';
import { config } from '../src/config.js';
import { closeDb } from '../src/db/index.js';
import { logger } from '../src/logger.js';
import { buildDefaultHandlers } from '../src/outbox/handlers.js';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';
import { WorkerSingletonLock } from '../src/workers/singleton-lock.js';
import { startWorkers } from '../src/workers/index.js';

const main = async (): Promise<void> => {
  const rpcEndpoint =
    config.SOLANA_RPC_URL ??
    (config.SOLANA_CLUSTER === 'devnet'
      ? 'https://api.devnet.solana.com'
      : 'https://api.mainnet-beta.solana.com');

  logger.info(
    {
      cluster: config.SOLANA_CLUSTER,
      rpcEndpoint,
      env: config.NODE_ENV,
      advisoryLockEnabled: config.WORKER_ADVISORY_LOCK_ENABLED,
    },
    'worker: bootstrapping',
  );

  // AUD-008: acquire singleton lock before starting worker loops. This
  // enforces the single-replica deployment topology documented in
  // docs/operations/DEPLOYMENT.md. Two worker processes against the same
  // DB would reconcile the same rows twice per cycle — safe via CAS, but
  // wasteful, and the in-process cooldown (AUD-021) would be split across
  // processes with no shared state.
  const lock = new WorkerSingletonLock();
  if (config.WORKER_ADVISORY_LOCK_ENABLED) {
    let acquired: boolean;
    try {
      acquired = await lock.acquire();
    } catch (err) {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        'worker: failed to acquire singleton lock — refusing to start',
      );
      process.exit(1);
    }
    if (!acquired) {
      logger.fatal(
        'worker: another worker instance holds the singleton lock — refusing to start. ' +
          'If this is intentional (e.g. a manual one-off), set WORKER_ADVISORY_LOCK_ENABLED=false.',
      );
      process.exit(1);
    }
  } else {
    logger.warn(
      'worker: WORKER_ADVISORY_LOCK_ENABLED=false — singleton lock bypassed; ' +
        'ensure no other worker process is running against this database',
    );
  }

  const rpc = new Web3JsSolanaRpc({
    cluster: config.SOLANA_CLUSTER,
    endpoint: rpcEndpoint,
  });

  const handlers = buildDefaultHandlers();

  const controller = new AbortController();
  const handle = startWorkers({
    rpc,
    handlers,
    signal: controller.signal,
  });

  const shutdown = async (signalName: string): Promise<void> => {
    logger.info({ signal: signalName }, 'worker: shutdown requested');
    controller.abort();
    try {
      await handle.done;
      logger.info('worker: all loops stopped cleanly');
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'worker: shutdown with errors',
      );
    }
    try {
      await lock.release();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'worker: singleton lock release failed (connection close will release)',
      );
    }
    try {
      await closeDb();
      logger.info('worker: database connection closed');
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'worker: DB close failed',
      );
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  try {
    await handle.done;
    // If we reach here without a signal, all loops exited on their own
    logger.info('worker: loops exited without signal');
    await lock.release();
    await closeDb();
    process.exit(0);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'worker: fatal error',
    );
    await lock.release().catch(() => {});
    await closeDb().catch(() => {});
    process.exit(1);
  }
};

void main();