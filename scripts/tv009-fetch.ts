import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { transformParsedTransaction } from '../src/solana/transform.js';
import { extractSplTransfers } from '../src/solana/transfers.js';
import { verifyPayment } from '../src/solana/verify.js';
import type { ParsedTransaction } from '../src/solana/types.js';

/**
 * TV-009 evidence script.
 *
 * Read-only. Fetches a real mainnet USDC transaction via raw JSON-RPC,
 * runs it through our own transformation + verification pipeline, and
 * checks all four verification branches against ground truth.
 *
 * Fixture requirements (strict):
 *   - Tx succeeds (meta.err === null)
 *   - Exactly ONE SPL transfer total (clean single-transfer payment)
 *   - That transfer is USDC
 *   - Destination owner is resolvable from postTokenBalances
 *
 * Multi-transfer txs (DeFi, swaps, batch payments) are excluded because
 * ADR-052's strict destination policy will — correctly — reject any tx
 * that includes a USDC transfer to a non-merchant account. Phase 9's
 * swap-aware verifier handles those cases.
 *
 * Saves the raw RPC response to tests/fixtures/real-mainnet-usdc-tx.json
 * so subsequent tests can run against the fixture with zero network I/O.
 */

const RPC_URL =
  process.env.TV009_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FIXTURE_PATH = 'tests/fixtures/real-mainnet-usdc-tx.json';
const SIG_LIMIT = 1000;
const PROGRESS_EVERY = 100;

interface JsonRpcResponse<T> {
  jsonrpc: '2.0';
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

async function rpcCall<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${RPC_URL}`);
  const json = (await res.json()) as JsonRpcResponse<T>;
  if (json.error) throw new Error(`RPC ${method} error: ${json.error.message}`);
  if (json.result === undefined) {
    throw new Error(`RPC ${method} returned no result`);
  }
  return json.result;
}

interface SigInfo {
  signature: string;
  err: unknown;
  memo: string | null;
  blockTime: number | null;
  confirmationStatus: string;
}

interface RawTx {
  slot: number;
  blockTime: number | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: unknown; instructions: unknown[] };
  };
  meta: {
    err: unknown;
    innerInstructions?: unknown;
    preTokenBalances?: unknown;
    postTokenBalances?: unknown;
    loadedAddresses?: unknown;
  } | null;
}

async function main(): Promise<void> {
  console.log(`RPC: ${RPC_URL}`);
  console.log(`USDC mint: ${USDC_MINT}`);
  console.log(`Fetching ${SIG_LIMIT} signatures (this can take a minute)...`);
  console.log('');

  const sigs = await rpcCall<SigInfo[]>('getSignaturesForAddress', [
    USDC_MINT,
    { limit: SIG_LIMIT },
  ]);
  console.log(`Got ${sigs.length} signatures. Scanning for a clean tx...`);
  console.log('');

  let pickedRaw: RawTx | null = null;
  let pickedSignature = '';
  let pickedTransfer:
    | { source: string; destination: string; amountRaw: bigint; mint: string }
    | null = null;
  let scanned = 0;
  let skippedMultiTransfer = 0;
  let skippedTransform = 0;
  let skippedNoOwner = 0;

  for (const s of sigs) {
    scanned++;
    if (scanned % PROGRESS_EVERY === 0) {
      console.log(
        `  scanned ${scanned}/${sigs.length} (multi-skip: ${skippedMultiTransfer}, transform-skip: ${skippedTransform})`,
      );
    }

    if (s.err) continue;

    let raw: RawTx | null;
    try {
      raw = await rpcCall<RawTx | null>('getTransaction', [
        s.signature,
        {
          encoding: 'jsonParsed',
          commitment: 'finalized',
          maxSupportedTransactionVersion: 1,
        },
      ]);
    } catch {
      continue;
    }
    if (!raw || !raw.meta) continue;

    let tx: ParsedTransaction;
    try {
      tx = transformParsedTransaction(raw, s.signature);
    } catch {
      skippedTransform++;
      continue;
    }

    // STRICT: exactly one SPL transfer in the whole transaction.
    const allTransfers = extractSplTransfers(tx);
    if (allTransfers.length !== 1) {
      skippedMultiTransfer++;
      continue;
    }

    const t = allTransfers[0]!;
    if (t.mint !== USDC_MINT) {
      skippedMultiTransfer++;
      continue;
    }

    const destIdx = tx.accountKeys.indexOf(t.destination);
    if (destIdx < 0) {
      skippedNoOwner++;
      continue;
    }
    const post = tx.postTokenBalances.find((b) => b.accountIndex === destIdx);
    if (!post || !post.owner) {
      skippedNoOwner++;
      continue;
    }

    pickedRaw = raw;
    pickedSignature = s.signature;
    pickedTransfer = {
      source: t.source,
      destination: t.destination,
      amountRaw: t.amountRaw,
      mint: t.mint,
    };
    break;
  }

  console.log('');
  console.log(
    `Scanned ${scanned}, skipped ${skippedMultiTransfer} multi/other-mint, ${skippedTransform} transform-fail, ${skippedNoOwner} no-owner.`,
  );

  if (!pickedRaw || !pickedTransfer) {
    console.error('');
    console.error(
      'Could not find a clean single-transfer USDC tx in the last ' +
        SIG_LIMIT +
        ' signatures.',
    );
    console.error(
      'Try setting TV009_RPC_URL to a paid RPC endpoint, or run again later.',
    );
    process.exit(1);
  }

  console.log('');
  console.log(`Picked: ${pickedSignature}`);
  console.log(`  amount: ${pickedTransfer.amountRaw.toString()} raw USDC`);
  console.log('');

  if (!existsSync('tests/fixtures')) {
    mkdirSync('tests/fixtures', { recursive: true });
  }
  writeFileSync(FIXTURE_PATH, JSON.stringify(pickedRaw, null, 2));
  console.log(`Saved: ${FIXTURE_PATH}`);
  console.log('');

  console.log('Re-processing saved fixture...');
  const tx = transformParsedTransaction(pickedRaw, pickedSignature);
  const transfers = extractSplTransfers(tx);
  const usdcTransfers = transfers.filter((t) => t.mint === USDC_MINT);
  console.log(`  total transfers: ${transfers.length}`);
  console.log(`  USDC transfers: ${usdcTransfers.length}`);
  console.log(`  account keys: ${tx.accountKeys.length}`);
  console.log(`  post token balances: ${tx.postTokenBalances.length}`);
  console.log('');

  const destIdx = tx.accountKeys.indexOf(pickedTransfer.destination);
  const post = tx.postTokenBalances.find((b) => b.accountIndex === destIdx);
  const destinationOwner = post?.owner;
  if (!destinationOwner) {
    console.error('Destination owner not resolvable');
    process.exit(1);
  }
  console.log(`Destination owner: ${destinationOwner}`);
  console.log('');

  console.log('[1/4] Positive (params match reality):');
  const positive = verifyPayment({
    tx,
    expectedMint: USDC_MINT,
    expectedMerchantWallet: destinationOwner,
    expectedMerchantAta: pickedTransfer.destination,
    minimumOutputRaw: pickedTransfer.amountRaw,
  });
  console.log(`  ok: ${positive.ok} (expected true)`);
  if (positive.ok) {
    console.log(`  actual: ${positive.actualAmountRaw.toString()}`);
    console.log(`  surplus: ${positive.surplusRaw.toString()}`);
    console.log(`  slot: ${positive.slot}`);
  } else {
    console.log(`  reason: ${positive.reason}`);
  }
  console.log('');

  console.log('[2/4] Negative — wrong destination owner:');
  const wrongDest = verifyPayment({
    tx,
    expectedMint: USDC_MINT,
    expectedMerchantWallet: 'So11111111111111111111111111111111111111112',
    expectedMerchantAta: 'So11111111111111111111111111111111111111112',
    minimumOutputRaw: pickedTransfer.amountRaw,
  });
  console.log(`  ok: ${wrongDest.ok} (expected false)`);
  if (!wrongDest.ok) console.log(`  reason: ${wrongDest.reason}`);
  console.log('');

  console.log('[3/4] Negative — wrong mint:');
  const wrongMint = verifyPayment({
    tx,
    expectedMint: 'So11111111111111111111111111111111111111112',
    expectedMerchantWallet: destinationOwner,
    expectedMerchantAta: pickedTransfer.destination,
    minimumOutputRaw: pickedTransfer.amountRaw,
  });
  console.log(`  ok: ${wrongMint.ok} (expected false)`);
  if (!wrongMint.ok) console.log(`  reason: ${wrongMint.reason}`);
  console.log('');

  console.log('[4/4] Negative — minimum too high:');
  const tooHigh = verifyPayment({
    tx,
    expectedMint: USDC_MINT,
    expectedMerchantWallet: destinationOwner,
    expectedMerchantAta: pickedTransfer.destination,
    minimumOutputRaw: pickedTransfer.amountRaw * 100n,
  });
  console.log(`  ok: ${tooHigh.ok} (expected false)`);
  if (!tooHigh.ok) {
    console.log(`  reason: ${tooHigh.reason}`);
    if (tooHigh.actualAmountRaw !== undefined) {
      console.log(`  actual: ${tooHigh.actualAmountRaw.toString()}`);
    }
  }
  console.log('');

  const allPassed =
    positive.ok &&
    !wrongDest.ok &&
    wrongDest.reason === 'DESTINATION_OWNER_MISMATCH' &&
    !wrongMint.ok &&
    wrongMint.reason === 'WRONG_MINT' &&
    !tooHigh.ok &&
    tooHigh.reason === 'INSUFFICIENT_AMOUNT';

  if (allPassed) {
    console.log('✅ TV-009 evidence complete — all four branches correct.');
    console.log(`   Fixture saved: ${FIXTURE_PATH}`);
    process.exit(0);
  } else {
    console.error('❌ TV-009 evidence FAILED — see diagnostics above.');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});