import { describe, expect, it } from 'vitest';
import { buildSwapTransactionPlan } from '../src/solana/tx-builder.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import type { RawInstruction, SwapInstructions } from '../src/swaps/types.js';

const VALID_CUSTOMER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const VALID_INPUT_MINT = 'So11111111111111111111111111111111111111112';
const VALID_OUTPUT_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const VALID_BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const FAKE_ALT_ADDR = 'ALTarAyy1U1WjTz7NqW5XhQ7GzJvX4JpP4pP4pP4pP4pP';
const FAKE_ALT_ACCOUNT_1 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const FAKE_ALT_ACCOUNT_2 = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function fakeRpc(): FixtureSolanaRpc {
  return new FixtureSolanaRpc({
    blockhash: VALID_BLOCKHASH,
    lastValidBlockHeight: 1,
  });
}

function fakeSwapIx(): RawInstruction {
  return {
    programId: MEMO_PROGRAM_ID,
    accounts: [],
    data: Buffer.from('aud-003-test', 'utf-8').toString('base64'),
  };
}

function baseSwapInstructions(
  overrides: Partial<SwapInstructions> = {},
): SwapInstructions {
  return {
    computeBudgetInstructions: [],
    setupInstructions: [],
    swapInstruction: fakeSwapIx(),
    cleanupInstruction: null,
    otherInstructions: [],
    addressesByLookupTableAddress: {},
    addressLookupTableAddresses: [],
    ...overrides,
  };
}

describe('buildSwapTransactionPlan ALT handling (AUD-003)', () => {
  it('does not call getAddressLookupTable when no ALTs are referenced', async () => {
    const rpc = fakeRpc();
    await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions: baseSwapInstructions(),
      rpc,
    });
    expect(rpc.lookupTableCalls).toHaveLength(0);
  });

  it('fetches each referenced ALT via RPC', async () => {
    const rpc = fakeRpc();
    rpc.setAddressLookupTable(FAKE_ALT_ADDR, [
      FAKE_ALT_ACCOUNT_1,
      FAKE_ALT_ACCOUNT_2,
    ]);
    await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions: baseSwapInstructions({
        addressLookupTableAddresses: [FAKE_ALT_ADDR],
      }),
      rpc,
    });
    expect(rpc.lookupTableCalls).toEqual([FAKE_ALT_ADDR]);
  });

  it('compiles successfully when ALT fetch returns null (RPC unavailable or table missing)', async () => {
    const rpc = fakeRpc();
    // Never registered → getAddressLookupTable returns null.
    const plan = await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions: baseSwapInstructions({
        addressLookupTableAddresses: [FAKE_ALT_ADDR],
      }),
      rpc,
    });
    expect(plan.messageBase64).toBeTruthy();
    expect(plan.messageHash).toBeTruthy();
  });

  it('compiles successfully when ALT content is fetched (compression path exercised)', async () => {
    const rpc = fakeRpc();
    rpc.setAddressLookupTable(FAKE_ALT_ADDR, [
      FAKE_ALT_ACCOUNT_1,
      FAKE_ALT_ACCOUNT_2,
    ]);
    const plan = await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions: baseSwapInstructions({
        addressLookupTableAddresses: [FAKE_ALT_ADDR],
      }),
      rpc,
    });
    expect(plan.messageBase64).toBeTruthy();
    expect(plan.messageHash).toBeTruthy();
  });

  it('handles multiple ALTs', async () => {
    const rpc = fakeRpc();
    const ALT_ADDR_2 = 'ALTbbBxx2U2WjTz7NqW5XhQ7GzJvX4JpP4pP4pP4pP4pP';
    rpc.setAddressLookupTable(FAKE_ALT_ADDR, [FAKE_ALT_ACCOUNT_1]);
    rpc.setAddressLookupTable(ALT_ADDR_2, [FAKE_ALT_ACCOUNT_2]);
    await buildSwapTransactionPlan({
      customerWallet: VALID_CUSTOMER,
      inputMint: VALID_INPUT_MINT,
      outputMint: VALID_OUTPUT_MINT,
      inputAmountRaw: 1_000_000n,
      minimumOutputRaw: 500_000n,
      swapInstructions: baseSwapInstructions({
        addressLookupTableAddresses: [FAKE_ALT_ADDR, ALT_ADDR_2],
      }),
      rpc,
    });
    expect(rpc.lookupTableCalls).toEqual([FAKE_ALT_ADDR, ALT_ADDR_2]);
  });
});