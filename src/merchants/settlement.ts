import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { merchantWallets, userWallets } from '../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { assertValidAddress } from '../solana/address.js';
import type { SolanaRpc } from '../solana/rpc.js';
import { deriveAta } from '../solana/usdc-account.js';
import { getMerchant } from './service.js';
import { config } from '../config.js';

export const USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_MINT_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

export function usdcMintForNetwork(network: string): string {
  if (network === 'mainnet-beta') return USDC_MINT_MAINNET;
  if (network === 'devnet') return USDC_MINT_DEVNET;
  throw new ValidationError(`unsupported network for USDC: ${network}`);
}

export interface SettlementWalletRecord {
  id: string;
  merchantId: string;
  network: string;
  address: string;
  verifiedAt: Date | null;
  isPrimary: boolean;
  createdAt: Date;
}

export type AtaStatus = 'exists' | 'missing' | 'unknown';

export interface AttachResult {
  wallet: SettlementWalletRecord;
  usdcAta: string;
  usdcAtaStatus: AtaStatus;
  warning?: string;
}

function toRecord(row: typeof merchantWallets.$inferSelect): SettlementWalletRecord {
  return {
    id: row.id,
    merchantId: row.merchantId,
    network: row.network,
    address: row.address,
    verifiedAt: row.verifiedAt,
    isPrimary: row.isPrimary,
    createdAt: row.createdAt,
  };
}

/**
 * Attach a settlement wallet to a merchant.
 *
 * Requirements (ADR-027, ADR-030):
 *  1. Caller owns the merchant.
 *  2. Wallet is already verified via the identity flow (user_wallets.verified_at).
 *  3. USDC ATA derivable and existence-checked via the injected RPC adapter.
 *
 * Status transitions: NOT automated. The caller may follow up with
 * updateMerchant({ status: 'active' }) once happy with onboarding.
 */
export async function attachSettlementWallet(args: {
  userId: string;
  merchantId: string;
  address: string;
  network: string;
  setAsPrimary?: boolean;
  rpc: SolanaRpc;
}): Promise<AttachResult> {
  assertValidAddress(args.address, 'settlement wallet');
  // AUD-010: enforce the server's configured cluster. Attaching a wallet
  // on a different network would cause USDC derivation to use the wrong
  // mint and mislead the merchant about which chain their money arrives on.
  if (args.network !== config.SOLANA_CLUSTER) {
    throw new ValidationError(
      `network mismatch: server is configured for ${config.SOLANA_CLUSTER}`,
      'NETWORK_MISMATCH',
    );
  }
  await getMerchant({ userId: args.userId, merchantId: args.merchantId });

  const [verifiedWallet] = await db
    .select()
    .from(userWallets)
    .where(
      and(
        eq(userWallets.userId, args.userId),
        eq(userWallets.network, args.network),
        eq(userWallets.address, args.address),
      ),
    )
    .limit(1);
  if (!verifiedWallet) {
    throw new ValidationError(
      'wallet must be verified via the identity flow before attaching as settlement',
    );
  }
  if (!verifiedWallet.verifiedAt) {
    throw new ValidationError('wallet is registered but not yet verified');
  }

  const [duplicate] = await db
    .select({ id: merchantWallets.id })
    .from(merchantWallets)
    .where(
      and(
        eq(merchantWallets.network, args.network),
        eq(merchantWallets.address, args.address),
      ),
    )
    .limit(1);
  if (duplicate) throw new ConflictError('wallet already attached to a merchant');

  const usdcMint = usdcMintForNetwork(args.network);
  const usdcAta = await deriveAta({ mint: usdcMint, owner: args.address });
  const existsResult = await args.rpc.getAccountExists(usdcAta);
  const usdcAtaStatus: AtaStatus =
    existsResult === null ? 'unknown' : existsResult ? 'exists' : 'missing';

  const existing = await db
    .select({ id: merchantWallets.id })
    .from(merchantWallets)
    .where(eq(merchantWallets.merchantId, args.merchantId));

  const isFirst = existing.length === 0;
  const shouldBePrimary = args.setAsPrimary ?? isFirst;

  const row = await db.transaction(async (tx) => {
    if (shouldBePrimary && existing.length > 0) {
      await tx
        .update(merchantWallets)
        .set({ isPrimary: false })
        .where(eq(merchantWallets.merchantId, args.merchantId));
    }
    const [inserted] = await tx
      .insert(merchantWallets)
      .values({
        merchantId: args.merchantId,
        network: args.network,
        address: args.address,
        verifiedAt: new Date(),
        isPrimary: shouldBePrimary,
      })
      .returning();
    if (!inserted) throw new Error('failed to insert merchant wallet');
    return inserted;
  });

  const warning =
    usdcAtaStatus === 'missing'
      ? 'USDC ATA does not exist. Merchant must create it before accepting payments (Phase 5).'
      : undefined;

  return { wallet: toRecord(row), usdcAta, usdcAtaStatus, ...(warning ? { warning } : {}) };
}

export async function listSettlementWallets(args: {
  userId: string;
  merchantId: string;
}): Promise<SettlementWalletRecord[]> {
  await getMerchant({ userId: args.userId, merchantId: args.merchantId });
  const rows = await db
    .select()
    .from(merchantWallets)
    .where(eq(merchantWallets.merchantId, args.merchantId));
  return rows.map(toRecord);
}

export async function getPrimarySettlementWallet(args: {
  merchantId: string;
}): Promise<SettlementWalletRecord> {
  const [row] = await db
    .select()
    .from(merchantWallets)
    .where(
      and(
        eq(merchantWallets.merchantId, args.merchantId),
        eq(merchantWallets.isPrimary, true),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('no primary settlement wallet configured');
  return toRecord(row);
}