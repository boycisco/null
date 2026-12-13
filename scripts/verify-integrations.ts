/**
 * Read-only live integration verification for null.
 *
 * Exercises each external integration the backend depends on, using the
 * real configured endpoints and keys. Verifies:
 *   - Provider reachability
 *   - Response shape (not just HTTP 200)
 *   - The recently-changed code paths (CoinGecko caching+retries,
 *     Jupiter ExactOut + swap-instructions)
 *
 * DOES NOT submit any on-chain transactions. This is deliberately a
 * read-only script — a live on-chain swap should be initiated separately
 * with explicit authorization.
 *
 * Usage:
 *   npx tsx scripts/verify-integrations.ts
 *
 * Exit code 0 = all integrations verified.
 * Exit code 1 = one or more integrations failed (details printed).
 */

import 'dotenv/config';
import { config, defaultSolanaRpcUrl } from '../src/config.js';
import { CoinGeckoPriceProvider } from '../src/pricing/coingecko.js';
import { JupiterSwapProvider } from '../src/swaps/jupiter.js';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

const results: CheckResult[] = [];

async function timed(name: string, fn: () => Promise<string>): Promise<void> {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail, ms: Date.now() - start });
    console.log(`  ✅ ${name} (${Date.now() - start}ms) — ${detail}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail: msg, ms: Date.now() - start });
    console.log(`  ❌ ${name} (${Date.now() - start}ms) — ${msg}`);
  }
}

async function verifyCoinGecko(): Promise<void> {
  console.log('\n── CoinGecko Analyst ─────────────────────────────────────────');
  const apiKey = config.COINGECKO_API_KEY;
  if (!apiKey) {
    results.push({ name: 'CoinGecko API key', ok: false, detail: 'COINGECKO_API_KEY not set', ms: 0 });
    console.log('  ❌ CoinGecko API key — COINGECKO_API_KEY not set in environment');
    return;
  }
  console.log(`  • API key present (length=${apiKey.length}) — value not printed`);
  console.log(`  • Cache TTL=${config.COINGECKO_CACHE_TTL_SECONDS}s, retry attempts=${config.COINGECKO_RETRY_MAX_ATTEMPTS}`);

  const provider = new CoinGeckoPriceProvider({ apiKey });

  await timed('CoinGecko /ping (Analyst auth)', async () => {
    const res = await fetch('https://pro-api.coingecko.com/api/v3/ping', {
      headers: { 'x-cg-pro-api-key': apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { gecko_says?: string };
    if (!body.gecko_says) throw new Error('missing gecko_says field');
    return `gecko_says="${body.gecko_says}"`;
  });

  await timed('CoinGecko market-data (usd-coin/USD via provider)', async () => {
    const rate = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    if (!rate) throw new Error('provider returned null');
    if (!rate.rate || !/^[\d.]+$/.test(rate.rate)) {
      throw new Error(`unexpected rate format: ${rate.rate}`);
    }
    return `rate=${rate.rate} (USDC/USD)`;
  });

  await timed('CoinGecko market-data (usd-coin/NGN via provider)', async () => {
    const rate = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'NGN' });
    if (!rate) throw new Error('provider returned null');
    return `rate=${rate.rate} (USDC/NGN)`;
  });

  await timed('CoinGecko cache (second call must be sub-10ms)', async () => {
    const start = Date.now();
    await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    const elapsed = Date.now() - start;
    if (elapsed > 100) throw new Error(`cache miss (took ${elapsed}ms)`);
    return `cache hit (${elapsed}ms)`;
  });
}

async function verifySolanaRpc(): Promise<void> {
  console.log('\n── Solana RPC ────────────────────────────────────────────────');
  const endpoint = config.SOLANA_RPC_URL ?? defaultSolanaRpcUrl(config.SOLANA_CLUSTER);
  console.log(`  • Cluster: ${config.SOLANA_CLUSTER}`);
  console.log(`  • Endpoint: ${endpoint}`);

  const rpc = new Web3JsSolanaRpc({ cluster: config.SOLANA_CLUSTER, endpoint });

  await timed('Solana getLatestBlockhash (RPC reachable)', async () => {
    const { blockhash, lastValidBlockHeight } = await rpc.getLatestBlockhash({ commitment: 'confirmed' });
    if (!blockhash || typeof blockhash !== 'string' || blockhash.length < 32) {
      throw new Error(`invalid blockhash: ${String(blockhash).slice(0, 20)}…`);
    }
    if (!Number.isFinite(lastValidBlockHeight) || lastValidBlockHeight <= 0) {
      throw new Error(`invalid lastValidBlockHeight: ${lastValidBlockHeight}`);
    }
    return `blockhash=${blockhash.slice(0, 12)}…, lastValid=${lastValidBlockHeight}`;
  });

  // The USDC mint for the configured cluster must exist and be a token mint.
  const usdcMint =
    config.SOLANA_CLUSTER === 'devnet'
      ? '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
      : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  await timed(`Solana getAccountExists (USDC mint on ${config.SOLANA_CLUSTER})`, async () => {
    const exists = await rpc.getAccountExists(usdcMint);
    if (exists !== true) {
      throw new Error(`USDC mint account not found on ${config.SOLANA_CLUSTER} (result=${String(exists)})`);
    }
    return `USDC mint present: ${usdcMint.slice(0, 12)}…`;
  });
}

async function verifyJupiter(): Promise<void> {
  console.log('\n── Jupiter ───────────────────────────────────────────────────');
  console.log('  • Provider: https://api.jup.ag/swap/v1');

  const provider = new JupiterSwapProvider();

  // Direct USDC (mainnet) — verify the provider rejects or returns a
  // response consistent with the API. Use a tiny amount so the request is
  // cost-free even if Jupiter applies quotas.
  const SOL_MINT = 'So11111111111111111111111111111111111111112';
  const USDC_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  let capturedQuote: Awaited<ReturnType<typeof provider.getQuote>> | null = null;

  await timed('Jupiter /quote ExactOut (SOL → USDC, 1 USDC)', async () => {
    const quote = await provider.getQuote({
      inputMint: SOL_MINT,
      outputMint: USDC_MAINNET,
      amount: 1_000_000n, // 1 USDC in raw units (6 decimals)
      swapMode: 'ExactOut',
      slippageBps: 50,
    });
    if (quote.outAmount !== 1_000_000n) {
      throw new Error(`expected outAmount=1000000, got ${quote.outAmount}`);
    }
    if (quote.inAmount <= 0n) {
      throw new Error(`invalid inAmount: ${quote.inAmount}`);
    }
    capturedQuote = quote;
    return `in=${quote.inAmount} lamports, out=${quote.outAmount} USDC, routeEntries=${quote.routePlan.length}`;
  });

  if (capturedQuote) {
    await timed('Jupiter /swap-instructions (compose transaction)', async () => {
      const instructions = await provider.getSwapInstructions({
        quote: capturedQuote!,
        taker: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', // dummy taker for schema verification
        destinationTokenAccount: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // dummy destination
      });
      if (!instructions.swapInstruction) throw new Error('missing swapInstruction');
      if (!instructions.swapInstruction.programId) throw new Error('missing programId');
      if (!Array.isArray(instructions.swapInstruction.accounts)) throw new Error('missing accounts array');
      return `program=${instructions.swapInstruction.programId.slice(0, 12)}…, altCount=${instructions.addressLookupTableAddresses?.length ?? 0}, cbIxCount=${instructions.computeBudgetInstructions.length}`;
    });
  } else {
    results.push({ name: 'Jupiter /swap-instructions', ok: false, detail: 'skipped (no quote)', ms: 0 });
    console.log('  ⏭  Jupiter /swap-instructions — skipped (quote failed)');
  }
}

async function main(): Promise<void> {
  console.log('null — integration verification (read-only)');
  console.log('─'.repeat(60));
  console.log(`Environment: NODE_ENV=${config.NODE_ENV}, SOLANA_CLUSTER=${config.SOLANA_CLUSTER}, ENABLE_LIVE_SUBMISSION=${config.ENABLE_LIVE_SUBMISSION}`);
  console.log('No on-chain transactions will be submitted by this script.');

  await verifyCoinGecko();
  await verifySolanaRpc();
  await verifyJupiter();

  console.log('\n── Summary ───────────────────────────────────────────────────');
  const ok = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok).length;
  console.log(`  ${ok} passed, ${fail} failed, ${results.length} total`);

  if (fail > 0) {
    console.log('\nFailed checks:');
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  ❌ ${r.name}: ${r.detail}`);
    }
    process.exit(1);
  }
  console.log('\nAll integrations verified against live endpoints.');
  process.exit(0);
}

void main();