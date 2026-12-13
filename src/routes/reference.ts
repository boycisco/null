import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../http/validate.js';
import {
  listEnabledCurrencies,
  listEnabledTokens,
} from '../reference/service.js';

const tokensQuery = z.object({
  network: z.enum(['mainnet-beta', 'devnet']).optional(),
});

/**
 * AUD-015: reference data endpoints.
 *
 * Public (no auth) — the data is already exposed publicly via the checkout
 * payload at /pay/:token, and merchant dashboards need to render allowed
 * currencies/tokens at onboarding time. No PII, no abuse surface (all rows
 * are cached reference data). Rate limiting is applied at the global layer
 * via AUD-013.
 */
export async function registerReferenceRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/currencies', async (_request, reply) => {
    const currencies = await listEnabledCurrencies();
    reply.status(200).send({ currencies });
  });

  app.get('/tokens', async (request, reply) => {
    const query = parseOrThrow(tokensQuery, request.query);
    const tokens = await listEnabledTokens({
      ...(query.network !== undefined ? { network: query.network } : {}),
    });
    reply.status(200).send({ tokens });
  });
}