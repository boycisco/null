import { describe, expect, it } from 'vitest';
import { NoopSolanaRpc } from '../src/solana/rpc-stub.js';
import { transformParsedTransaction } from '../src/solana/transform.js';
import { extractSplTransfers, SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';
import {
  FAILED_TRANSFER_FIXTURE,
  INNER_USDC_TRANSFER_FIXTURE,
  MAINNET_USDC_MINT,
  USDC_TRANSFER_CHECKED_FIXTURE,
} from './fixtures/solana-transactions.js';

describe('NoopSolanaRpc', () => {
  it('returns null from getAccountExists', async () => {
    const rpc = new NoopSolanaRpc();
    expect(await rpc.getAccountExists('any')).toBeNull();
  });

  it('throws on getTransaction', async () => {
    const rpc = new NoopSolanaRpc();
    await expect(
      rpc.getTransaction({ signature: 'sig' }),
    ).rejects.toThrow(/Phase 8/);
  });

  it('throws on getSignatureStatuses', async () => {
    const rpc = new NoopSolanaRpc();
    await expect(rpc.getSignatureStatuses(['sig'])).rejects.toThrow(/Phase 8/);
  });

  it('throws on getLatestBlockhash', async () => {
    const rpc = new NoopSolanaRpc();
    await expect(rpc.getLatestBlockhash()).rejects.toThrow(/Phase 8/);
  });

  it('reports mainnet-beta as its cluster', () => {
    const rpc = new NoopSolanaRpc();
    expect(rpc.cluster).toBe('mainnet-beta');
  });
});

describe('transformParsedTransaction', () => {
  it('transforms a valid raw transaction', () => {
    const raw = USDC_TRANSFER_CHECKED_FIXTURE;
    const sig = raw.transaction.signatures[0];
    const tx = transformParsedTransaction(raw, sig!);
    expect(tx.signature).toBe(sig);
    expect(tx.slot).toBe(raw.slot);
    expect(tx.blockTime).toBe(raw.blockTime);
    expect(tx.err).toBeNull();
    expect(tx.instructions).toHaveLength(1);
    expect(tx.instructions[0]!.programId).toBe(SPL_TOKEN_PROGRAM);
    expect(tx.innerInstructions).toHaveLength(0);
  });

  it('transforms a transaction with inner instructions', () => {
    const raw = INNER_USDC_TRANSFER_FIXTURE;
    const tx = transformParsedTransaction(raw, raw.transaction.signatures[0]!);
    expect(tx.innerInstructions).toHaveLength(1);
    expect(tx.innerInstructions[0]!.outerIndex).toBe(0);
    expect(tx.innerInstructions[0]!.innerIndex).toBe(0);
    expect(tx.innerInstructions[0]!.parsed?.type).toBe('transferChecked');
  });

  it('captures err from meta', () => {
    const raw = FAILED_TRANSFER_FIXTURE;
    const tx = transformParsedTransaction(raw, raw.transaction.signatures[0]!);
    expect(tx.err).not.toBeNull();
    expect(tx.err).toHaveProperty('InstructionError');
  });

  it('throws on null input', () => {
    expect(() => transformParsedTransaction(null, 'sig')).toThrow(/not an object/);
  });

  it('throws when slot is missing', () => {
    expect(() =>
      transformParsedTransaction({ transaction: {}, meta: {} }, 'sig'),
    ).toThrow(/missing slot/);
  });

  it('throws when transaction is missing', () => {
    expect(() =>
      transformParsedTransaction({ slot: 1, meta: {} }, 'sig'),
    ).toThrow(/missing transaction/);
  });

  it('throws when meta is missing', () => {
    expect(() =>
      transformParsedTransaction(
        {
          slot: 1,
          transaction: {
            signatures: ['sig'],
            message: { instructions: [] },
          },
        },
        'sig',
      ),
    ).toThrow(/missing meta/);
  });

  it('throws when signatures are missing', () => {
    expect(() =>
      transformParsedTransaction(
        {
          slot: 1,
          transaction: { message: { instructions: [] } },
          meta: { err: null },
        },
        'sig',
      ),
    ).toThrow(/missing signatures/);
  });
});

describe('extractSplTransfers', () => {
  it('extracts a transferChecked from top-level instructions', () => {
    const raw = USDC_TRANSFER_CHECKED_FIXTURE;
    const tx = transformParsedTransaction(raw, raw.transaction.signatures[0]!);
    const transfers = extractSplTransfers(tx);
    expect(transfers).toHaveLength(1);
    const t = transfers[0]!;
    expect(t.instructionType).toBe('transferChecked');
    expect(t.mint).toBe(MAINNET_USDC_MINT);
    expect(t.source).toBe('UsdcAtaCustomer111');
    expect(t.destination).toBe('UsdcAtaMerchant111');
    expect(t.authority).toBe('CustWallet111');
    expect(t.amountRaw).toBe(10_000_000n);
    expect(t.programId).toBe(SPL_TOKEN_PROGRAM);
  });

  it('extracts an inner-instruction transfer', () => {
    const raw = INNER_USDC_TRANSFER_FIXTURE;
    const tx = transformParsedTransaction(raw, raw.transaction.signatures[0]!);
    const transfers = extractSplTransfers(tx);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.mint).toBe(MAINNET_USDC_MINT);
    expect(transfers[0]!.amountRaw).toBe(1_500_000n);
  });

  it('extracts transfers even from a failed transaction (validation is upstream)', () => {
    // extractSplTransfers is a pure instruction parser; it does not gate on
    // tx.err. Phase 7b verification must reject failed transactions
    // explicitly. This test documents that split.
    const raw = FAILED_TRANSFER_FIXTURE;
    const tx = transformParsedTransaction(raw, raw.transaction.signatures[0]!);
    const transfers = extractSplTransfers(tx);
    expect(transfers).toHaveLength(1);
  });

  it('returns [] for an empty transaction', () => {
    const tx = transformParsedTransaction(
      {
        slot: 1,
        blockTime: null,
        transaction: {
          signatures: ['sig'],
          message: { instructions: [] },
        },
        meta: { err: null, innerInstructions: [] },
      },
      'sig',
    );
    expect(extractSplTransfers(tx)).toEqual([]);
  });

  it('skips non-SPL-token programs', () => {
    const tx = transformParsedTransaction(
      {
        slot: 1,
        blockTime: null,
        transaction: {
          signatures: ['sig'],
          message: {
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
      'sig',
    );
    expect(extractSplTransfers(tx)).toEqual([]);
  });

  it('handles an unchecked transfer (mint null)', () => {
    const tx = transformParsedTransaction(
      {
        slot: 1,
        blockTime: null,
        transaction: {
          signatures: ['sig'],
          message: {
            instructions: [
              {
                programId: SPL_TOKEN_PROGRAM,
                program: 'spl-token',
                parsed: {
                  type: 'transfer',
                  info: {
                    source: 'src',
                    destination: 'dst',
                    authority: 'auth',
                    amount: '500',
                  },
                },
                accounts: ['src', 'dst', 'auth'],
                data: '',
              },
            ],
          },
        },
        meta: { err: null, innerInstructions: [] },
      },
      'sig',
    );
    const transfers = extractSplTransfers(tx);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.instructionType).toBe('transfer');
    expect(transfers[0]!.mint).toBeNull();
    expect(transfers[0]!.amountRaw).toBe(500n);
  });
});