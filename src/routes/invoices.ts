import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sha256Hex } from '../crypto/hash.js';
import { ConflictError, ValidationError } from '../errors.js';
import { requireAuth } from '../http/auth.js';
import { parseOrThrow } from '../http/validate.js';
import { canonicalJson } from '../idempotency/canonical.js';
import { claim, releaseClaim } from '../idempotency/service.js';
import {
  cancelInvoice,
  createInvoice,
  getInvoice,
  invoiceToJson,
  listInvoices,
} from '../invoices/service.js';

const createBody = z.object({
  merchantId: z.string().uuid(),
  amountMinor: z
    .union([
      z.string().regex(/^\d+$/, 'amountMinor must be a positive integer'),
      z.number().int().positive().safe(),
    ])
    .transform((v) => BigInt(v)),
  currencyCode: z.string().length(3).optional(),
  description: z.string().min(1).max(1000).optional(),
  expirySeconds: z.number().int().positive().optional(),
});

const listQuery = z.object({
  merchantId: z.string().uuid().optional(),
  // AUD-023: status filter so the merchant dashboard can query e.g. only
  // open invoices without client-side filtering. Matches INVOICE_STATUS
  // values exactly.
  status: z
    .enum(['draft', 'open', 'partially_paid', 'paid', 'expired', 'cancelled'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const idParams = z.object({ id: z.string().uuid() });

export async function registerInvoiceRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/invoices',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const body = parseOrThrow(createBody, request.body);
      const userId = request.userId!;
      const idempotencyKeyHeader = request.headers['idempotency-key'];
      const idempotencyKey =
        typeof idempotencyKeyHeader === 'string' && idempotencyKeyHeader.length > 0
          ? idempotencyKeyHeader
          : undefined;

      const baseArgs = {
        userId,
        merchantId: body.merchantId,
        amountMinor: body.amountMinor,
        ...(body.currencyCode !== undefined
          ? { currencyCode: body.currencyCode.toUpperCase() }
          : {}),
        ...(body.description !== undefined
          ? { description: body.description }
          : {}),
        ...(body.expirySeconds !== undefined
          ? { expirySeconds: body.expirySeconds }
          : {}),
        provider: app.provider,
        checkoutBaseUrl: app.checkoutBaseUrl,
      };

      if (!idempotencyKey) {
        const created = await createInvoice(baseArgs);
        reply.header('Idempotency-Status', 'fresh');
        reply.status(201).send(created.responseBody);
        return;
      }

      if (idempotencyKey.length > 255) {
        throw new ValidationError(
          'Idempotency-Key must be at most 255 characters',
        );
      }

      const keyHash = sha256Hex(idempotencyKey);
      const requestHash = createHash('sha256')
        .update(canonicalJson(request.body), 'utf8')
        .digest('hex');

      const outcome = await claim({
        scope: `invoice.create:${userId}`,
        keyHash,
        requestHash,
      });

      if (outcome.kind === 'mismatch') {
        throw new ConflictError(
          'Idempotency-Key was already used with a different request body',
          'IDEMPOTENCY_MISMATCH',
        );
      }
      if (outcome.kind === 'in_flight') {
        reply.header('Retry-After', '1');
        throw new ConflictError(
          'A request with this Idempotency-Key is still in flight',
          'IDEMPOTENCY_IN_FLIGHT',
        );
      }
      if (outcome.kind === 'replay') {
        reply.header('Idempotency-Status', 'replayed');
        reply.status(outcome.statusCode).send(outcome.body);
        return;
      }

      try {
        const created = await createInvoice({
          ...baseArgs,
          idempotencyRowId: outcome.rowId,
        });
        reply.header('Idempotency-Status', 'fresh');
        reply.status(201).send(created.responseBody);
      } catch (err) {
        await releaseClaim(outcome.rowId);
        throw err;
      }
    },
  );

  app.get(
    '/invoices',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const query = parseOrThrow(listQuery, request.query);
      const invoices = await listInvoices({
        userId: request.userId!,
        ...(query.merchantId !== undefined ? { merchantId: query.merchantId } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
      });
      reply.status(200).send({ invoices: invoices.map(invoiceToJson) });
    },
  );

  app.get(
    '/invoices/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const invoice = await getInvoice({
        userId: request.userId!,
        invoiceId: id,
      });
      reply.status(200).send(invoiceToJson(invoice));
    },
  );

  app.post(
    '/invoices/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const cancelled = await cancelInvoice({
        userId: request.userId!,
        invoiceId: id,
      });
      reply.status(200).send(invoiceToJson(cancelled));
    },
  );
}