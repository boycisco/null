/**
 * Seeds rich demo data for a merchant so every page state is visible.
 *
 * Usage:
 *   npx tsx scripts/seed-demo-data.ts <merchant-slug>            # add to existing
 *   npx tsx scripts/seed-demo-data.ts <merchant-slug> --clean    # wipe and reseed
 *
 * Does NOT touch the blockchain — all signatures are fake bs58 strings.
 * Safe to run multiple times. Idempotent when --clean is used.
 */
import 'dotenv/config';
import { createHash, randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';

const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });

const FIAT_TO_USD: Record<string, number> = {
  USD: 1.0, EUR: 1.08, GBP: 1.27, NGN: 0.000625, JPY: 0.0067,
  INR: 0.012, BRL: 0.20, KES: 0.0077, GHS: 0.067, ZAR: 0.056,
};
const FIAT_DECIMALS: Record<string, number> = {
  USD: 2, EUR: 2, GBP: 2, NGN: 2, JPY: 0, INR: 2, BRL: 2, KES: 2, GHS: 2, ZAR: 2,
};
const USDC_DECIMALS = 6;

function calcSettlementTarget(amountMinor: bigint, currency: string): bigint {
  const decimals = BigInt(FIAT_DECIMALS[currency] ?? 2);
  const rateScale = 1_000_000n;
  const rate = BigInt(Math.round((FIAT_TO_USD[currency] ?? 1.0) * Number(rateScale)));
  const usdScaled = (amountMinor * rate) / rateScale;
  return (usdScaled * 10n ** BigInt(USDC_DECIMALS)) / 10n ** decimals;
}

function fixedAddress(seed: number): string {
  const priv = new Uint8Array(32).fill(seed);
  return bs58.encode(ed25519.getPublicKey(priv));
}

function fakeSignature(seed: string): string {
  const hash = createHash('sha256').update(seed).digest();
  return bs58.encode(new Uint8Array(hash.subarray(0, 64)));
}

function generateLink(): { token: string; tokenHash: string } {
  const token = bs58.encode(randomBytes(32));
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return { token, tokenHash };
}

type RefundStatus = 'pending' | 'authorized' | 'submitted' | 'completed'
  | 'cancelled' | 'failed' | 'expired' | 'pending_reconciliation';

interface InvoiceSeed {
  description: string;
  currencyCode: string;
  amountMinor: bigint;
  status: 'open' | 'partially_paid' | 'paid' | 'expired' | 'cancelled';
  expiresInMinutes: number;
  settlementAmountRaw?: bigint;
  refunds?: Array<{ destinationSeed: number; amountRaw: bigint; status: RefundStatus }>;
}

async function main() {
  const args = process.argv.slice(2);
  const clean = args.includes('--clean');
  const slug = args.find((a) => !a.startsWith('--'));

  if (!slug) {
    console.error('Usage: npx tsx scripts/seed-demo-data.ts <merchant-slug> [--clean]');
    const merchants = await sql`SELECT slug, name, status FROM merchants ORDER BY created_at`;
    console.error('\nAvailable merchants:');
    for (const m of merchants) console.error(`  ${m.slug ?? '(no slug)'} — ${m.name} [${m.status}]`);
    await sql.end();
    process.exit(1);
  }

  const [merchant] = await sql<[{ id: string; slug: string; name: string }]>`
    SELECT id, slug, name FROM merchants WHERE slug = ${slug}`;
  if (!merchant) {
    console.error(`Merchant '${slug}' not found`);
    await sql.end();
    process.exit(1);
  }

  const [wallet] = await sql<[{ address: string; network: string }]>`
    SELECT address, network FROM merchant_wallets
    WHERE merchant_id = ${merchant.id} AND is_primary = true`;
  if (!wallet) throw new Error('Merchant has no primary wallet');

  const usdcMint = wallet.network === 'devnet'
    ? '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
    : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  const [usdcToken] = await sql<[{ id: string }]>`
    SELECT id FROM payment_tokens
    WHERE network = ${wallet.network} AND mint_address = ${usdcMint}`;
  if (!usdcToken) throw new Error('USDC token not registered for this network');

  console.log(`Merchant:  ${merchant.name} (${merchant.slug})`);
  console.log(`Wallet:    ${wallet.address}`);
  console.log(`Network:   ${wallet.network}`);
  console.log('');

  if (clean) {
    console.log('Cleaning existing demo data for this merchant…');
    await sql.begin(async (tx) => {
      await tx`DELETE FROM refunds WHERE merchant_id = ${merchant.id}`;
      await tx`DELETE FROM settlements WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id})`;
      await tx`DELETE FROM blockchain_transactions WHERE payment_attempt_id IN (SELECT id FROM payment_attempts WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id}))`;
      await tx`DELETE FROM payment_attempt_tokens WHERE payment_attempt_id IN (SELECT id FROM payment_attempts WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id}))`;
      await tx`DELETE FROM payment_references WHERE payment_attempt_id IN (SELECT id FROM payment_attempts WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id}))`;
      await tx`DELETE FROM payment_attempts WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id})`;
      await tx`DELETE FROM quotes WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id})`;
      await tx`DELETE FROM payment_links WHERE invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ${merchant.id})`;
      await tx`DELETE FROM invoices WHERE merchant_id = ${merchant.id}`;
    });
    console.log('Cleared.');
    console.log('');
  }

  const seeds: InvoiceSeed[] = [
    // ── 20 open invoices (various currencies) ──
    { description: 'Logo design — Acme Corp', currencyCode: 'USD', amountMinor: 10000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Website maintenance — March', currencyCode: 'USD', amountMinor: 50000n, status: 'open', expiresInMinutes: 120 },
    { description: 'Consulting session', currencyCode: 'EUR', amountMinor: 25000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Brand package', currencyCode: 'GBP', amountMinor: 8000n, status: 'open', expiresInMinutes: 30 },
    { description: 'Illustration set', currencyCode: 'NGN', amountMinor: 5000000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Poster design', currencyCode: 'JPY', amountMinor: 10000n, status: 'open', expiresInMinutes: 60 },
    { description: 'UI audit', currencyCode: 'INR', amountMinor: 500000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Pitch deck template', currencyCode: 'BRL', amountMinor: 25000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Podcast artwork', currencyCode: 'KES', amountMinor: 1000000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Social media kit', currencyCode: 'GHS', amountMinor: 50000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Landing page copy', currencyCode: 'ZAR', amountMinor: 100000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Video editing', currencyCode: 'USD', amountMinor: 20000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Newsletter header', currencyCode: 'USD', amountMinor: 5000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Menu redesign', currencyCode: 'USD', amountMinor: 7500n, status: 'open', expiresInMinutes: 60 },
    { description: 'Business card', currencyCode: 'USD', amountMinor: 2000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Email signature', currencyCode: 'USD', amountMinor: 1000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Shop banner', currencyCode: 'USD', amountMinor: 3000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Icon set', currencyCode: 'USD', amountMinor: 4000n, status: 'open', expiresInMinutes: 60 },
    { description: 'Presentation polish', currencyCode: 'USD', amountMinor: 6000n, status: 'open', expiresInMinutes: 60 },
    { description: 'PDF layout', currencyCode: 'USD', amountMinor: 8000n, status: 'open', expiresInMinutes: 60 },

    // ── partially paid ──
    { description: 'Annual report design', currencyCode: 'USD', amountMinor: 10000n, status: 'partially_paid', expiresInMinutes: 60, settlementAmountRaw: 40000000n },

    // ── paid, clean ──
    { description: 'January retainer', currencyCode: 'USD', amountMinor: 5000n, status: 'paid', expiresInMinutes: 60, settlementAmountRaw: 50000000n },

    // ── paid + completed + submitted refunds ──
    { description: 'Logo refresh — partial refunds', currencyCode: 'USD', amountMinor: 2500n, status: 'paid', expiresInMinutes: 60, settlementAmountRaw: 25000000n, refunds: [
      { destinationSeed: 101, amountRaw: 10000000n, status: 'completed' },
      { destinationSeed: 102, amountRaw: 5000000n, status: 'submitted' },
    ] },

    // ── paid + pending + failed refunds ──
    { description: 'Brand identity — refund pending', currencyCode: 'USD', amountMinor: 50000n, status: 'paid', expiresInMinutes: 60, settlementAmountRaw: 500000000n, refunds: [
      { destinationSeed: 103, amountRaw: 200000000n, status: 'pending' },
      { destinationSeed: 104, amountRaw: 100000000n, status: 'failed' },
    ] },

    // ── paid + authorized + expired refunds ──
    { description: 'Custom illustration — awaiting tx', currencyCode: 'USD', amountMinor: 30000n, status: 'paid', expiresInMinutes: 60, settlementAmountRaw: 300000000n, refunds: [
      { destinationSeed: 105, amountRaw: 150000000n, status: 'authorized' },
      { destinationSeed: 106, amountRaw: 50000000n, status: 'expired' },
    ] },

    // ── paid + all four refund states on one settlement ──
    { description: 'Multiple refund states example', currencyCode: 'USD', amountMinor: 10000n, status: 'paid', expiresInMinutes: 60, settlementAmountRaw: 100000000n, refunds: [
      { destinationSeed: 107, amountRaw: 20000000n, status: 'completed' },
      { destinationSeed: 108, amountRaw: 15000000n, status: 'pending' },
      { destinationSeed: 109, amountRaw: 10000000n, status: 'pending_reconciliation' },
      { destinationSeed: 110, amountRaw: 5000000n, status: 'cancelled' },
    ] },

    // ── expired ──
    { description: 'Old quote request', currencyCode: 'USD', amountMinor: 20000n, status: 'expired', expiresInMinutes: -60 },

    // ── cancelled ──
    { description: 'Cancelled order', currencyCode: 'USD', amountMinor: 15000n, status: 'cancelled', expiresInMinutes: 60 },
  ];

  let created = 0;
  for (const seed of seeds) {
    await sql.begin(async (tx) => {
      const now = new Date();
      const createdAt = new Date(now.getTime() - 30 * 60_000);
      const expiresAt = new Date(
        (seed.status === 'expired' ? now : createdAt).getTime() + seed.expiresInMinutes * 60_000,
      );
      const targetRaw = calcSettlementTarget(seed.amountMinor, seed.currencyCode);
      const link = generateLink();

      const [invoice] = await tx<[{ id: string }]>`
        INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset,
          settlement_mint, settlement_network, merchant_settlement_wallet,
          settlement_target_raw, status, description, expires_at, created_at)
        VALUES (${merchant.id}, ${seed.amountMinor.toString()}, ${seed.currencyCode}, 'USDC',
          ${usdcMint}, ${wallet.network}, ${wallet.address},
          ${targetRaw.toString()}, ${seed.status}, ${seed.description}, ${expiresAt}, ${createdAt})
        RETURNING id`;

      const isCancelled = seed.status === 'cancelled';
      await tx`INSERT INTO payment_links (invoice_id, token_hash, status, revoked_at)
        VALUES (${invoice.id}, ${link.tokenHash},
          ${isCancelled ? 'revoked' : 'active'},
          ${isCancelled ? now : null})`;

      if (seed.settlementAmountRaw !== undefined) {
        const customerAddr = fixedAddress(seed.description.length);
        const [snap] = await tx<[{ id: string }]>`
          INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider,
            provider_timestamp, retrieved_at, is_fallback, freshness_status)
          VALUES ('USDC', ${seed.currencyCode}, '1.000000000000', 'static',
            ${createdAt}, ${createdAt}, false, 'fresh')
          RETURNING id`;

        const [quote] = await tx<[{ id: string }]>`
          INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id,
            input_amount_raw, expected_output_raw, minimum_output_raw,
            provider, status, expires_at, created_at)
          VALUES (${invoice.id}, ${usdcToken.id}, ${snap.id},
            ${seed.settlementAmountRaw.toString()}, ${seed.settlementAmountRaw.toString()}, ${seed.settlementAmountRaw.toString()},
            NULL, 'consumed', ${new Date(createdAt.getTime() + 3600_000)}, ${createdAt})
          RETURNING id`;

        const [attempt] = await tx<[{ id: string }]>`
          INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet,
            payment_token_id, input_amount_raw, minimum_output_raw,
            status, expires_at, created_at)
          VALUES (${invoice.id}, ${quote.id}, ${customerAddr},
            ${usdcToken.id}, ${seed.settlementAmountRaw.toString()}, ${seed.settlementAmountRaw.toString()},
            'succeeded', ${new Date(createdAt.getTime() + 3600_000)}, ${createdAt})
          RETURNING id`;

        const paySig = fakeSignature(`pay-${invoice.id}`);
        const finalizedAt = new Date(createdAt.getTime() + 60_000);
        const [payTx] = await tx<[{ id: string }]>`
          INSERT INTO blockchain_transactions (payment_attempt_id, network, signature,
            transaction_type, status, submitted_at, confirmed_at, finalized_at)
          VALUES (${attempt.id}, ${wallet.network}, ${paySig},
            'payment', 'finalized', ${createdAt}, ${finalizedAt}, ${finalizedAt})
          RETURNING id`;

        const [settlement] = await tx<[{ id: string }]>`
          INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id,
            merchant_wallet, network, settlement_mint,
            amount_raw, outstanding_before_raw, surplus_raw,
            status, verified_at)
          VALUES (${invoice.id}, ${attempt.id}, ${payTx.id},
            ${wallet.address}, ${wallet.network}, ${usdcMint},
            ${seed.settlementAmountRaw.toString()}, ${targetRaw.toString()}, '0',
            'verified', ${finalizedAt})
          RETURNING id`;

        if (seed.refunds) {
          for (const ref of seed.refunds) {
            const destWallet = fixedAddress(ref.destinationSeed);
            let txId: string | null = null;
            let authorizedAt: Date | null = null;
            let completedAt: Date | null = null;

            const needsTx = ['submitted', 'completed', 'failed', 'pending_reconciliation'].includes(ref.status);
            if (needsTx) {
              const refSig = fakeSignature(`refund-${settlement.id}-${ref.destinationSeed}`);
              const txStatus = ref.status === 'completed' ? 'finalized'
                : ref.status === 'failed' ? 'failed'
                : 'submitted';
              const [refTx] = await tx<[{ id: string }]>`
                INSERT INTO blockchain_transactions (payment_attempt_id, network, signature,
                  transaction_type, status, submitted_at, confirmed_at, finalized_at)
                VALUES (NULL, ${wallet.network}, ${refSig},
                  'refund', ${txStatus}, ${finalizedAt},
                  ${ref.status === 'completed' ? finalizedAt : null},
                  ${ref.status === 'completed' ? finalizedAt : null})
                RETURNING id`;
              txId = refTx.id;
            }

            if (['authorized', 'submitted', 'completed', 'failed', 'pending_reconciliation'].includes(ref.status)) {
              authorizedAt = new Date(finalizedAt.getTime() + 60_000);
            }
            if (ref.status === 'completed') {
              completedAt = new Date(finalizedAt.getTime() + 180_000);
            }

            await tx`INSERT INTO refunds (settlement_id, merchant_id, destination_wallet,
              amount_raw, status, authorized_at, transaction_id, completed_at, created_at)
              VALUES (${settlement.id}, ${merchant.id}, ${destWallet},
                ${ref.amountRaw.toString()}, ${ref.status},
                ${authorizedAt}, ${txId}, ${completedAt}, ${finalizedAt})`;
          }
        }
      }

      created++;
      const decimals = FIAT_DECIMALS[seed.currencyCode] ?? 2;
      const amt = (Number(seed.amountMinor) / Math.pow(10, decimals)).toFixed(decimals);
      const refundNote = seed.refunds ? ` [${seed.refunds.length} refunds]` : '';
      console.log(`  ${String(created).padStart(2)}. ${seed.status.padEnd(13)} ${seed.currencyCode} ${amt.padStart(10)} — ${seed.description}${refundNote}`);
    });
  }

  console.log('');
  console.log(`✅ Seeded ${created} invoices for "${merchant.name}".`);
  console.log('');
  console.log('Open these pages:');
  console.log('  http://localhost:3000/invoices');
  console.log('  http://localhost:3000/settlements');
  console.log('  http://localhost:3000/settings');
  console.log('');
  console.log('For a specific invoice detail, click any row on /invoices or /settlements.');

  await sql.end();
}

main().catch(async (err) => {
  console.error('Seed failed:', err);
  await sql.end().catch(() => undefined);
  process.exit(1);
});