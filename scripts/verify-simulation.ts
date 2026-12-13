/**
 * Standalone Devnet diagnostic — equivalent to A.2 but with full
 * simulation logging. Does NOT broadcast. Can be run repeatedly at zero
 * cost (simulation is free).
 *
 * Purpose: when A.2 reports `broadcast=false`, this script reveals WHY
 * by capturing the full simulation logs from the RPC.
 */

import 'dotenv/config';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/db/index.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';

const DEVNET_RPC_URL = 'https://api.devnet.solana.com';
const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

function makeMerchantKp() {
  const seed = ((Date.now() >>> 0) % 0xffffff) || 1;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign, seed };
}

function loadCustomerKp() {
  const privB58 = process.env.DEVNET_CUSTOMER_KEYPAIR;
  const expectedAddr = process.env.DEVNET_CUSTOMER_ADDRESS;
  if (!privB58 || !expectedAddr) throw new Error('DEVNET_CUSTOMER_* missing');
  const priv = bs58.decode(privB58);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  if (pubkey !== expectedAddr) throw new Error('keypair mismatch');
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

async function main() {
  console.log('Devnet diagnostic — simulate the A.2 transaction');
  const customer = loadCustomerKp();
  const merchant = makeMerchantKp();
  console.log(`Customer: ${customer.pubkey}`);
  console.log(`Merchant: ${merchant.pubkey}`);

  const rpc = new Web3JsSolanaRpc({
    cluster: 'devnet',
    endpoint: DEVNET_RPC_URL,
  });
  const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });
  const app = await buildApp({
    rpc,
    provider,
    enableLiveSubmission: false, // simulation only; no broadcast
    logLevel: 'warn',
    checkoutBaseUrl: 'http://localhost:4000',
  });

  await seedReference();

  // Setup merchant + invoice
  const mAuth = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: merchant.pubkey, network: 'devnet' },
  });
  const mCh = mAuth.json();
  const mV = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: {
      address: merchant.pubkey,
      network: 'devnet',
      nonce: mCh.nonce,
      signatureBase58: merchant.sign(mCh.message),
    },
  });
  const mToken = mV.json().sessionToken;

  const mRes = await app.inject({
    method: 'POST',
    url: '/merchants',
    headers: { authorization: `Bearer ${mToken}` },
    payload: { name: `Diag ${merchant.seed}`, defaultCurrency: 'USD' },
  });
  const merchantId = mRes.json().id;

  await app.inject({
    method: 'POST',
    url: `/merchants/${merchantId}/settlement-wallets`,
    headers: { authorization: `Bearer ${mToken}` },
    payload: { address: merchant.pubkey, network: 'devnet' },
  });

  await app.inject({
    method: 'PATCH',
    url: `/merchants/${merchantId}`,
    headers: { authorization: `Bearer ${mToken}` },
    payload: { status: 'active' },
  });

  const invRes = await app.inject({
    method: 'POST',
    url: '/invoices',
    headers: { authorization: `Bearer ${mToken}` },
    payload: { merchantId, amountMinor: '100' },
  });
  const inv = invRes.json();
  console.log(`Invoice: ${inv.id}, target=${inv.settlementTargetRaw}`);

  // Customer auth
  const cAuth = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: customer.pubkey, network: 'devnet' },
  });
  const cCh = cAuth.json();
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

  // Get USDC token id
  const tokensRes = await app.inject({
    method: 'GET',
    url: '/tokens?network=devnet',
  });
  const usdc = tokensRes.json().tokens.find((t: { symbol: string }) => t.symbol === 'USDC');
  if (!usdc) throw new Error('USDC token not found on devnet');

  // Create quote
  const quoteRes = await app.inject({
    method: 'POST',
    url: `/pay/${inv.paymentLinkToken}/quote`,
    payload: { paymentTokenId: usdc.id },
  });
  if (quoteRes.statusCode !== 201) throw new Error(`quote: ${quoteRes.body}`);
  const quote = quoteRes.json();
  console.log(`Quote: ${quote.id}, min=${quote.minimumOutputRaw}`);

  // Create attempt
  const attemptRes = await app.inject({
    method: 'POST',
    url: `/pay/${inv.paymentLinkToken}/quote/${quote.id}/attempt`,
    payload: { customerWallet: customer.pubkey },
  });
  if (attemptRes.statusCode !== 201) throw new Error(`attempt: ${attemptRes.body}`);
  const att = attemptRes.json();

  // Prepare
  const prepRes = await app.inject({
    method: 'POST',
    url: `/pay/${inv.paymentLinkToken}/attempt/${att.attempt.id}/prepare`,
    headers: { authorization: `Bearer ${att.accessToken}` },
    payload: { includeAtaCreate: true }, // matches A.2's ADR-060 mode
  });
  if (prepRes.statusCode !== 200) throw new Error(`prepare: ${prepRes.body}`);
  const prep = prepRes.json();
  console.log(`\nPrepare summary:`);
  console.log(JSON.stringify(prep.summary, null, 2));

  // Sign
  const wireBytes = Buffer.from(prep.messageBase64, 'base64');
  const { getTransactionDecoder, getTransactionEncoder } = await import('@solana/kit');
  const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
  const msgBytes = new Uint8Array(tx.messageBytes);
  const sig = ed25519.sign(msgBytes, customer.priv);
  const signedTx = {
    ...tx,
    signatures: { [customer.pubkey]: sig },
  };
  const signedWire = getTransactionEncoder().encode(signedTx as never);
  const signedBase64 = Buffer.from(signedWire).toString('base64');

  // Simulate directly (returns logs regardless of success/failure)
  console.log(`\nCalling simulateTransaction...`);
  const simRes = await fetch(DEVNET_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: [
        signedBase64,
        {
          encoding: 'base64',
          commitment: 'confirmed',
          sigVerify: true,
          replaceRecentBlockhash: false,
        },
      ],
    }),
  });
  const simJson = (await simRes.json()) as {
    result?: { value?: { err?: unknown; logs?: string[]; unitsConsumed?: number } };
    error?: { message: string };
  };

  console.log(`\n=== SIMULATION RESULT ===`);
  if (simJson.error) {
    console.log(`RPC error: ${simJson.error.message}`);
  } else if (simJson.result?.value) {
    const value = simJson.result.value;
    console.log(`err: ${JSON.stringify(value.err, null, 2)}`);
    console.log(`unitsConsumed: ${value.unitsConsumed}`);
    console.log(`\nLogs (${value.logs?.length ?? 0} lines):`);
    for (const line of value.logs ?? []) {
      console.log(`  ${line}`);
    }
  } else {
    console.log('unexpected response shape:', JSON.stringify(simJson));
  }

  await closeDb();
}

void main();