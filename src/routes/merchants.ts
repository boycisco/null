import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../http/auth.js';
import { parseOrThrow } from '../http/validate.js';
import {
  createMerchant,
  getMerchant,
  listMerchants,
  updateMerchant,
} from '../merchants/service.js';
import {
  attachSettlementWallet,
  listSettlementWallets,
} from '../merchants/settlement.js';

const networkSchema = z.enum(['mainnet-beta', 'devnet']);

const createBody = z.object({
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(120).optional(),
  defaultCurrency: z.string().length(3).optional(),
});

const updateBody = z.object({
  name: z.string().min(1).max(255).optional(),
  defaultCurrency: z.string().length(3).nullable().optional(),
  // AUD-010: merchants can only transition to 'active' (pending → active
  // on onboarding). Suspension, cancellation, and other statuses are
  // admin-only and not exposed on this API.
  status: z.enum(['active']).optional(),
});

const attachWalletBody = z.object({
  address: z.string().min(32).max(44),
  network: networkSchema,
  setAsPrimary: z.boolean().optional(),
});

const idParams = z.object({
  id: z.string().uuid(),
});

export async function registerMerchantRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/merchants',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const body = parseOrThrow(createBody, request.body);
      const merchant = await createMerchant({
        userId: request.userId!,
        name: body.name,
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
        ...(body.defaultCurrency !== undefined
          ? { defaultCurrency: body.defaultCurrency }
          : {}),
      });
      reply.status(201).send(merchant);
    },
  );

  app.get(
    '/merchants',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const merchants = await listMerchants(request.userId!);
      reply.status(200).send({ merchants });
    },
  );

  app.get(
    '/merchants/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const merchant = await getMerchant({ userId: request.userId!, merchantId: id });
      reply.status(200).send(merchant);
    },
  );

  app.patch(
    '/merchants/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const body = parseOrThrow(updateBody, request.body);
      const merchant = await updateMerchant({
        userId: request.userId!,
        merchantId: id,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.defaultCurrency !== undefined
          ? { defaultCurrency: body.defaultCurrency }
          : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      });
      reply.status(200).send(merchant);
    },
  );

  app.post(
    '/merchants/:id/settlement-wallets',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const body = parseOrThrow(attachWalletBody, request.body);
      const result = await attachSettlementWallet({
        userId: request.userId!,
        merchantId: id,
        address: body.address,
        network: body.network,
        ...(body.setAsPrimary !== undefined ? { setAsPrimary: body.setAsPrimary } : {}),
        rpc: app.rpc,
      });
      reply.status(201).send(result);
    },
  );

  app.get(
    '/merchants/:id/settlement-wallets',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = parseOrThrow(idParams, request.params);
      const wallets = await listSettlementWallets({
        userId: request.userId!,
        merchantId: id,
      });
      reply.status(200).send({ wallets });
    },
  );
}