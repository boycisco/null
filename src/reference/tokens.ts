/**
 * Canonical Solana payment-token registry (ADR-005, ADR-006).
 *
 * Token identity is (network, mint_address, token_program) — never symbol.
 * Enabling a token is an internal decision; adding one here does NOT
 * imply it is safe to use. is_enabled must reflect the risk review.
 *
 * All current tokens use the legacy SPL Token program.
 * Token-2022 tokens are not seeded in V1.
 */
export interface TokenSeed {
  network: 'mainnet-beta' | 'devnet';
  mintAddress: string;
  tokenProgram: string;
  symbol: string;
  name: string;
  decimals: number;
  isStablecoin: boolean;
  riskStatus: string;
  isEnabled: boolean;
}

// Legacy SPL Token program (Tokenkeg...). USDC and wrapped SOL both use it.
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

export const PAYMENT_TOKENS: TokenSeed[] = [
  {
    network: 'mainnet-beta',
    mintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    tokenProgram: TOKEN_PROGRAM,
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    isStablecoin: true,
    riskStatus: 'safe',
    isEnabled: true,
  },
  {
    network: 'devnet',
    mintAddress: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    tokenProgram: TOKEN_PROGRAM,
    symbol: 'USDC',
    name: 'USD Coin (Devnet)',
    decimals: 6,
    isStablecoin: true,
    riskStatus: 'safe',
    isEnabled: true,
  },
  {
    network: 'mainnet-beta',
    mintAddress: 'So11111111111111111111111111111111111111112',
    tokenProgram: TOKEN_PROGRAM,
    symbol: 'SOL',
    name: 'Wrapped SOL',
    decimals: 9,
    isStablecoin: false,
    riskStatus: 'safe',
    isEnabled: true,
  },
  {
    network: 'devnet',
    mintAddress: 'So11111111111111111111111111111111111111112',
    tokenProgram: TOKEN_PROGRAM,
    symbol: 'SOL',
    name: 'Wrapped SOL (Devnet)',
    decimals: 9,
    isStablecoin: false,
    riskStatus: 'safe',
    isEnabled: true,
  },
];