import 'dotenv/config';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/index.js';
import { blockchainTransactions } from '../src/db/schema.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';
import { deriveAta } from '../src/solana/usdc-account.js';

/**
 * Devnet smoke test A.1 — Broadcast rejection path.
 *
 * What this proves:
 *   - Web3JsSolanaRpc actually talks to devnet (getLatestBlockhash succeeds)
 *   - The submit service attempts a real broadcast to a real RPC
 *   - Preflight rejection is caught and reported (broadcast: false)
 *   - DB state after: attempt in `submitted`, blockchain_transactions row
 *     exists, invoice stays `open` (funds did not move)
 *
 * What this does NOT prove (that's A.2's job):
 *   - That finalization detection works (tx never reaches a block)
 *   - That settlement recording works on success
 *
 * Expected outcome: NO USDC moves. All you spend is devnet SOL fees that
 * never get charged because the tx is rejected at preflight. Deterministic.
 *
 * How the failure is guaranteed:
 *   The merchant wallet is derived from a fixed seed (0xAA). Nobody has
 *   ever sent USDC to it, so its devnet USDC ATA does not exist. The
 *   transferChecked instruction will fail preflight with AccountNotFound
 *   on the destination. The RPC rejects, sendRawTransaction throws,
 *   submit catches and returns broadcast: false.
 */

const DEVNET_RPC_URL =
  process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com';
const INVOICE_AMOUNT_MINOR = 100n; // $1.00
const LOG_PREFIX = '[A.1]';

/**
 * Derive a fresh merchant keypair per invocation.
 *
 * Why not a fixed seed: `merchant_wallets(network, address)` is unique.
 * Running this script twice with the same merchant wallet would hit
 * `CONFLICT` on the second run because the first run's row is still in
 * the DB.
 *
 * Why per-run is safe for A.1: the derived wallet has never been used
 * on devnet, so its USDC ATA has never existed. The transferChecked
 * instruction therefore fails preflight with AccountNotFound — which is
 * exactly the failure path A.1 exists to prove. Freshness does not weaken
 * the test.
 *
 * The seed is derived from Date.now() so it's effectively unique per
 * second. Printed below so the operator can reproduce if needed.
 */
function makeMerchantKp(): {
  priv: Uint8Array;
  pubkey: string;
  sign: (msg: string) => string;
  seed: number;
} {
  const seed = ((Date.now() >>> 0) % 0xffffff) || 1;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign, seed };
}

function loadCustomerKp(): { priv: Uint8Array; pubkey: string; sign: (m: string) => string } {
  const privB58 = process.env.DEVNET_CUSTOMER_KEYPAIR;
  const expectedAddr = process.env.DEVNET_CUSTOMER_ADDRESS;
  if (!privB58) throw new Error('DEVNET_CUSTOMER_KEYPAIR missing from .env');
  if (!expectedAddr) throw new Error('DEVNET_CUSTOMER_ADDRESS missing from .env');
  const priv = bs58.decode(privB58);
  if (priv.length !== 32) throw new Error(`DEVNET_CUSTOMER_KEYPAIR must be 32 bytes, got ${priv.length}`);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  if (pubkey !== expectedAddr) {
    throw new Error(
      `keypair derives ${pubkey} but DEVNET_CUSTOMER_ADDRESS is ${expectedAddr}`,
    );
  }
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

function banner(msg: string): void {
  console.log('');
  console.log('─'.repeat(70));
  console.log(`${LOG_PREFIX} ${msg}`);
  console.log('─'.repeat(70));
}

function step(n: number, msg: string): void {
  console.log(`${LOG_PREFIX} [${n}] ${msg}`);
}

async function main(): Promise<void> {
  console.log('Devnet smoke test A.1 — Broadcast rejection path');
  console.log(`RPC: ${DEVNET_RPC_URL}`);
  console.log('');

  const customer = loadCustomerKp();
  const merchant = makeMerchantKp();
  console.log(`${LOG_PREFIX} Customer: ${customer.pubkey}`);
  console.log(`${LOG_PREFIX} Merchant: ${merchant.pubkey} (per-run seed ${merchant.seed})`);

  // Show whether the merchant's USDC ATA exists on devnet
  const devnetUsdcMint = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
  const merchantAta = await deriveAta({ mint: devnetUsdcMint, owner: merchant.pubkey });
  const customerAta = await deriveAta({ mint: devnetUsdcMint, owner: customer.pubkey });
  console.log(`${LOG_PREFIX} Merchant USDC ATA: ${merchantAta} (expected NOT to exist)`);
  console.log(`${LOG_PREFIX} Customer USDC ATA: ${customerAta}`);

  banner('Building app with live submission enabled');
  const rpc = new Web3JsSolanaRpc({
    cluster: 'devnet',
    endpoint: DEVNET_RPC_URL,
  });
  const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });
  const app = await buildApp({
    rpc,
    provider,
    enableLiveSubmission: true,
    logLevel: 'info',
    checkoutBaseUrl: 'http://localhost:4000',
  });

  // Ensure reference data is seeded
  await seedReference();

  try {
    // ===== Step 1: Merchant wallet auth =====
    step(1, 'Merchant authenticates via wallet challenge');
    const mChallenge = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: merchant.pubkey, network: 'devnet' },
    });
    if (mChallenge.statusCode !== 200) {
      throw new Error(`merchant challenge failed: ${mChallenge.body}`);
    }
    const mCh = mChallenge.json();
    const mVerify = await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: {
        address: merchant.pubkey,
        network: 'devnet',
        nonce: mCh.nonce,
        signatureBase58: merchant.sign(mCh.message),
      },
    });
    if (mVerify.statusCode !== 200) {
      throw new Error(`merchant verify failed: ${mVerify.body}`);
    }
    const merchantToken = mVerify.json().sessionToken as string;
    console.log(`${LOG_PREFIX}   merchant session acquired`);

    // ===== Step 2: Create merchant =====
    step(2, 'Create merchant');
    const createMerchant = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { name: 'Devnet Smoke Shop', defaultCurrency: 'USD' },
    });
    if (createMerchant.statusCode !== 201) {
      throw new Error(`create merchant failed: ${createMerchant.body}`);
    }
    const merchantRec = createMerchant.json();
    console.log(`${LOG_PREFIX}   merchantId=${merchantRec.id}`);

    // ===== Step 3: Attach settlement wallet (devnet) =====
    step(3, 'Attach devnet settlement wallet');
    const attach = await app.inject({
      method: 'POST',
      url: `/merchants/${merchantRec.id}/settlement-wallets`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        address: merchant.pubkey,
        network: 'devnet',
        setAsPrimary: true,
      },
    });
    if (attach.statusCode !== 201) {
      throw new Error(`attach wallet failed: ${attach.body}`);
    }
    const attachBody = attach.json();
    console.log(`${LOG_PREFIX}   attached wallet ATA: ${attachBody.usdcAta}`);
    console.log(`${LOG_PREFIX}   ATA status: ${attachBody.usdcAtaStatus}`);

    // ===== Step 4: Activate merchant =====
    step(4, 'Activate merchant');
    const activate = await app.inject({
      method: 'PATCH',
      url: `/merchants/${merchantRec.id}`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { status: 'active' },
    });
    if (activate.statusCode !== 200) {
      throw new Error(`activate failed: ${activate.body}`);
    }
    console.log(`${LOG_PREFIX}   merchant active`);

    // ===== Step 5: Create invoice =====
    step(5, `Create invoice for $${Number(INVOICE_AMOUNT_MINOR) / 100}`);
    const createInvoice = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        authorization: `Bearer ${merchantToken}`,
        'idempotency-key': `devnet-a1-${Date.now()}`,
      },
      payload: { merchantId: merchantRec.id, amountMinor: INVOICE_AMOUNT_MINOR.toString() },
    });
    if (createInvoice.statusCode !== 201) {
      throw new Error(`create invoice failed: ${createInvoice.body}`);
    }
    const invoice = createInvoice.json();
    console.log(`${LOG_PREFIX}   invoiceId=${invoice.id}`);
    console.log(`${LOG_PREFIX}   settlementNetwork=${invoice.settlementNetwork}`);
    console.log(`${LOG_PREFIX}   settlementMint=${invoice.settlementMint}`);
    console.log(`${LOG_PREFIX}   settlementTargetRaw=${invoice.settlementTargetRaw}`);
    console.log(`${LOG_PREFIX}   paymentLinkToken=${invoice.paymentLinkToken.slice(0, 12)}…`);

    // ===== Step 6: Customer wallet auth =====
    step(6, 'Customer authenticates via wallet challenge');
    const cChallenge = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: customer.pubkey, network: 'devnet' },
    });
    const cCh = cChallenge.json();
    await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: {
        address: customer.pubkey,
        network: 'devnet',
        nonce: cCh.nonce,
        signatureBase58: customer.sign(cCh.message),
      },
    });
    console.log(`${LOG_PREFIX}   customer verified`);

    // ===== Step 7: Look up devnet USDC token id =====
    step(7, 'Resolve devnet USDC token id');
    const tokenRows = await db.query.paymentTokens.findMany({
      where: (t, { eq }) => eq(t.network, 'devnet'),
    });
    const usdcToken = tokenRows.find((t) => t.symbol === 'USDC');
    if (!usdcToken) throw new Error('devnet USDC token not found in DB');
    console.log(`${LOG_PREFIX}   usdcTokenId=${usdcToken.id}`);

    // ===== Step 8: Create quote =====
    step(8, 'Create USDC quote (60s expiry)');
    const createQuote = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcToken.id },
    });
    if (createQuote.statusCode !== 201) {
      throw new Error(`create quote failed: ${createQuote.body}`);
    }
    const quote = createQuote.json();
    console.log(`${LOG_PREFIX}   quoteId=${quote.id}`);
    console.log(`${LOG_PREFIX}   minimumOutputRaw=${quote.minimumOutputRaw}`);

    // ===== Step 9: Create attempt =====
    step(9, 'Create payment attempt');
    const createAttempt = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: customer.pubkey },
    });
    if (createAttempt.statusCode !== 201) {
      throw new Error(`create attempt failed: ${createAttempt.body}`);
    }
    const attemptBody = createAttempt.json();
    const attempt = attemptBody.attempt;
    const accessToken = attemptBody.accessToken as string;
    console.log(`${LOG_PREFIX}   attemptId=${attempt.id}`);
    console.log(`${LOG_PREFIX}   status=${attempt.status}`);

    // ===== Step 10: Prepare (real getLatestBlockhash from devnet) =====
    step(10, 'Prepare unsigned transaction (real devnet blockhash)');
    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (prepare.statusCode !== 200) {
      throw new Error(`prepare failed: ${prepare.body}`);
    }
    const prepareBody = prepare.json();
    console.log(`${LOG_PREFIX}   messageBase64 length=${prepareBody.messageBase64.length}`);
    console.log(`${LOG_PREFIX}   recentBlockhash=${prepareBody.summary.recentBlockhash}`);
    console.log(`${LOG_PREFIX}   lastValidBlockHeight=${prepareBody.summary.lastValidBlockHeight}`);
    console.log(`${LOG_PREFIX}   amountRaw=${prepareBody.summary.amountRaw}`);
    console.log(`${LOG_PREFIX}   toAta=${prepareBody.summary.toAta}`);

    // ===== Step 11: Sign locally =====
    step(11, 'Sign the message locally with customer Ed25519 key');
    // Wire format: [sig_count][sig_0..sig_N-1][message_bytes]
    // `compileTransaction` allocates one slot per expected signer, so the
    // `/prepare` response contains [0x01][64 zero bytes][message] — a
    // transaction with the fee payer's slot present but null. The customer
    // signs only the message portion.
    const unsignedWire = new Uint8Array(
      Buffer.from(prepareBody.messageBase64, 'base64'),
    );
    if (unsignedWire.length < 65) {
      throw new Error(`wire too short: ${unsignedWire.length} bytes`);
    }
    const sigCount = unsignedWire[0]!;
    if (sigCount !== 1) {
      throw new Error(`expected 1 signature slot, got ${sigCount}`);
    }
    const messageOffset = 1 + sigCount * 64;
    const messageBytes = unsignedWire.slice(messageOffset);
    console.log(`${LOG_PREFIX}   messageBytes length=${messageBytes.length}`);
    const sig = ed25519.sign(messageBytes, customer.priv);
    const signedWire = new Uint8Array(1 + 64 + messageBytes.length);
    signedWire[0] = 1;
    signedWire.set(sig, 1);
    signedWire.set(messageBytes, 65);
    const signedBase64 = Buffer.from(signedWire).toString('base64');
    const signatureB58 = bs58.encode(sig);
    console.log(`${LOG_PREFIX}   signature=${signatureB58}`);
    console.log(`${LOG_PREFIX}   signedBase64 length=${signedBase64.length}`);

    // ===== Step 12: Submit (real broadcast attempt) =====
    step(12, 'Submit (real devnet RPC broadcast attempt)');
    const submit = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/submit`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });
    if (submit.statusCode !== 202) {
      throw new Error(`submit failed: status=${submit.statusCode} body=${submit.body}`);
    }
    const submitBody = submit.json();
    console.log(`${LOG_PREFIX}   response signature=${submitBody.signature}`);
    console.log(`${LOG_PREFIX}   broadcast=${submitBody.broadcast}`);
    console.log(`${LOG_PREFIX}   replayed=${submitBody.replayed}`);
    if (!submitBody.broadcast) {
      console.log(`${LOG_PREFIX}   ℹ  broadcast=false is the EXPECTED A.1 outcome`);
    } else {
      console.log(`${LOG_PREFIX}   ⚠  broadcast=true is UNEXPECTED — the tx somehow succeeded preflight`);
    }

    // ===== Step 13: Poll for on-chain finalization =====
    step(13, 'Polling status endpoint until terminal (max 90s)...');
    const startPoll = Date.now();
    let lastStatus = '';
    let statusBody: {
      attempt: { status: string };
      settlement: unknown;
      invoice: { status: string };
    } = {
      attempt: { status: '' },
      settlement: null,
      invoice: { status: '' },
    };
    const TERMINAL_STATUSES = new Set([
      'failed',
      'succeeded',
      'underpaid',
      'expired',
      'pending_reconciliation',
    ]);
    while (Date.now() - startPoll < 90_000) {
      const status = await app.inject({
        method: 'GET',
        url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}`,
        headers: { authorization: `Bearer ${accessToken}` },
      });
      statusBody = status.json();
      if (statusBody.attempt.status !== lastStatus) {
        const elapsed = ((Date.now() - startPoll) / 1000).toFixed(1);
        console.log(`${LOG_PREFIX}   [${elapsed}s] status: ${statusBody.attempt.status}`);
        lastStatus = statusBody.attempt.status;
      }
      if (TERMINAL_STATUSES.has(statusBody.attempt.status)) break;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    const totalWait = ((Date.now() - startPoll) / 1000).toFixed(1);
    console.log(`${LOG_PREFIX}   polled for ${totalWait}s, final status: ${statusBody.attempt.status}`);
    console.log(`${LOG_PREFIX}   settlement=${statusBody.settlement === null ? 'null' : JSON.stringify(statusBody.settlement)}`);
    console.log(`${LOG_PREFIX}   invoice status=${statusBody.invoice.status}`);

    // ===== Step 14: DB state =====
    banner('DB state after A.1');
    const txRows = await db
      .select()
      .from(blockchainTransactions)
      .where(eq(blockchainTransactions.paymentAttemptId, attempt.id));
    if (txRows.length === 0) {
      console.log(`${LOG_PREFIX}   blockchain_transactions: NO ROWS (unexpected)`);
    } else {
      const row = txRows[0]!;
      console.log(`${LOG_PREFIX}   blockchain_transactions:`);
      console.log(`${LOG_PREFIX}     signature=${row.signature}`);
      console.log(`${LOG_PREFIX}     network=${row.network}`);
      console.log(`${LOG_PREFIX}     status=${row.status}`);
      console.log(`${LOG_PREFIX}     submitted_at=${row.submittedAt?.toISOString() ?? 'null'}`);
      console.log(`${LOG_PREFIX}     finalized_at=${row.finalizedAt?.toISOString() ?? 'null'}`);
    }

    // ===== Verdict =====
    banner('Verdict');
    const txFinalStatus = txRows[0]?.status ?? 'unknown';
    const txFinalized = txRows[0]?.finalizedAt !== null && txRows[0]?.finalizedAt !== undefined;
    const attemptStatus = statusBody.attempt.status;

    // A.1 has two valid passing outcomes:
    //   1) broadcast=false (preflight rejected by RPC) → attempt stays
    //      'submitted' then 'pending_reconciliation' after timeout.
    //   2) broadcast=true (RPC accepted, skipPreflight) → tx finalizes
    //      on-chain with err != null → attempt transitions to 'failed'.
    // Both prove the pipeline works. Only a *succeeded* outcome means
    // something unexpected happened (customer had USDC?).
    const outcome1_preflightRejected =
      submitBody.broadcast === false &&
      (attemptStatus === 'submitted' ||
        attemptStatus === 'pending_reconciliation');
    const outcome2_onChainFailed =
      submitBody.broadcast === true &&
      attemptStatus === 'failed' &&
      txFinalStatus === 'failed' &&
      txFinalized;

    const expectations = [
      ['settlement = null', statusBody.settlement === null],
      ['invoice status = open', statusBody.invoice.status === 'open'],
      ['blockchain_transactions row exists', txRows.length === 1],
      ['attempt did NOT succeed', attemptStatus !== 'succeeded'],
      [
        `outcome recognized (broadcast=${submitBody.broadcast}, attempt=${attemptStatus}, tx=${txFinalStatus})`,
        outcome1_preflightRejected || outcome2_onChainFailed,
      ],
    ] as const;

    let allPassed = true;
    for (const [label, ok] of expectations) {
      console.log(`${LOG_PREFIX}   ${ok ? '✅' : '❌'} ${label}`);
      if (!ok) allPassed = false;
    }

    console.log('');
    if (allPassed) {
      if (outcome2_onChainFailed) {
        console.log(`${LOG_PREFIX} ✅ A.1 PASSED — broadcast succeeded, tx failed on-chain, reconciliation correctly marked attempt 'failed'.`);
        console.log(`${LOG_PREFIX}    This is the STRONGER outcome — full submit→finalize→verify→transition chain proven.`);
      } else {
        console.log(`${LOG_PREFIX} ✅ A.1 PASSED — preflight rejected, attempt correctly stayed non-terminal.`);
      }
      console.log(`${LOG_PREFIX}    Signature: ${submitBody.signature}`);
      console.log(`${LOG_PREFIX}    Next: A.2 (success path) requires ~$1 devnet USDC from faucet.circle.com.`);
      process.exitCode = 0;
    } else {
      console.log(`${LOG_PREFIX} ❌ A.1 FAILED — see above.`);
      process.exitCode = 1;
    }
  } finally {
    await app.close();
    await closeDb();
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});