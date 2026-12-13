import { describe, expect, it } from 'vitest';
import { verifyRefundTransaction } from '../src/solana/verify-refund.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const MERCHANT_WALLET = 'MerchantWallet1111111111111111111111111';
const MERCHANT_ATA = 'MerchantAta11111111111111111111111111111';
const DEST_WALLET = 'DestWallet111111111111111111111111111111';
const DEST_ATA = 'DestAta1111111111111111111111111111111111';
const ATTACKER_ATA = 'AttackerAta111111111111111111111111111111';

interface TransferSpec {
  source: string;
  destination: string;
  amountRaw: bigint;
  sourceOwner: string | null;
  destOwner: string | null;
}

function makeParsedTx(args: {
  signature: string;
  transfers: TransferSpec[];
}): ParsedTransaction {
  const accountKeys: string[] = [];
  const accountIndex = new Map<string, number>();
  const getIdx = (a: string): number => {
    const existing = accountIndex.get(a);
    if (existing !== undefined) return existing;
    const idx = accountKeys.length;
    accountKeys.push(a);
    accountIndex.set(a, idx);
    return idx;
  };

  const instructions = args.transfers.map((t) => ({
    programId: SPL_TOKEN_PROGRAM,
    program: 'spl-token',
    accounts: [t.source, t.destination],
    data: '',
    parsed: {
      type: 'transferChecked',
      info: {
        source: t.source,
        destination: t.destination,
        authority: 'unused',
        mint: USDC_MINT,
        tokenAmount: { amount: t.amountRaw.toString(), decimals: 6 },
      },
    },
  }));

  const postTokenBalances = args.transfers.flatMap((t) => [
    {
      accountIndex: getIdx(t.source),
      mint: USDC_MINT,
      owner: t.sourceOwner,
      amount: '0',
      decimals: 6,
    },
    {
      accountIndex: getIdx(t.destination),
      mint: USDC_MINT,
      owner: t.destOwner,
      amount: t.amountRaw.toString(),
      decimals: 6,
    },
  ]);

  return {
    signature: args.signature,
    slot: 100,
    blockTime: Math.floor(Date.now() / 1000),
    err: null,
    instructions,
    innerInstructions: [],
    accountKeys,
    preTokenBalances: [],
    postTokenBalances,
  };
}

describe('AUD-009: ATA derivation fallback', () => {
  it('passes when owner is null but accounts match expected ATAs', () => {
    const tx = makeParsedTx({
      signature: 'ata-fallback-pass',
      transfers: [
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: null,
          destOwner: null,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
      expectedSourceAta: MERCHANT_ATA,
      expectedDestinationAta: DEST_ATA,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(5_000_000n);
    }
  });

  it('fails SOURCE_MISMATCH when owner is null and source is not the expected ATA', () => {
    const tx = makeParsedTx({
      signature: 'ata-fallback-wrong-source',
      transfers: [
        {
          source: ATTACKER_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: null,
          destOwner: null,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
      expectedSourceAta: MERCHANT_ATA,
      expectedDestinationAta: DEST_ATA,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('SOURCE_MISMATCH');
  });

  it('fails when ATAs are NOT passed and owners are missing (pre-fix behavior)', () => {
    const tx = makeParsedTx({
      signature: 'no-ata-args',
      transfers: [
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: null,
          destOwner: null,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('SOURCE_MISMATCH');
  });

  it('uses RPC-reported owner when present, ignoring ATA fallback', () => {
    const tx = makeParsedTx({
      signature: 'owner-wins',
      transfers: [
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: 'SomeoneElse',
          destOwner: DEST_WALLET,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
      expectedSourceAta: MERCHANT_ATA,
      expectedDestinationAta: DEST_ATA,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('SOURCE_MISMATCH');
  });
});

describe('AUD-009: multi-transfer scanning', () => {
  it('REGRESSION: passes if a later transfer satisfies the threshold', () => {
    const tx = makeParsedTx({
      signature: 'multi-pass',
      transfers: [
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 500_000n,
          sourceOwner: MERCHANT_WALLET,
          destOwner: DEST_WALLET,
        },
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: MERCHANT_WALLET,
          destOwner: DEST_WALLET,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.actualAmountRaw).toBe(5_000_000n);
  });

  it('returns INSUFFICIENT_AMOUNT with largest valid amount when all under threshold', () => {
    const tx = makeParsedTx({
      signature: 'multi-insufficient',
      transfers: [
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 500_000n,
          sourceOwner: MERCHANT_WALLET,
          destOwner: DEST_WALLET,
        },
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 300_000n,
          sourceOwner: MERCHANT_WALLET,
          destOwner: DEST_WALLET,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('INSUFFICIENT_AMOUNT');
      expect(result.detail).toMatch(/500000/);
    }
  });

  it('skips wrong-source transfers and finds the valid one', () => {
    const tx = makeParsedTx({
      signature: 'multi-source-mismatch-then-valid',
      transfers: [
        {
          source: ATTACKER_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: 'AttackerWallet',
          destOwner: DEST_WALLET,
        },
        {
          source: MERCHANT_ATA,
          destination: DEST_ATA,
          amountRaw: 5_000_000n,
          sourceOwner: MERCHANT_WALLET,
          destOwner: DEST_WALLET,
        },
      ],
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: MERCHANT_WALLET,
      expectedDestinationWallet: DEST_WALLET,
      minimumAmountRaw: 5_000_000n,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.sourceAccount).toBe(MERCHANT_ATA);
  });
});