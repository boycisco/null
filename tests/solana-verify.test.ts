import { describe, expect, it } from 'vitest';
import { verifyPayment } from '../src/solana/verify.js';
import { verifySwapPayment } from '../src/solana/verify.js';
import { transformParsedTransaction } from '../src/solana/transform.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import {
  ATTACKER_ATA,
  ATTACKER_WALLET,
  CUSTOMER_ATA,
  CUSTOMER_WALLET,
  MAINNET_USDC_MINT,
  MALICIOUS_DESTINATION_FIXTURE,
  MERCHANT_ATA,
  MERCHANT_WALLET,
  NO_POST_BALANCES_FIXTURE,
  SPL_TOKEN_PROGRAM,
  USDC_TRANSFER_CHECKED_FIXTURE,
  FAILED_TRANSFER_FIXTURE,
} from './fixtures/solana-transactions.js';

function txFrom(raw: unknown): ParsedTransaction {
  const sig =
    (raw as { transaction: { signatures: string[] } }).transaction
      .signatures[0]!;
  return transformParsedTransaction(raw, sig);
}

const happyTx = txFrom(USDC_TRANSFER_CHECKED_FIXTURE);

describe('verifyPayment — happy paths', () => {
  it('passes when postTokenBalances confirms merchant ownership', () => {
    const result = verifyPayment({
      tx: happyTx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(10_000_000n);
      expect(result.surplusRaw).toBe(0n);
      expect(result.slot).toBe(250_000_000);
      expect(result.destinationAccount).toBe(MERCHANT_ATA);
      expect(result.transferCount).toBe(1);
    }
  });

  it('reports surplus when received > minimum', () => {
    const result = verifyPayment({
      tx: happyTx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 5_000_000n,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(10_000_000n);
      expect(result.surplusRaw).toBe(5_000_000n);
    }
  });

  it('passes via ATA fallback when postTokenBalances is empty', () => {
    const result = verifyPayment({
      tx: txFrom(NO_POST_BALANCES_FIXTURE),
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(true);
  });
});

describe('verifyPayment — adversarial destination', () => {
  it('hard-fails with DESTINATION_OWNER_MISMATCH when post-balance owner is not merchant', () => {
    const result = verifyPayment({
      tx: txFrom(MALICIOUS_DESTINATION_FIXTURE),
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('DESTINATION_OWNER_MISMATCH');
      expect(result.detail).toContain(MERCHANT_ATA);
    }
  });

  it('hard-fails even if the destination account is an ATA-shaped name owned by attacker', () => {
    // Construct a case where expectedMerchantAta happens to equal the
    // attacker's ATA string (i.e., caller had wrong expectations). The
    // post-balance owner MUST override the ATA match.
    const result = verifyPayment({
      tx: txFrom(MALICIOUS_DESTINATION_FIXTURE),
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: ATTACKER_ATA, // wrong on purpose
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('DESTINATION_OWNER_MISMATCH');
    }
  });
});

describe('verifyPayment — unverifiable destination', () => {
  it('fails with DESTINATION_UNVERIFIED when no post-balance and ATA does not match', () => {
    const result = verifyPayment({
      tx: txFrom(NO_POST_BALANCES_FIXTURE),
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: 'DifferentAta00000', // wrong on purpose
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('DESTINATION_UNVERIFIED');
    }
  });
});

describe('verifyPayment — failure modes', () => {
  it('fails with FAILED_TX when meta.err is set', () => {
    const result = verifyPayment({
      tx: txFrom(FAILED_TRANSFER_FIXTURE),
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('FAILED_TX');
  });

  it('fails with WRONG_MINT when no transfers match expectedMint', () => {
    const result = verifyPayment({
      tx: happyTx,
      expectedMint: 'WrongMint111111111111111111111111111111111',
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('WRONG_MINT');
  });

  it('fails with INSUFFICIENT_AMOUNT when total < minimum', () => {
    const result = verifyPayment({
      tx: happyTx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 20_000_000n, // needed 20, received 10
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('INSUFFICIENT_AMOUNT');
  });

  it('fails with NO_TRANSFERS when tx has zero SPL transfers', () => {
    const emptyTx = transformParsedTransaction(
      {
        slot: 1,
        blockTime: null,
        transaction: {
          signatures: ['sigEmpty'],
          message: {
            accountKeys: [],
            instructions: [
              {
                programId: 'ComputeBudget111111111111111111111111111111',
                accounts: [],
                data: 'x',
              },
            ],
          },
        },
        meta: { err: null, innerInstructions: [] },
      },
      'sigEmpty',
    );
    const result = verifyPayment({
      tx: emptyTx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 1n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('NO_TRANSFERS');
  });
});

describe('verifyPayment — multiple transfers', () => {
  it('sums multiple transfers to the merchant', () => {
    // Two transferChecked USDC instructions, both to the merchant.
    const tx = transformParsedTransaction(
      {
        slot: 42,
        blockTime: 1_700_000_500,
        transaction: {
          signatures: ['sigMulti'],
          message: {
            accountKeys: [
              { pubkey: CUSTOMER_WALLET, signer: true, writable: true },
              { pubkey: CUSTOMER_ATA, signer: false, writable: true },
              { pubkey: MERCHANT_ATA, signer: false, writable: true },
            ],
            instructions: [
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: CUSTOMER_ATA,
                    destination: MERCHANT_ATA,
                    authority: CUSTOMER_WALLET,
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '4000000', decimals: 6 },
                  },
                },
                accounts: [CUSTOMER_ATA, MERCHANT_ATA, CUSTOMER_WALLET],
                data: '',
              },
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: CUSTOMER_ATA,
                    destination: MERCHANT_ATA,
                    authority: CUSTOMER_WALLET,
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '6000000', decimals: 6 },
                  },
                },
                accounts: [CUSTOMER_ATA, MERCHANT_ATA, CUSTOMER_WALLET],
                data: '',
              },
            ],
          },
        },
        meta: {
          err: null,
          innerInstructions: [],
          preTokenBalances: [],
          postTokenBalances: [
            {
              accountIndex: 2,
              mint: MAINNET_USDC_MINT,
              owner: MERCHANT_WALLET,
              uiTokenAmount: { amount: '10000000', decimals: 6 },
            },
          ],
        },
      },
      'sigMulti',
    );

    const result = verifyPayment({
      tx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(10_000_000n);
      expect(result.transferCount).toBe(2);
    }
  });

  it('hard-fails if any USDC transfer in the tx goes to a mismatched owner', () => {
    // Two USDC transfers: one to merchant, one to attacker. Under the
    // strict policy this must fail — Phase 9 will relax for swaps.
    const tx = transformParsedTransaction(
      {
        slot: 43,
        blockTime: 1_700_000_600,
        transaction: {
          signatures: ['sigMixed'],
          message: {
            accountKeys: [
              { pubkey: CUSTOMER_WALLET, signer: true, writable: true },
              { pubkey: CUSTOMER_ATA, signer: false, writable: true },
              { pubkey: MERCHANT_ATA, signer: false, writable: true },
              { pubkey: ATTACKER_ATA, signer: false, writable: true },
            ],
            instructions: [
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: CUSTOMER_ATA,
                    destination: MERCHANT_ATA,
                    authority: CUSTOMER_WALLET,
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '10000000', decimals: 6 },
                  },
                },
                accounts: [CUSTOMER_ATA, MERCHANT_ATA, CUSTOMER_WALLET],
                data: '',
              },
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: CUSTOMER_ATA,
                    destination: ATTACKER_ATA,
                    authority: CUSTOMER_WALLET,
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '1000000', decimals: 6 },
                  },
                },
                accounts: [CUSTOMER_ATA, ATTACKER_ATA, CUSTOMER_WALLET],
                data: '',
              },
            ],
          },
        },
        meta: {
          err: null,
          innerInstructions: [],
          preTokenBalances: [],
          postTokenBalances: [
            {
              accountIndex: 2,
              mint: MAINNET_USDC_MINT,
              owner: MERCHANT_WALLET,
              uiTokenAmount: { amount: '10000000', decimals: 6 },
            },
            {
              accountIndex: 3,
              mint: MAINNET_USDC_MINT,
              owner: ATTACKER_WALLET,
              uiTokenAmount: { amount: '1000000', decimals: 6 },
            },
          ],
        },
      },
      'sigMixed',
    );

    const result = verifyPayment({
      tx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: MERCHANT_ATA,
      minimumOutputRaw: 10_000_000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('DESTINATION_OWNER_MISMATCH');
      expect(result.detail).toContain(ATTACKER_ATA);
    }
  });
});

describe('verifySwapPayment — swap-aware logic', () => {
  it('finds the final merchant transfer, ignoring intermediate pool transfers', () => {
    // Construct a tx with TWO USDC transfers:
    // 1. Pool -> Some intermediate account (not merchant)
    // 2. Pool -> Merchant (final output)
    const swapTx = transformParsedTransaction(
      {
        slot: 42,
        blockTime: 1_700_000_500,
        transaction: {
          signatures: ['sigSwap'],
          message: {
            accountKeys: [
              { pubkey: 'Pool111', signer: false, writable: true },
              { pubkey: 'IntermediateUsdc111', signer: false, writable: true },
              { pubkey: 'MerchantUsdcAta111', signer: false, writable: true },
            ],
            instructions: [
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: 'Pool111',
                    destination: 'IntermediateUsdc111', // goes to someone else
                    authority: 'Pool111',
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '1000', decimals: 6 },
                  },
                },
                accounts: ['Pool111', 'IntermediateUsdc111', 'Pool111'],
                data: '',
              },
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transferChecked',
                  info: {
                    source: 'Pool111',
                    destination: 'MerchantUsdcAta111', // goes to merchant!
                    authority: 'Pool111',
                    mint: MAINNET_USDC_MINT,
                    tokenAmount: { amount: '10000000', decimals: 6 },
                  },
                },
                accounts: ['Pool111', 'MerchantUsdcAta111', 'Pool111'],
                data: '',
              },
            ],
          },
        },
        meta: {
          err: null,
          innerInstructions: [],
          preTokenBalances: [],
          postTokenBalances: [
            {
              accountIndex: 2,
              mint: MAINNET_USDC_MINT,
              owner: MERCHANT_WALLET,
              uiTokenAmount: { amount: '10000000', decimals: 6 },
            },
          ],
        },
      },
      'sigSwap',
    );

    const result = verifySwapPayment({
      tx: swapTx,
      expectedMint: MAINNET_USDC_MINT,
      expectedMerchantWallet: MERCHANT_WALLET,
      expectedMerchantAta: 'MerchantUsdcAta111',
      minimumOutputRaw: 10_000_000n,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actualAmountRaw).toBe(10_000_000n); // It picked the second transfer
      expect(result.transferCount).toBe(1);
    }
  });
});