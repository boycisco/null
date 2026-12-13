/**
 * Deterministic Solana transaction fixtures for tests.
 *
 * These mimic the raw JSON-RPC `getParsedTransaction` shape. They are not
 * live signatures — no network call ever occurs in tests. Phase 7b and
 * Phase 8 reuse these for verification tests and local replays.
 *
 * Wallet and token-account strings are placeholders; `verifyPayment` does
 * not validate them as real base58 addresses. Phase 8 integration tests
 * will use real mainnet signatures.
 */

export const MAINNET_USDC_MINT =
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SPL_TOKEN_PROGRAM =
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** Merchant wallet + its derived USDC ATA — both strings, matched together. */
export const MERCHANT_WALLET = 'MerchantWallet111';
export const MERCHANT_ATA = 'UsdcAtaMerchant111';

export const CUSTOMER_WALLET = 'CustWallet111';
export const CUSTOMER_ATA = 'UsdcAtaCustomer111';

/** A wallet that is NOT the expected merchant — used in adversarial fixtures. */
export const ATTACKER_WALLET = 'AttackerWallet999';
export const ATTACKER_ATA = 'UsdcAtaAttacker999';

/**
 * Happy-path direct USDC `transferChecked` with owner-match post-balances.
 * This is the canonical shape that Phase 7b must accept.
 */
export const USDC_TRANSFER_CHECKED_FIXTURE = {
  slot: 250_000_000,
  blockTime: 1_700_000_000,
  transaction: {
    signatures: [
      'TestUsdcTransferSignature1111111111111111111111111111111',
    ],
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
              tokenAmount: { amount: '10000000', decimals: 6, uiAmount: 10 },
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
    preTokenBalances: [
      {
        accountIndex: 1,
        mint: MAINNET_USDC_MINT,
        owner: CUSTOMER_WALLET,
        uiTokenAmount: { amount: '10000000', decimals: 6, uiAmount: 10 },
      },
      {
        accountIndex: 2,
        mint: MAINNET_USDC_MINT,
        owner: MERCHANT_WALLET,
        uiTokenAmount: { amount: '0', decimals: 6, uiAmount: 0 },
      },
    ],
    postTokenBalances: [
      {
        accountIndex: 1,
        mint: MAINNET_USDC_MINT,
        owner: CUSTOMER_WALLET,
        uiTokenAmount: { amount: '0', decimals: 6, uiAmount: 0 },
      },
      {
        accountIndex: 2,
        mint: MAINNET_USDC_MINT,
        owner: MERCHANT_WALLET,
        uiTokenAmount: { amount: '10000000', decimals: 6, uiAmount: 10 },
      },
    ],
  },
};

/**
 * Same shape as the happy path, but with `postTokenBalances` empty.
 * Forces `verifyPayment` to fall back to ATA derivation. Passes only if
 * `destination === expectedMerchantAta`.
 */
export const NO_POST_BALANCES_FIXTURE = (() => {
  const base = JSON.parse(JSON.stringify(USDC_TRANSFER_CHECKED_FIXTURE));
  base.meta.postTokenBalances = [];
  return base;
})();

/**
 * Adversarial: `postTokenBalances` explicitly reports that the destination
 * account is owned by `ATTACKER_WALLET`, not the merchant. `verifyPayment`
 * MUST return `DESTINATION_OWNER_MISMATCH` regardless of what the customer
 * or the on-chain instruction *claims*.
 */
export const MALICIOUS_DESTINATION_FIXTURE = (() => {
  const base = JSON.parse(JSON.stringify(USDC_TRANSFER_CHECKED_FIXTURE));
  base.meta.postTokenBalances = [
    {
      accountIndex: 1,
      mint: MAINNET_USDC_MINT,
      owner: CUSTOMER_WALLET,
      uiTokenAmount: { amount: '0', decimals: 6, uiAmount: 0 },
    },
    {
      accountIndex: 2,
      mint: MAINNET_USDC_MINT,
      owner: ATTACKER_WALLET,
      uiTokenAmount: { amount: '10000000', decimals: 6, uiAmount: 10 },
    },
  ];
  return base;
})();

/**
 * Failure case: same shape, but the SPL token program reports an error.
 * `verifyPayment` must reject with `FAILED_TX` before looking at transfers.
 */
export const FAILED_TRANSFER_FIXTURE = (() => {
  const base = JSON.parse(JSON.stringify(USDC_TRANSFER_CHECKED_FIXTURE));
  base.meta.err = { InstructionError: [0, { Custom: 1 }] };
  return base;
})();

/**
 * Jupiter-style transfer nested inside an inner instruction. Used by
 * Phase 7a tests for extraction. Phase 7b's strict policy will fail on
 * the outer Jupiter instruction's lack of a USDC transfer to merchant —
 * that's expected and correct until Phase 9 refines swap verification.
 */
export const INNER_USDC_TRANSFER_FIXTURE = {
  slot: 250_000_001,
  blockTime: 1_700_000_100,
  transaction: {
    signatures: [
      'TestInnerTransferSignature22222222222222222222222222222',
    ],
    message: {
      accountKeys: [
        { pubkey: 'CustWallet222', signer: true, writable: true },
        { pubkey: 'UsdcAtaCustomer222', signer: false, writable: true },
        { pubkey: 'UsdcAtaMerchant222', signer: false, writable: true },
      ],
      instructions: [
        {
          programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
          accounts: ['CustWallet222'],
          data: 'swapdata',
        },
      ],
    },
  },
  meta: {
    err: null,
    innerInstructions: [
      {
        index: 0,
        instructions: [
          {
            programId: SPL_TOKEN_PROGRAM,
            program: 'spl-token',
            parsed: {
              type: 'transferChecked',
              info: {
                source: 'UsdcAtaCustomer222',
                destination: 'UsdcAtaMerchant222',
                authority: 'CustWallet222',
                mint: MAINNET_USDC_MINT,
                tokenAmount: {
                  amount: '1500000',
                  decimals: 6,
                  uiAmount: 1.5,
                },
              },
            },
            accounts: [
              'UsdcAtaCustomer222',
              'UsdcAtaMerchant222',
              'CustWallet222',
            ],
            data: '',
          },
        ],
      },
    ],
    preTokenBalances: [],
    postTokenBalances: [],
  },
};