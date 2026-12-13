import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { settlements } from '../db/schema.js';

/**
 * Outstanding USDC balance for an invoice, in raw units.
 *
 *   outstanding = invoice.settlement_target_raw
 *               - sum(settlements.amount_raw where status = 'verified')
 *
 * Partial payments reduce the outstanding balance. Settlements in any other
 * status (pending, disputed) do not — only independently verified USDC
 * transfers count (ADR-019).
 *
 * Returns a bigint so callers do exact arithmetic. Never negative: any
 * surplus is allocated to `settlements.surplus_raw` by the settlement code
 * in Phase 10, so we never subtract below zero here.
 */
export async function getOutstandingBalance(args: {
  invoiceId: string;
  settlementTargetRaw: string;
}): Promise<bigint> {
  const rows = await db
    .select({ amountRaw: settlements.amountRaw })
    .from(settlements)
    .where(
      and(
        eq(settlements.invoiceId, args.invoiceId),
        eq(settlements.status, 'verified'),
      ),
    );

  const target = BigInt(args.settlementTargetRaw);
  let paid = 0n;
  for (const r of rows) {
    paid += BigInt(r.amountRaw);
  }
  const outstanding = target > paid ? target - paid : 0n;
  return outstanding;
}