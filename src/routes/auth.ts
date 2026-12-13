import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../http/auth.js';
import { parseOrThrow } from '../http/validate.js';
import { createChallenge } from '../identity/challenge.js';
import { revokeSession, verifyChallengeAndIssueSession } from '../identity/service.js';
import { config } from '../config.js';
import { ValidationError } from '../errors.js';

const networkSchema = z.enum(['mainnet-beta', 'devnet']);

const challengeBody = z.object({
  address: z.string().min(32).max(44),
  network: networkSchema,
});

const verifyBody = z.object({
  address: z.string().min(32).max(44),
  network: networkSchema,
  nonce: z.string().min(1).max(200),
  // AUD-028: base58 signatures are exactly 88 characters for Ed25519.
  // Bound the length AND enforce base58 alphabet to reject arbitrarily
  // large decode work + reject malformed input early.
  signatureBase58: z
    .string()
    .min(64)
    .max(128)
    .regex(/^[1-9A-HJ-NP-Za-km-z]+$/, 'must be base58'),
});

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/auth/challenge',
    {
      // AUD-013: auth is abuse-sensitive. A challenge creates a DB row
      // and eventually issues a session; capping at 10/min per IP blocks
      // both brute-force attacks and casual scraping.
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
    const body = parseOrThrow(challengeBody, request.body);
    // AUD-010: enforce configured cluster. A client-supplied network that
    // disagrees with SOLANA_CLUSTER is a configuration error on the client
    // side and must be rejected (otherwise devnet wallets could pair with
    // a mainnet-beta server or vice versa).
    if (body.network !== config.SOLANA_CLUSTER) {
      throw new ValidationError(
        `network mismatch: server is configured for ${config.SOLANA_CLUSTER}`,
        'NETWORK_MISMATCH',
      );
    }
    const challenge = await createChallenge({
      address: body.address,
      network: body.network,
    });
    reply.status(200).send({
      nonce: challenge.nonce,
      message: challenge.message,
      expiresAt: challenge.expiresAt.toISOString(),
    });
    },
  );

  app.post(
    '/auth/verify',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
    const body = parseOrThrow(verifyBody, request.body);
    if (body.network !== config.SOLANA_CLUSTER) {
      throw new ValidationError(
        `network mismatch: server is configured for ${config.SOLANA_CLUSTER}`,
        'NETWORK_MISMATCH',
      );
    }
    const session = await verifyChallengeAndIssueSession({
      address: body.address,
      network: body.network,
      nonce: body.nonce,
      signatureBase58: body.signatureBase58,
    });
    reply.status(200).send({
      userId: session.userId,
      sessionToken: session.sessionToken,
      sessionExpiresAt: session.sessionExpiresAt.toISOString(),
    });
    },
  );

  app.post(
    '/auth/logout',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      // request.sessionId is guaranteed by requireAuth.
      await revokeSession(request.sessionId!);
      reply.status(204).send();
    },
  );
}