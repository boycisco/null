import type { preHandlerHookHandler } from 'fastify';
import { UnauthorizedError } from '../errors.js';
import { verifySessionToken } from '../identity/service.js';

/**
 * Fastify preHandler that requires a valid bearer session token.
 * On success, populates request.userId / request.sessionId.
 * On failure, throws UnauthorizedError (mapped to 401 by the error handler).
 */
export const requireAuth: preHandlerHookHandler = async (request) => {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new UnauthorizedError('missing bearer token', 'MISSING_AUTH');
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new UnauthorizedError('empty bearer token', 'MISSING_AUTH');
  }
  const verified = await verifySessionToken(token);
  request.userId = verified.userId;
  request.sessionId = verified.sessionId;
};