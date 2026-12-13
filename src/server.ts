import { buildApp } from './app.js';
import { config, defaultSolanaRpcUrl } from './config.js';
import { logger } from './logger.js';
import { CoinGeckoPriceProvider } from './pricing/coingecko.js';
import { Web3JsSolanaRpc } from './solana/rpc-web3js.js';
import { JupiterSwapProvider } from './swaps/jupiter.js';

const start = async (): Promise<void> => {
  // Integration fix (2026-12-11): the RPC adapter is now ALWAYS configured.
  //
  // Previously, when ENABLE_LIVE_SUBMISSION=false, `rpc` was undefined and
  // buildApp defaulted to NoopSolanaRpc. That made /prepare fail with
  // INTERNAL_ERROR because buildDirectUsdcTransferPlan / buildSwapTransactionPlan
  // need `rpc.getLatestBlockhash` even to CONSTRUCT an unsigned transaction.
  //
  // ENABLE_LIVE_SUBMISSION is still honored as a safety gate — it controls
  // whether `/submit` broadcasts the signed transaction (see
  // submitSignedTransaction: if !enableLiveSubmission → LIVE_SUBMISSION_DISABLED).
  // The RPC reads (blockhash, ATA existence, account info) are safe in every
  // mode and are required for the app to function at all.
  const rpc = new Web3JsSolanaRpc({
    cluster: config.SOLANA_CLUSTER,
    endpoint: config.SOLANA_RPC_URL ?? defaultSolanaRpcUrl(config.SOLANA_CLUSTER),
  });

  const app = await buildApp({
    provider: new CoinGeckoPriceProvider(),
    swapProvider: new JupiterSwapProvider(),
    rpc,
  });

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
    logger.info(
      {
        port: config.PORT,
        host: config.HOST,
        env: config.NODE_ENV,
        cluster: config.SOLANA_CLUSTER,
        liveSubmission: config.ENABLE_LIVE_SUBMISSION,
      },
      'server started',
    );
  } catch (err) {
    logger.error({ err }, 'failed to start');
    process.exit(1);
  }

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
};

void start();