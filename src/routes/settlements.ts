import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../http/auth.js';
import { parseOrThrow } from '../http/validate.js';
import { listSettlementsForUser } from '../payments/settlement.js';

const listQuery = z.object({
  merchantId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function settlementRowToJson(
  row: Awaited<ReturnType<typeof listSettlementsForUser>>[number],
): Record<string, unknown> {
  return {
    id: row.id,
    invoiceId: row.invoiceId,
    paymentAttemptId: row.paymentAttemptId,
    transactionId: row.transactionId,
    merchantWallet: row.merchantWallet,
    network: row.network,
    settlementMint: row.settlementMint,
    amountRaw: row.amountRaw.toString(),
    outstandingBeforeRaw: row.outstandingBeforeRaw.toString(),
    surplusRaw: row.surplusRaw.toString(),
    status: row.status,
    verifiedAt: row.verifiedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * AUD-015: authenticated merchant settlement history.
 * Required by handoff/real-frontend/acceptance-criteria.json:
 *   "Can view settlement history."
 */
export async function registerSettlementRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get(
    '/settlements',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const query = parseOrThrow(listQuery, request.query);
      const settlements = await listSettlementsForUser({
        userId: request.userId!,
        ...(query.merchantId !== undefined
          ? { merchantId: query.merchantId }
          : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
      });
      reply
        .status(200)
        .send({ settlements: settlements.map(settlementRowToJson) });
    },
  );
}