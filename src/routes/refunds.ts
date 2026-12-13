import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  invoices,
  merchants,
  paymentTokens,
  refunds,
  settlements,
} from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { logger } from '../logger.js';
import { requireAuth } from '../http/auth.js';
import { parseOrThrow } from '../http/validate.js';
import {
  authorizeRefund,
  buildAuthorizationMessageForRefund,
} from '../refunds/authorization.js';
import {
  cancelRefund,
  computeRefundableBalance,
  createRefundRequest,
  getRefund,
  listRefundsForSettlement,
} from '../refunds/service.js';
import { reconcileRefund, submitRefundTransaction } from '../refunds/transaction.js';
import { shouldReconcile } from '../payments/reconcile-cooldown.js';
import { buildRefundTransactionPlan } from '../refunds/tx-builder.js';
import type { RefundRecord, RefundStatus } from '../refunds/types.js';

const uuidParams = z.object({ id: z.string().uuid() });
const uuidSettlementParams = z.object({ id: z.string().uuid() });

const createRefundBody = z.object({
  destinationWallet: z.string().min(32).max(44),
  amountRaw: z
    .union([
      z.string().regex(/^\d+$/, 'amountRaw must be a positive integer'),
      z.number().int().positive().safe(),
    ])
    .transform((v) => BigInt(v)),
});

const authorizeBody = z.object({
  signatureBase58: z.string().min(1).max(200),
});

const submitBody = z.object({
  signedTransactionBase64: z.string().min(1).max(2048),
});

interface RefundJson {
  id: string;
  settlementId: string;
  destinationWallet: string;
  amountRaw: string;
  status: RefundStatus;
  authorizedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function toJson(r: RefundRecord): RefundJson {
  return {
    id: r.id,
    settlementId: r.settlementId,
    destinationWallet: r.destinationWallet,
    amountRaw: r.amountRaw,
    status: r.status,
    authorizedAt: r.authorizedAt?.toISOString() ?? null,
    completedAt: r.completedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Verify the caller owns the settlement via its invoice's merchant.
 * Used to gate balance checks and prepare/submit endpoints where
 * refund-level ownership isn't already enforced by the service call.
 */
async function requireSettlementOwnership(
  settlementId: string,
  userId: string,
): Promise<void> {
  const [row] = await db
    .select({ id: settlements.id })
    .from(settlements)
    .innerJoin(invoices, eq(settlements.invoiceId, invoices.id))
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(
      and(
        eq(settlements.id, settlementId),
        eq(merchants.userId, userId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('settlement not found');
}

export async function registerRefundRoutes(app: FastifyInstance): Promise<void> {
  // GET /settlements/:id/refundable — balance check
  app.get(
    '/settlements/:id/refundable',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidSettlementParams, request.params);
      await requireSettlementOwnership(id, request.userId!);
      const balance = await computeRefundableBalance(id);
      reply.status(200).send({
        settlementAmount: balance.settlementAmount.toString(),
        reserved: balance.reserved.toString(),
        available: balance.available.toString(),
      });
    },
  );

  // POST /settlements/:id/refunds — create refund request
  app.post(
    '/settlements/:id/refunds',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidSettlementParams, request.params);
      const body = parseOrThrow(createRefundBody, request.body);
      const refund = await createRefundRequest({
        userId: request.userId!,
        settlementId: id,
        destinationWallet: body.destinationWallet,
        amountRaw: body.amountRaw,
      });
      reply.status(201).send(toJson(refund));
    },
  );

  // GET /settlements/:id/refunds — list
  app.get(
    '/settlements/:id/refunds',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidSettlementParams, request.params);
      const refunds = await listRefundsForSettlement({
        userId: request.userId!,
        settlementId: id,
      });
      reply.status(200).send({ refunds: refunds.map(toJson) });
    },
  );

  // GET /refunds/:id — fetch one
  app.get(
    '/refunds/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const refund = await getRefund({
        userId: request.userId!,
        refundId: id,
      });
      reply.status(200).send(toJson(refund));
    },
  );

  // GET /refunds/:id/message — get the authorization message to sign
  app.get(
    '/refunds/:id/message',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const result = await buildAuthorizationMessageForRefund({
        userId: request.userId!,
        refundId: id,
      });
      reply.status(200).send({
        message: result.message,
        merchantWallet: result.merchantWallet,
        refund: toJson(result.refund),
      });
    },
  );

  // POST /refunds/:id/cancel — AUD-025
  // Cancels a pending/authorized refund and releases the reserved balance
  // atomically. Submitted/completed refunds are rejected — those represent
  // on-chain movements that must reconcile, not cancel.
  app.post(
    '/refunds/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const cancelled = await cancelRefund({
        userId: request.userId!,
        refundId: id,
      });
      reply.status(200).send(toJson(cancelled));
    },
  );

  // POST /refunds/:id/authorize — submit the off-chain signature
  app.post(
    '/refunds/:id/authorize',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const body = parseOrThrow(authorizeBody, request.body);
      const result = await authorizeRefund({
        userId: request.userId!,
        refundId: id,
        signatureBase58: body.signatureBase58,
      });
      reply.status(200).send({
        ...toJson(result.refund),
        alreadyAuthorized: result.alreadyAuthorized,
      });
    },
  );

  // POST /refunds/:id/prepare — build unsigned transaction
  app.post(
    '/refunds/:id/prepare',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const refund = await getRefund({
        userId: request.userId!,
        refundId: id,
      });

      if (refund.status !== 'authorized') {
        throw new ConflictError(
          `refund is in status ${refund.status}, expected authorized`,
          'REFUND_NOT_AUTHORIZED',
        );
      }

      // Load settlement for mint/network/merchant wallet
      const [settlement] = await db
        .select()
        .from(settlements)
        .where(eq(settlements.id, refund.settlementId))
        .limit(1);
      if (!settlement) throw new NotFoundError('settlement not found');

      // Load token decimals
      const [tokenRow] = await db
        .select({ decimals: paymentTokens.decimals })
        .from(paymentTokens)
        .where(
          and(
            eq(paymentTokens.network, settlement.network),
            eq(paymentTokens.mintAddress, settlement.settlementMint),
          ),
        )
        .limit(1);
      if (!tokenRow) throw new NotFoundError('payment token not registered');

      const plan = await buildRefundTransactionPlan({
        merchantWallet: settlement.merchantWallet,
        refundDestination: refund.destinationWallet,
        usdcMint: settlement.settlementMint,
        amountRaw: BigInt(refund.amountRaw),
        decimals: tokenRow.decimals,
        network: settlement.network as 'mainnet-beta' | 'devnet',
        rpc: app.rpc,
      });

      // AUD-001: persist the message hash so /refunds/:id/submit can
      // reject arbitrary merchant-signed transactions.
      await db
        .update(refunds)
        .set({
          preparedMessageHash: plan.messageHash,
          preparedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(refunds.id, id));

      reply.status(200).send({
        messageBase64: plan.messageBase64,
        summary: plan.summary,
      });
    },
  );

  // POST /refunds/:id/submit — broadcast signed transaction
  app.post(
    '/refunds/:id/submit',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      const body = parseOrThrow(submitBody, request.body);
      const result = await submitRefundTransaction({
        userId: request.userId!,
        refundId: id,
        signedTransactionBase64: body.signedTransactionBase64,
        rpc: app.rpc,
        enableLiveSubmission: app.enableLiveSubmission,
      });
      reply.status(202).send(result);
    },
  );

  // GET /refunds/:id/status — poll (auto-reconciles)
  app.get(
    '/refunds/:id/status',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(uuidParams, request.params);
      let refund = await getRefund({
        userId: request.userId!,
        refundId: id,
      });

      // Opportunistic reconcile
      if (
        refund.status === 'submitted' ||
        refund.status === 'pending_reconciliation'
      ) {
        // AUD-021: cooldown gate prevents rapid polling from RPC-amplifying.
        if (shouldReconcile(`refund:${id}`)) {
          try {
            await reconcileRefund({ refundId: id, rpc: app.rpc });
            refund = await getRefund({
              userId: request.userId!,
              refundId: id,
            });
          } catch (err) {
            // AUD-020: log opportunistic reconcile failures so they're
            // visible in logs without breaking the HTTP contract. The
            // background worker will retry; the user sees the current
            // state and polling continues.
            logger.warn(
              {
                refundId: id,
                err: err instanceof Error ? err.message : String(err),
              },
              'GET /refunds/:id/status: opportunistic reconcile failed; returning current state',
            );
          }
        }
      }

      reply.status(200).send({ refund: toJson(refund) });
    },
  );
}