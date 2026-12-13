import { describe, expect, it } from 'vitest';
import {
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from '@solana/kit';
import { buildSwapTransactionPlan } from '../src/solana/tx-builder.js';
import type { SolanaRpc } from '../src/solana/rpc.js';
import type { RawInstruction, SwapInstructions } from '../src/swaps/types.js';

const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const VALID_CUSTOMER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const VALID_INPUT_MINT = 'So11111111111111111111111111111111111111112';
const VALID_OUTPUT_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const VALID_BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';

function fakeRpc(): SolanaRpc {
  return {
    cluster: 'devnet',
    getAccountExists: async () => null,
    getTransaction: async () => null,
    getSignatureStatuses: async () => [],
    getLatestBlockhash: async () => ({
      blockhash: VALID_BLOCKHASH,
      lastValidBlockHeight: 1,
    }),
    sendRawTransaction: async () => ({ signature: 'unused' }),
    getAddressLookupTable: async () => null,   // ← add
  };
}

function setComputeUnitLimitIx(units: number): RawInstruction {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(2, 0);
  buf.writeUInt32LE(units, 1);
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    data: buf.toString('base64'),
  };
}

function setComputeUnitPriceIx(microLamports: bigint): RawInstruction {
  const buf = Buffer.alloc(9);
  buf.writeUInt8(3, 0);
  buf.writeBigUInt64LE(microLamports, 1);
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    data: buf.toString('base64'),
  };
}

function fakeSwapIx(): RawInstruction {
  return {
    programId: MEMO_PROGRAM_ID,
    accounts: [],
    data: Buffer.from('aud-004-test', 'utf-8').toString('base64'),
  };
}

function countComputeBudget(plan: { messageBase64: string }): {
  limits: number;
  prices: number;
} {
  const txDecoder = getTransactionDecoder();
  const msgDecoder = getCompiledTransactionMessageDecoder();
  const wireBytes = new Uint8Array(Buffer.from(plan.messageBase64, 'base64'));
  const tx = txDecoder.decode(wireBytes);
  const msg = msgDecoder.decode(tx.messageBytes);

  const msgAny = msg as unknown as {
    staticAccounts?: readonly string[];
    instructions?: readonly {
      programAddressIndex: number;
      accountKeyIndexes: readonly number[];
      data: Uint8Array;
    }[];
  };
  const staticAccounts = msgAny.staticAccounts ?? [];
  const instructions = msgAny.instructions ?? [];

  let limits = 0;
  let prices = 0;
  for (const ix of instructions) {
    const programId = staticAccounts[ix.programAddressIndex];
    if (programId !== COMPUTE_BUDGET_PROGRAM_ID) continue;
    const disc = ix.data[0];
    if (disc === 2) limits++;
    else if (disc === 3) prices++;
  }
  return { limits, prices };
}

describe('buildSwapTransactionPlan ComputeBudget handling (AUD-004)', () => {
  it('emits exactly one SetComputeUnitLimit + one SetComputeUnitPrice when provider supplies both', async () => {
    const swapInstructions: SwapInstructions = {
      computeBudgetInstructions: [
        setComputeUnitLimitIx(600_000),
        setComputeUnitPriceIx(50_000n),
      ],
      setupInstructions: [],
      swapInstruction: fakeSwapIx(),
      cleanupInstruction: null,
      otherInstructions: [],
      addressesByLookupTableAddress: {},
    };

    const plan = await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions,
      rpc: fakeRpc(),
    });

    const counts = countComputeBudget(plan);
    expect(counts.limits).toBe(1);
    expect(counts.prices).toBe(1);
  });

  it('falls back to backend defaults when provider supplies no computeBudgetInstructions', async () => {
    const swapInstructions: SwapInstructions = {
      computeBudgetInstructions: [],
      setupInstructions: [],
      swapInstruction: fakeSwapIx(),
      cleanupInstruction: null,
      otherInstructions: [],
      addressesByLookupTableAddress: {},
    };

    const plan = await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions,
      rpc: fakeRpc(),
    });

    const counts = countComputeBudget(plan);
    expect(counts.limits).toBe(1);
    expect(counts.prices).toBe(1);
  });

  it('deduplicates when provider supplies multiple of the same type', async () => {
    const swapInstructions: SwapInstructions = {
      computeBudgetInstructions: [
        setComputeUnitLimitIx(400_000),
        setComputeUnitLimitIx(600_000),
        setComputeUnitPriceIx(10_000n),
        setComputeUnitPriceIx(50_000n),
      ],
      setupInstructions: [],
      swapInstruction: fakeSwapIx(),
      cleanupInstruction: null,
      otherInstructions: [],
      addressesByLookupTableAddress: {},
    };

    const plan = await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions,
      rpc: fakeRpc(),
    });

    const counts = countComputeBudget(plan);
    expect(counts.limits).toBe(1);
    expect(counts.prices).toBe(1);
  });
});