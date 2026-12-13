import { logger } from '../logger.js';
import type { EventHandlerRegistry } from '../outbox/types.js';
import { runOutboxDispatcher } from '../outbox/dispatcher.js';
import type { SolanaRpc } from '../solana/rpc.js';
import { runReconcileWorker } from './reconcile.js';
import { runExpiryWorker } from './expiry.js';

export interface StartWorkersArgs {
  rpc: SolanaRpc;
  handlers: EventHandlerRegistry;
  /** Optional tuning overrides for tests. */
  outboxPollIntervalMs?: number;
  reconcilePollIntervalMs?: number;
  expiryPollIntervalMs?: number;
  /** If undefined, workers run forever until `signal` is aborted. */
  signal?: AbortSignal;
  /** If set, each worker stops after this many iterations (tests only). */
  maxIterations?: number;
}

export interface WorkerHandle {
  /** Resolves when all workers have stopped. */
  done: Promise<void>;
  /** Abort signal that stops all workers when triggered. */
  stop: () => void;
}

/**
 * Start all background workers.
 *
 * Returns a `WorkerHandle` with:
 *   - `done`: a promise that resolves when all loops have exited.
 *   - `stop()`: trigger graceful shutdown of all loops.
 *
 * The workers run in parallel via `Promise.all`. If any worker throws
 * fatally (not just a per-iteration error — those are caught internally),
 * the process-level rejection is logged and propagated.
 */
export function startWorkers(args: StartWorkersArgs): WorkerHandle {
  const controller = new AbortController();
  const signal = args.signal ?? controller.signal;

  logger.info('workers: starting outbox, reconcile, expiry');

  const promises: Promise<void>[] = [];

  // Outbox dispatcher
  promises.push(
    runOutboxDispatcher({
      handlers: args.handlers,
      ...(args.outboxPollIntervalMs !== undefined
        ? { pollIntervalMs: args.outboxPollIntervalMs }
        : {}),
      ...(args.maxIterations !== undefined
        ? { maxIterations: args.maxIterations }
        : {}),
      signal,
      onIteration: (result, iteration) => {
        if (
          result.processed > 0 ||
          result.failed > 0 ||
          result.dead > 0
        ) {
          logger.debug(
            {
              iteration,
              processed: result.processed,
              failed: result.failed,
              dead: result.dead,
            },
            'workers: outbox iteration',
          );
        }
      },
    }).catch((err) => {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), worker: 'outbox' },
        'workers: outbox crashed',
      );
      throw err;
    }),
  );

  // Reconcile worker
  promises.push(
    runReconcileWorker({
      rpc: args.rpc,
      ...(args.reconcilePollIntervalMs !== undefined
        ? { pollIntervalMs: args.reconcilePollIntervalMs }
        : {}),
      ...(args.maxIterations !== undefined
        ? { maxIterations: args.maxIterations }
        : {}),
      signal,
      onIteration: (result, iteration) => {
        if (
          result.attemptsChanged > 0 ||
          result.refundsChanged > 0 ||
          result.errors > 0
        ) {
          logger.debug(
            {
              iteration,
              attemptsTried: result.attemptsTried,
              attemptsChanged: result.attemptsChanged,
              refundsTried: result.refundsTried,
              refundsChanged: result.refundsChanged,
              errors: result.errors,
            },
            'workers: reconcile iteration',
          );
        }
      },
    }).catch((err) => {
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          worker: 'reconcile',
        },
        'workers: reconcile crashed',
      );
      throw err;
    }),
  );

  // Expiry worker
  promises.push(
    runExpiryWorker({
      ...(args.expiryPollIntervalMs !== undefined
        ? { pollIntervalMs: args.expiryPollIntervalMs }
        : {}),
      ...(args.maxIterations !== undefined
        ? { maxIterations: args.maxIterations }
        : {}),
      signal,
      onIteration: (result, iteration) => {
        if (
          result.invoicesExpired > 0 ||
          result.attemptsExpired > 0 ||
          result.refundsExpired > 0 ||
          result.quotesExpired > 0 ||
          result.retentionPruned > 0 ||
          result.errors > 0
        ) {
          logger.debug(
            {
              iteration,
              invoicesExpired: result.invoicesExpired,
              attemptsExpired: result.attemptsExpired,
              refundsExpired: result.refundsExpired,
              quotesExpired: result.quotesExpired,
              retentionPruned: result.retentionPruned,
              errors: result.errors,
            },
            'workers: expiry iteration',
          );
        }
      },
    }).catch((err) => {
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          worker: 'expiry',
        },
        'workers: expiry crashed',
      );
      throw err;
    }),
  );

  const done = Promise.all(promises).then(() => {
    logger.info('workers: all loops stopped');
  });

  return {
    done,
    stop: () => controller.abort(),
  };
}