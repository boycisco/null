import { describe, expect, it } from 'vitest';
import {
  buildDirectUsdcTransferPlan,
  buildSwapTransactionPlan,
} from '../src/solana/tx-builder.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { isValidAddress } from '../src/solana/address.js';
import { NoopSolanaRpc } from '../src/solana/rpc-stub.js';
import type { SwapInstructions } from '../src/swaps/types.js';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const CUSTOMER = 'So11111111111111111111111111111111111111112';
const MERCHANT = 'BvTpVzWc9r2bLfRu4Lj9vPdmCk8sGt5eWm3Z2yKx3j7X';
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

function fixtureRpc(): FixtureSolanaRpc {
  return new FixtureSolanaRpc({
    blockhash: FIXED_BLOCKHASH,
    lastValidBlockHeight: 250_000_500,
  });
}

describe('tx-builder — direct USDC transfer plan', () => {
  it('returns a non-empty base64 message and a coherent summary', async () => {
    const plan = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 10_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });

    expect(plan.messageBase64).toBeTruthy();
    expect(plan.messageBase64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(plan.messageBase64.length).toBeGreaterThan(80);

    expect(plan.summary.from).toBe(CUSTOMER);
    expect(plan.summary.merchantWallet).toBe(MERCHANT);
    expect(plan.summary.mint).toBe(USDC_MINT);
    expect(plan.summary.amountRaw).toBe('10000000');
    expect(plan.summary.decimals).toBe(6);
    expect(plan.summary.feePayer).toBe(CUSTOMER);
    expect(plan.summary.recentBlockhash).toBe(FIXED_BLOCKHASH);
    expect(plan.summary.lastValidBlockHeight).toBe(250_000_500);
    expect(plan.summary.network).toBe('mainnet-beta');

    expect(isValidAddress(plan.summary.toAta)).toBe(true);
    expect(plan.summary.toAta).not.toBe(CUSTOMER);
    expect(plan.summary.toAta).not.toBe(MERCHANT);
  });

  it('is deterministic for the same inputs and same blockhash', async () => {
    const a = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 10_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    const b = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 10_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    expect(a.messageBase64).toBe(b.messageBase64);
  });

  it('produces a different message for a different amount', async () => {
    const a = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 10_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    const b = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 20_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    expect(a.messageBase64).not.toBe(b.messageBase64);
  });

  it('rejects a non-positive amount', async () => {
    await expect(
      buildDirectUsdcTransferPlan({
        customerWallet: CUSTOMER,
        merchantWallet: MERCHANT,
        usdcMint: USDC_MINT,
        amountRaw: 0n,
        decimals: 6,
        network: 'mainnet-beta',
        rpc: fixtureRpc(),
      }),
    ).rejects.toThrow(/positive/);
  });

  it('rejects an invalid customer wallet', async () => {
    await expect(
      buildDirectUsdcTransferPlan({
        customerWallet: 'not-a-wallet',
        merchantWallet: MERCHANT,
        usdcMint: USDC_MINT,
        amountRaw: 1n,
        decimals: 6,
        network: 'mainnet-beta',
        rpc: fixtureRpc(),
      }),
    ).rejects.toThrow(/invalid Solana/);
  });

  it('propagates the RPC blockhash error (NoopSolanaRpc throws)', async () => {
    await expect(
      buildDirectUsdcTransferPlan({
        customerWallet: CUSTOMER,
        merchantWallet: MERCHANT,
        usdcMint: USDC_MINT,
        amountRaw: 1n,
        decimals: 6,
        network: 'mainnet-beta',
        rpc: new NoopSolanaRpc(),
      }),
    ).rejects.toThrow(/Phase 8/);
  });
});

describe('tx-builder — includeAtaCreate', () => {
  it('default (false) produces no ataCreatePayer in summary', async () => {
    const plan = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 1_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    expect(plan.summary.ataCreatePayer).toBeNull();
    expect(plan.summary.ataCreateRentLamports).toBeNull();
  });

  it('true prepends an ATA-create instruction and pays rent from customer', async () => {
    const withoutCreate = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 1_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });
    const withCreate = await buildDirectUsdcTransferPlan({
      customerWallet: CUSTOMER,
      merchantWallet: MERCHANT,
      usdcMint: USDC_MINT,
      amountRaw: 1_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
      includeAtaCreate: true,
    });
    expect(withoutCreate.messageBase64).not.toBe(withCreate.messageBase64);
    expect(withCreate.summary.ataCreatePayer).toBe(CUSTOMER);
    expect(withCreate.summary.ataCreateRentLamports).toBeGreaterThan(0);
    expect(withoutCreate.summary.recentBlockhash).toBe(
      withCreate.summary.recentBlockhash,
    );
  });
});

describe('tx-builder — swap transaction plan', () => {
  const dummyInstructions: SwapInstructions = {
    computeBudgetInstructions: [],
    setupInstructions: [],
    swapInstruction: {
      programId: '11111111111111111111111111111111',
      accounts: [],
      data: '',
    },
    cleanupInstruction: null,
    otherInstructions: [],
    addressesByLookupTableAddress: {},
  };

  it('returns a valid base64 message and summary', async () => {
    const plan = await buildSwapTransactionPlan({
      customerWallet: CUSTOMER,
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      inputAmountRaw: 50_000_000n,
      minimumOutputRaw: 100_000_000n,
      swapInstructions: dummyInstructions,
      rpc: fixtureRpc(),
    });

    expect(plan.messageBase64).toBeTruthy();
    expect(plan.summary.from).toBe(CUSTOMER);
    expect(plan.summary.inputMint).toBe(SOL_MINT);
    expect(plan.summary.outputMint).toBe(USDC_MINT);
    expect(plan.summary.inputAmountRaw).toBe('50000000');
    expect(plan.summary.minimumOutputRaw).toBe('100000000');
    expect(plan.summary.recentBlockhash).toBe(FIXED_BLOCKHASH);
  });
});