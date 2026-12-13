import 'dotenv/config';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/index.js';
import { blockchainTransactions, settlements } from '../src/db/schema.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';
import { deriveAta } from '../src/solana/usdc-account.js';

/**
 * Devnet smoke test A.2 — Success path (real money moves).
 *
 * Proves the full loop with a real, finalized, successful USDC transfer:
 *   1. Web3JsSolanaRpc.getLatestBlockhash returns a real blockhash
 *   2. /prepare includes idempotent ATA-create for the merchant
 *   3. /submit broadcasts successfully
 *   4. Reconciliation fetches the finalized tx and runs verifyPayment
 *   5. verifyPayment returns ok=true with the real on-chain amount
 *   6. recordSettlement writes a settlement row
 *   7. Invoice transitions to `paid`
 *   8. Attempt transitions to `succeeded`
 *
 * Requirements:
 *   - Customer wallet funded with devnet USDC >= invoice amount
 *   - Customer wallet has devnet SOL for tx fee + ATA rent
 *   - Merchant wallet is per-run (fresh, no ATA on-chain yet)
 *
 * Costs (once per run):
 *   - ~0.000005 SOL tx fee
 *   - ~0.002 SOL merchant ATA rent (paid by customer; ADR-060 mode)
 *   - The invoice amount in USDC (moves from customer to merchant)
 *
 * Run costs: ~0.002 SOL + the USDC amount. First run creates the merchant
 * ATA; subsequent runs against the SAME merchant are free of rent, but
 * we use fresh merchants per run so it's always ~0.002 SOL.
 */

const DEVNET_RPC_URL =
  process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com';
const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const INVOICE_AMOUNT_MINOR = 100n; // $1.00
const LOG_PREFIX = '[A.2]';

function makeMerchantKp(): {
  priv: Uint8Array;
  pubkey: string;
  sign: (m: string) => string;
  seed: number;
} {
  const seed = ((Date.now() >>> 0) % 0xffffff) || 1;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign, seed };
}

function loadCustomerKp(): {
  priv: Uint8Array;
  pubkey: string;
  sign: (m: string) => string;
} {
  const privB58 = process.env.DEVNET_CUSTOMER_KEYPAIR;
  const expectedAddr = process.env.DEVNET_CUSTOMER_ADDRESS;
  if (!privB58) throw new Error('DEVNET_CUSTOMER_KEYPAIR missing');
  if (!expectedAddr) throw new Error('DEVNET_CUSTOMER_ADDRESS missing');
  const priv = bs58.decode(privB58);
  if (priv.length !== 32) throw new Error(`bad keypair length ${priv.length}`);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  if (pubkey !== expectedAddr) {
    throw new Error(`keypair derives ${pubkey}, .env has ${expectedAddr}`);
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

async function getCustomerUsdcBalance(wallet: string): Promise<bigint> {
  const res = await fetch(DEVNET_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        wallet,
        { mint: DEVNET_USDC_MINT },
        { encoding: 'jsonParsed' },
      ],
    }),
  });
  const json = (await res.json()) as {
    result?: {
      value: Array<{
        account: {
          data: {
            parsed: { info: { tokenAmount: { amount: string } } };
          };
        };
      }>;
    };
  };
  const accounts = json.result?.value ?? [];
  let total = 0n;
  for (const acct of accounts) {
    const amt = acct.account.data.parsed.info.tokenAmount.amount;
    total += BigInt(amt);
  }
  return total;
}

async function main(): Promise<void> {
  console.log('Devnet smoke test A.2 — Success path (real USDC moves)');
  console.log(`RPC: ${DEVNET_RPC_URL}`);
  console.log('');

  const customer = loadCustomerKp();
  const merchant = makeMerchantKp();
  console.log(`${LOG_PREFIX} Customer: ${customer.pubkey}`);
  console.log(`${LOG_PREFIX} Merchant: ${merchant.pubkey} (per-run seed ${merchant.seed})`);

  // Pre-flight: verify customer has USDC
  const usdcBalance = await getCustomerUsdcBalance(customer.pubkey);
  console.log(`${LOG_PREFIX} Customer USDC balance: ${usdcBalance.toString()} raw (${Number(usdcBalance) / 1_000_000} USDC)`);
  if (usdcBalance < INVOICE_AMOUNT_MINOR) {
    throw new Error(
      `customer needs at least ${INVOICE_AMOUNT_MINOR} raw USDC, has ${usdcBalance}. Fund the wallet first.`,
    );
  }

  const merchantAta = await deriveAta({
    mint: DEVNET_USDC_MINT,
    owner: merchant.pubkey,
  });
  console.log(`${LOG_PREFIX} Merchant USDC ATA: ${merchantAta} (will be created by tx)`);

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
    logLevel: 'warn',
    checkoutBaseUrl: 'http://localhost:4000',
  });

  await seedReference();

  try {
    // ===== Steps 1–4: merchant onboarding (same as A.1) =====
    step(1, 'Merchant wallet auth');
    const mCh = (
      await app.inject({
        method: 'POST',
        url: '/auth/challenge',
        payload: { address: merchant.pubkey, network: 'devnet' },
      })
    ).json();
    const mVerify = (
      await app.inject({
        method: 'POST',
        url: '/auth/verify',
        payload: {
          address: merchant.pubkey,
          network: 'devnet',
          nonce: mCh.nonce,
          signatureBase58: merchant.sign(mCh.message),
        },
      })
    ).json();
    const merchantToken = mVerify.sessionToken as string;
    console.log(`${LOG_PREFIX}   session acquired`);

    step(2, 'Create merchant');
    const merchantRec = (
      await app.inject({
        method: 'POST',
        url: '/merchants',
        headers: { authorization: `Bearer ${merchantToken}` },
        payload: { name: 'A.2 Smoke Shop', defaultCurrency: 'USD' },
      })
    ).json();
    console.log(`${LOG_PREFIX}   merchantId=${merchantRec.id}`);

    step(3, 'Attach devnet settlement wallet');
    const attach = await app.inject({
      method: 'POST',
      url: `/merchants/${merchantRec.id}/settlement-wallets`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { address: merchant.pubkey, network: 'devnet', setAsPrimary: true },
    });
    const attachBody = attach.json();
    console.log(`${LOG_PREFIX}   ATA status: ${attachBody.usdcAtaStatus} (expected missing)`);

    step(4, 'Activate merchant');
    await app.inject({
      method: 'PATCH',
      url: `/merchants/${merchantRec.id}`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { status: 'active' },
    });
    console.log(`${LOG_PREFIX}   active`);

    // ===== Step 5: invoice =====
    step(5, `Create invoice for $${Number(INVOICE_AMOUNT_MINOR) / 100}`);
    const invoice = (
      await app.inject({
        method: 'POST',
        url: '/invoices',
        headers: {
          authorization: `Bearer ${merchantToken}`,
          'idempotency-key': `devnet-a2-${Date.now()}`,
        },
        payload: {
          merchantId: merchantRec.id,
          amountMinor: INVOICE_AMOUNT_MINOR.toString(),
        },
      })
    ).json();
    console.log(`${LOG_PREFIX}   invoiceId=${invoice.id}, settlementTargetRaw=${invoice.settlementTargetRaw}`);

    // ===== Step 6: customer auth =====
    step(6, 'Customer wallet auth');
    const cCh = (
      await app.inject({
        method: 'POST',
        url: '/auth/challenge',
        payload: { address: customer.pubkey, network: 'devnet' },
      })
    ).json();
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
    console.log(`${LOG_PREFIX}   verified`);

    // ===== Step 7: get USDC token id =====
    const tokenRows = await db.query.paymentTokens.findMany({
      where: (t, { eq }) => eq(t.network, 'devnet'),
    });
    const usdcToken = tokenRows.find((t) => t.symbol === 'USDC');
    if (!usdcToken) throw new Error('devnet USDC token not in DB');

    // ===== Step 8: quote =====
    step(8, 'Create USDC quote');
    const quote = (
      await app.inject({
        method: 'POST',
        url: `/pay/${invoice.paymentLinkToken}/quote`,
        payload: { paymentTokenId: usdcToken.id },
      })
    ).json();
    console.log(`${LOG_PREFIX}   quoteId=${quote.id}, minimumOutputRaw=${quote.minimumOutputRaw}`);

    // ===== Step 9: attempt =====
    step(9, 'Create payment attempt');
    const attemptRes = (
      await app.inject({
        method: 'POST',
        url: `/pay/${invoice.paymentLinkToken}/quote/${quote.id}/attempt`,
        payload: { customerWallet: customer.pubkey },
      })
    ).json();
    const attempt = attemptRes.attempt;
    const accessToken = attemptRes.accessToken as string;
    console.log(`${LOG_PREFIX}   attemptId=${attempt.id}`);

    // ===== Step 10: prepare WITH includeAtaCreate =====
    step(10, 'Prepare unsigned tx with includeAtaCreate=true (ADR-060 customer-pays-rent)');
    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { includeAtaCreate: true },
    });
    if (prepare.statusCode !== 200) {
      throw new Error(`prepare failed: status=${prepare.statusCode} body=${prepare.body}`);
    }
    const prepareBody = prepare.json();
    console.log(`${LOG_PREFIX}   recentBlockhash=${prepareBody.summary.recentBlockhash}`);
    console.log(`${LOG_PREFIX}   amountRaw=${prepareBody.summary.amountRaw}`);
    console.log(`${LOG_PREFIX}   toAta=${prepareBody.summary.toAta}`);
    console.log(`${LOG_PREFIX}   ataCreatePayer=${prepareBody.summary.ataCreatePayer}`);
    console.log(`${LOG_PREFIX}   ataCreateRentLamports=${prepareBody.summary.ataCreateRentLamports}`);
    if (prepareBody.summary.ataCreatePayer !== customer.pubkey) {
      throw new Error('ataCreatePayer should be customer — ADR-060 customer-pays-rent mode not applied');
    }

    // ===== Step 11: sign =====
    step(11, 'Sign with customer Ed25519 key');
    const unsignedWire = new Uint8Array(Buffer.from(prepareBody.messageBase64, 'base64'));
    const sigCount = unsignedWire[0]!;
    if (sigCount !== 1) throw new Error(`expected 1 sig slot, got ${sigCount}`);
    const messageBytes = unsignedWire.slice(65);
    const sig = ed25519.sign(messageBytes, customer.priv);
    const signedWire = new Uint8Array(1 + 64 + messageBytes.length);
    signedWire[0] = 1;
    signedWire.set(sig, 1);
    signedWire.set(messageBytes, 65);
    const signedBase64 = Buffer.from(signedWire).toString('base64');
    const signatureB58 = bs58.encode(sig);
    console.log(`${LOG_PREFIX}   signature=${signatureB58}`);

    // ===== Step 12: submit =====
    step(12, 'Submit (real devnet broadcast)');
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
    console.log(`${LOG_PREFIX}   broadcast=${submitBody.broadcast}`);
    if (!submitBody.broadcast) {
      throw new Error('broadcast=false — RPC rejected. Check preflight error.');
    }

    // ===== Step 13: poll until terminal =====
    step(13, 'Polling until terminal (max 120s)...');
    const startPoll = Date.now();
    let lastStatus = '';
    let statusBody: {
      attempt: { status: string };
      settlement: unknown;
      invoice: { status: string };
    } = { attempt: { status: '' }, settlement: null, invoice: { status: '' } };
    const TERMINAL = new Set(['succeeded', 'underpaid', 'failed', 'expired', 'pending_reconciliation']);
    while (Date.now() - startPoll < 120_000) {
      const s = await app.inject({
        method: 'GET',
        url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}`,
        headers: { authorization: `Bearer ${accessToken}` },
      });
      statusBody = s.json();
      if (statusBody.attempt.status !== lastStatus) {
        const elapsed = ((Date.now() - startPoll) / 1000).toFixed(1);
        console.log(`${LOG_PREFIX}   [${elapsed}s] status=${statusBody.attempt.status}`);
        lastStatus = statusBody.attempt.status;
      }
      if (TERMINAL.has(statusBody.attempt.status)) break;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    const totalWait = ((Date.now() - startPoll) / 1000).toFixed(1);
    console.log(`${LOG_PREFIX}   polled for ${totalWait}s, final=${statusBody.attempt.status}`);
    console.log(`${LOG_PREFIX}   settlement=${statusBody.settlement === null ? 'null' : JSON.stringify(statusBody.settlement)}`);
    console.log(`${LOG_PREFIX}   invoice=${statusBody.invoice.status}`);

    // ===== Step 14: DB state =====
    banner('DB state after A.2');
    const txRows = await db
      .select()
      .from(blockchainTransactions)
      .where(eq(blockchainTransactions.paymentAttemptId, attempt.id));
    const settlementRows = await db
      .select()
      .from(settlements)
      .where(eq(settlements.paymentAttemptId, attempt.id));
    if (txRows[0]) {
      console.log(`${LOG_PREFIX}   tx signature=${txRows[0].signature}`);
      console.log(`${LOG_PREFIX}   tx status=${txRows[0].status}`);
      console.log(`${LOG_PREFIX}   tx finalized_at=${txRows[0].finalizedAt?.toISOString() ?? 'null'}`);
    }
    if (settlementRows[0]) {
      console.log(`${LOG_PREFIX}   settlement amount=${settlementRows[0].amountRaw}`);
      console.log(`${LOG_PREFIX}   settlement surplus=${settlementRows[0].surplusRaw}`);
    }

    // ===== Verdict =====
    banner('Verdict');
    const expectations = [
      ['attempt succeeded', statusBody.attempt.status === 'succeeded'],
      ['invoice paid', statusBody.invoice.status === 'paid'],
      ['settlement row exists', settlementRows.length === 1],
      ['settlement amount = invoice target', settlementRows[0]?.amountRaw === invoice.settlementTargetRaw],
      ['tx finalized', txRows[0]?.status === 'finalized'],
      ['tx finalized_at populated', txRows[0]?.finalizedAt !== null],
    ] as const;

    let allPassed = true;
    for (const [label, ok] of expectations) {
      console.log(`${LOG_PREFIX}   ${ok ? '✅' : '❌'} ${label}`);
      if (!ok) allPassed = false;
    }

    console.log('');
    if (allPassed) {
      console.log(`${LOG_PREFIX} ✅ A.2 PASSED — full loop works with real devnet USDC.`);
      console.log(`${LOG_PREFIX}    Signature: ${signatureB58}`);
      console.log(`${LOG_PREFIX}    Explorer: https://explorer.solana.com/tx/${signatureB58}?cluster=devnet`);
      process.exitCode = 0;
    } else {
      console.log(`${LOG_PREFIX} ❌ A.2 FAILED — see above.`);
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