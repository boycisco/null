import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { transformParsedTransaction } from '../src/solana/transform.js';
import { extractSplTransfers } from '../src/solana/transfers.js';
import { verifyPayment } from '../src/solana/verify.js';

/**
 * TV-009 evidence test.
 *
 * Loads a real, finalized mainnet USDC transfer captured by
 * `scripts/tv009-fetch.ts` and runs it through the entire verification
 * pipeline. No network — the fixture is committed.
 *
 * Proves all four verification branches behave correctly against real
 * on-chain data:
 *   [1/4] positive match → ok
 *   [2/4] wrong destination owner → DESTINATION_OWNER_MISMATCH
 *   [3/4] wrong mint → WRONG_MINT
 *   [4/4] minimum too high → INSUFFICIENT_AMOUNT
 *
 * See ADR-059 for provenance and regeneration instructions.
 */

const FIXTURE_PATH = 'tests/fixtures/real-mainnet-usdc-tx.json';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const NOT_USDC = 'So11111111111111111111111111111111111111112';

const rawFixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
  slot: number;
  transaction: { signatures: string[] };
  meta: { err: unknown };
};

const signature = rawFixture.transaction.signatures[0]!;
const tx = transformParsedTransaction(rawFixture, signature);
const transfers = extractSplTransfers(tx);
const usdcTransfer = transfers.find((t) => t.mint === USDC_MINT);
if (!usdcTransfer) throw new Error('fixture has no USDC transfer');
const destIdx = tx.accountKeys.indexOf(usdcTransfer.destination);
const postBalance = tx.postTokenBalances.find((b) => b.accountIndex === destIdx);
if (!postBalance || !postBalance.owner) {
  throw new Error('fixture destination owner not resolvable');
}
const destinationOwner = postBalance.owner;

describe('TV-009 — real mainnet fixture', () => {
  it('transform parsed the real fixture without throwing', () => {
    expect(tx.slot).toBeGreaterThan(0);
    expect(tx.err).toBeNull();
    expect(tx.accountKeys.length).toBeGreaterThan(0);
    expect(tx.signature).toBe(signature);
  });

  it('extracted exactly one SPL transfer and it is USDC', () => {
    expect(transfers).toHaveLength(1);
    expect(usdcTransfer!.mint).toBe(USDC_MINT);
    expect(usdcTransfer!.amountRaw).toBeGreaterThan(0n);
  });

  it('destination owner is resolvable from postTokenBalances', () => {
    expect(postBalance).toBeDefined();
    expect(destinationOwner).toBeTruthy();
  });

  it('[1/4] verifyPayment accepts the real transfer', () => {
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: destinationOwner,
      expectedMerchantAta: usdcTransfer!.destination,
      minimumOutputRaw: usdcTransfer!.amountRaw,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(usdcTransfer!.amountRaw);
      expect(result.surplusRaw).toBe(0n);
      expect(result.slot).toBe(tx.slot);
      expect(result.destinationAccount).toBe(usdcTransfer!.destination);
    }
  });

  it('[2/4] verifyPayment rejects a wrong destination owner with DESTINATION_OWNER_MISMATCH', () => {
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: NOT_USDC,
      expectedMerchantAta: usdcTransfer!.destination,
      minimumOutputRaw: usdcTransfer!.amountRaw,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('DESTINATION_OWNER_MISMATCH');
  });

  it('[3/4] verifyPayment rejects a wrong mint with WRONG_MINT', () => {
    const result = verifyPayment({
      tx,
      expectedMint: NOT_USDC,
      expectedMerchantWallet: destinationOwner,
      expectedMerchantAta: usdcTransfer!.destination,
      minimumOutputRaw: usdcTransfer!.amountRaw,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('WRONG_MINT');
  });

  it('[4/4] verifyPayment rejects insufficient amount with INSUFFICIENT_AMOUNT', () => {
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: destinationOwner,
      expectedMerchantAta: usdcTransfer!.destination,
      minimumOutputRaw: usdcTransfer!.amountRaw * 2n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('INSUFFICIENT_AMOUNT');
      expect(result.actualAmountRaw).toBe(usdcTransfer!.amountRaw);
    }
  });

  it('destination-owner mismatch beats ATA match (ADR-052 hard-fail path)', () => {
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: NOT_USDC,
      expectedMerchantAta: usdcTransfer!.destination,
      minimumOutputRaw: usdcTransfer!.amountRaw,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('DESTINATION_OWNER_MISMATCH');
  });

  it('metadata is internally consistent (slot / amount / owner)', () => {
    expect(tx.slot).toBe(rawFixture.slot);
    expect(usdcTransfer!.amountRaw).toBe(500000n);
  });
});