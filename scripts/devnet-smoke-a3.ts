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
import { JupiterSwapProvider } from '../src/swaps/jupiter.js';

const DEVNET_RPC_URL = process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com';
const LOG_PREFIX = '[A.3]';

function makeMerchantKp(): { priv: Uint8Array; pubkey: string; sign: (m: string) => string; seed: number } {
  const seed = ((Date.now() >>> 0) % 0xffffff) || 1;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) => bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign, seed };
}

function loadCustomerKp() {
  const privB58 = process.env.DEVNET_CUSTOMER_KEYPAIR;
  const expectedAddr = process.env.DEVNET_CUSTOMER_ADDRESS;
  if (!privB58) throw new Error('DEVNET_CUSTOMER_KEYPAIR missing');
  if (!expectedAddr) throw new Error('DEVNET_CUSTOMER_ADDRESS missing');
  const priv = bs58.decode(privB58);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  if (pubkey !== expectedAddr) throw new Error(`keypair mismatch`);
  const sign = (msg: string) => bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

function step(n: number, msg: string): void {
  console.log(`${LOG_PREFIX} [${n}] ${msg}`);
}

async function main(): Promise<void> {
  console.log('Devnet smoke test A.3 — Real Jupiter Swap (SOL -> USDC)');
  
  const customer = loadCustomerKp();
  const merchant = makeMerchantKp();
  console.log(`${LOG_PREFIX} Customer: ${customer.pubkey}`);
  console.log(`${LOG_PREFIX} Merchant: ${merchant.pubkey}`);

  const rpc = new Web3JsSolanaRpc({ cluster: 'devnet', endpoint: DEVNET_RPC_URL });
  const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });
  const app = await buildApp({
    rpc,
    provider,
    swapProvider: new JupiterSwapProvider(), // Live API
    enableLiveSubmission: true,
    logLevel: 'warn',
    checkoutBaseUrl: 'http://localhost:4000',
  });

  await seedReference();

  try {
    step(1, 'Merchant auth');
    const mCh = (await app.inject({ method: 'POST', url: '/auth/challenge', payload: { address: merchant.pubkey, network: 'devnet' } })).json();
    const mVerify = (await app.inject({ method: 'POST', url: '/auth/verify', payload: { address: merchant.pubkey, network: 'devnet', nonce: mCh.nonce, signatureBase58: merchant.sign(mCh.message) } })).json();
    const merchantToken = mVerify.sessionToken as string;

    step(2, 'Create merchant');
    const merchantRec = (await app.inject({ method: 'POST', url: '/merchants', headers: { authorization: `Bearer ${merchantToken}` }, payload: { name: 'A.3 Shop', defaultCurrency: 'USD' } })).json();

    step(3, 'Attach wallet');
    await app.inject({ method: 'POST', url: `/merchants/${merchantRec.id}/settlement-wallets`, headers: { authorization: `Bearer ${merchantToken}` }, payload: { address: merchant.pubkey, network: 'devnet', setAsPrimary: true } });

    step(4, 'Activate merchant');
    await app.inject({ method: 'PATCH', url: `/merchants/${merchantRec.id}`, headers: { authorization: `Bearer ${merchantToken}` }, payload: { status: 'active' } });

    step(5, 'Create $1 invoice');
    const invoice = (await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${merchantToken}`, 'idempotency-key': `a3-${Date.now()}` }, payload: { merchantId: merchantRec.id, amountMinor: '100' } })).json();
    console.log(`${LOG_PREFIX}   Target: ${invoice.settlementTargetRaw} USDC`);

    step(6, 'Customer auth');
    const cCh = (await app.inject({ method: 'POST', url: '/auth/challenge', payload: { address: customer.pubkey, network: 'devnet' } })).json();
    await app.inject({ method: 'POST', url: '/auth/verify', payload: { address: customer.pubkey, network: 'devnet', nonce: cCh.nonce, signatureBase58: customer.sign(cCh.message) } });

    step(7, 'Resolve SOL token');
    const tokenRows = await db.query.paymentTokens.findMany({ where: (t, { eq }) => eq(t.network, 'devnet') });
    const solToken = tokenRows.find((t) => t.symbol === 'SOL');
    if (!solToken) throw new Error('devnet SOL token not in DB');

    step(8, 'Create SOL Quote via Jupiter');
    const quote = (await app.inject({ method: 'POST', url: `/pay/${invoice.paymentLinkToken}/quote`, payload: { paymentTokenId: solToken.id } })).json();
    console.log(`${LOG_PREFIX}   Input required: ${quote.inputAmountRaw} lamports (${Number(quote.inputAmountRaw) / 1e9} SOL)`);
    console.log(`${LOG_PREFIX}   Minimum output: ${quote.minimumOutputRaw} USDC`);

    step(9, 'Create attempt');
    const attemptRes = (await app.inject({ method: 'POST', url: `/pay/${invoice.paymentLinkToken}/quote/${quote.id}/attempt`, payload: { customerWallet: customer.pubkey } })).json();
    const attempt = attemptRes.attempt;
    const accessToken = attemptRes.accessToken as string;

    step(10, 'Prepare (Request Swap Instructions from Jupiter)');
    const prepare = await app.inject({ method: 'POST', url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/prepare`, headers: { authorization: `Bearer ${accessToken}` } });
    if (prepare.statusCode !== 200) throw new Error(`prepare failed: ${prepare.body}`);
    const prepareBody = prepare.json();
    console.log(`${LOG_PREFIX}   Blockhash: ${prepareBody.summary.recentBlockhash}`);

    step(11, 'Sign transaction locally');
    const unsignedWire = new Uint8Array(Buffer.from(prepareBody.messageBase64, 'base64'));
    const sigCount = unsignedWire[0]!;
    if (sigCount !== 1) throw new Error(`expected 1 sig slot`);
    const messageBytes = unsignedWire.slice(65);
    const sig = ed25519.sign(messageBytes, customer.priv);
    const signedWire = new Uint8Array(1 + 64 + messageBytes.length);
    signedWire[0] = 1;
    signedWire.set(sig, 1);
    signedWire.set(messageBytes, 65);
    const signedBase64 = Buffer.from(signedWire).toString('base64');
    const signatureB58 = bs58.encode(sig);
    console.log(`${LOG_PREFIX}   Signature: ${signatureB58}`);

    step(12, 'Submit (real devnet broadcast)');
    const submit = await app.inject({ method: 'POST', url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/submit`, headers: { authorization: `Bearer ${accessToken}` }, payload: { signedTransactionBase64: signedBase64 } });
    const submitBody = submit.json();
    console.log(`${LOG_PREFIX}   broadcast=${submitBody.broadcast}`);
    if (!submitBody.broadcast) throw new Error('broadcast failed');

    step(13, 'Polling for finalization (max 90s)');
    let lastStatus = '';
    let statusBody: any = {};
    const start = Date.now();
    while (Date.now() - start < 90_000) {
      const s = await app.inject({ method: 'GET', url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}`, headers: { authorization: `Bearer ${accessToken}` } });
      statusBody = s.json();
      if (statusBody.attempt.status !== lastStatus) {
        console.log(`${LOG_PREFIX}   status: ${statusBody.attempt.status}`);
        lastStatus = statusBody.attempt.status;
      }
      if (['succeeded', 'failed', 'underpaid', 'pending_reconciliation'].includes(statusBody.attempt.status)) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    const txRows = await db.select().from(blockchainTransactions).where(eq(blockchainTransactions.paymentAttemptId, attempt.id));
    const settlementRows = await db.select().from(settlements).where(eq(settlements.paymentAttemptId, attempt.id));

    console.log('');
    console.log(`[A.3] Verdict:`);
    console.log(`  Attempt: ${statusBody.attempt.status}`);
    console.log(`  Invoice: ${statusBody.invoice.status}`);
    if (settlementRows[0]) {
      console.log(`  Settlement: ${settlementRows[0].amountRaw} USDC`);
    }
    
    if (statusBody.attempt.status === 'succeeded') {
      console.log(`\n[A.3] ✅ A.3 PASSED — Real SOL -> USDC swap via Jupiter worked!`);
      console.log(`      Explorer: https://explorer.solana.com/tx/${signatureB58}?cluster=devnet`);
    } else {
      console.log(`\n[A.3] ❌ A.3 FAILED — see status above.`);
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