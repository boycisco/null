import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),
  DATABASE_URL: z
    .string()
    .refine(
      (v) => v.startsWith('postgres://') || v.startsWith('postgresql://'),
      { message: 'DATABASE_URL must start with postgres:// or postgresql://' },
    ),
  CHECKOUT_BASE_URL: z.string().url().default('http://localhost:4000'),
  /**
   * Solana cluster used for chain interaction. Determines default RPC URL,
   * default USDC mint, and network validation. Server-side, never client-
   * controlled (ADR-004).
   */
  SOLANA_CLUSTER: z.enum(['mainnet-beta', 'devnet']).default('mainnet-beta'),
  COINGECKO_API_KEY: z.string().optional(),

  /**
   * AUD-014: bound the CoinGecko response cache so short bursts of the same
   * asset/currency pair coalesce. Freshness classification is still
   * re-evaluated on every read from `classifyFreshness` (300s threshold);
   * the cache TTL only controls redundant network traffic, not correctness.
   * Set TTL=0 to disable caching (tests use this).
   */
  COINGECKO_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(30),
  COINGECKO_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(1000).default(100),
  /**
   * AUD-014: bounded retries for transient CoinGecko failures (429, 5xx,
   * network errors, timeouts). Non-retryable 4xx (other than 429) fail
   * immediately. Total time across attempts + backoffs is capped by
   * COINGECKO_REQUEST_DEADLINE_MS.
   */
  COINGECKO_RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  COINGECKO_REQUEST_DEADLINE_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),

  /**
   * AUD-019: comma-separated list of allowed origins. Split at app-build
   * time so we can pass multiple to @fastify/cors. Credentials are
   * disabled (Bearer auth) so we don't need cookie-style origin pinning.
   */
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:3000')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  /**
   * AUD-019: whether to trust X-Forwarded-* headers from a reverse proxy.
   * Required for accurate client IPs in logs and rate limiting when
   * deployed behind nginx/cloudflare/ALB. Defaults to false (safe when
   * directly exposed).
   */
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * AUD-013: master switch for the HTTP rate limiter. Defaults ON in
   * production/dev, OFF under Vitest so the test suite isn't throttled by
   * shared-app-instance request counts. The dedicated rate-limit test
   * (`tests/aud-013-rate-limit.test.ts`) builds its own app with
   * `enableRateLimit: true` explicitly.
   */
  RATE_LIMIT_ENABLED: z
    .enum(['true', 'false'])
    .default(process.env.VITEST === 'true' ? 'false' : 'true')
    .transform((v) => v === 'true'),
  /**
   * RPC endpoint. Empty = use public default for the cluster:
   *   mainnet-beta -> https://api.mainnet-beta.solana.com
   *   devnet       -> https://api.devnet.solana.com
   * Public endpoints are rate-limited and NOT suitable for production.
   */
  SOLANA_RPC_URL: z.string().url().optional(),
  /**
   * Master gate for on-chain broadcast. When false:
   *   - `sendRawTransaction` on the real RPC adapter throws.
   *   - `POST /pay/:token/attempt/:attemptId/submit` returns 503.
   *   - Tests that exercise submission inject `FixtureSolanaRpc` and set
   *     `buildApp({ enableLiveSubmission: true })` explicitly.
   *
   * NEVER set this to true in CI, tests, or unvetted environments.
   * Setting it to true means the backend can broadcast customer-signed
   * transactions to the real chain.
   */
  ENABLE_LIVE_SUBMISSION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * AUD-008: worker singleton enforcement via Postgres advisory lock.
   * The V1 deployment topology is single-replica (see
   * docs/operations/DEPLOYMENT.md). This lock prevents a second worker
   * process from starting against the same database — the failure mode
   * that would cause double-reconciliation (safe via CAS, but wasteful)
   * and break in-process cooldowns (AUD-021).
   *
   * Set to 'false' only for deliberate manual/one-off worker runs that
   * are known not to overlap with the production worker.
   */
  WORKER_ADVISORY_LOCK_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

function loadConfig(): z.infer<typeof schema> {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid configuration:');
    for (const issue of result.error.issues) {
      console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
  }
  // AUD-007: fail fast in production if SOLANA_RPC_URL is missing.
  // Public endpoints are rate-limited and not suitable for production traffic.
  if (result.data.NODE_ENV === 'production' && !result.data.SOLANA_RPC_URL) {
    console.error(
      'FATAL: SOLANA_RPC_URL is required in production (public endpoints are rate-limited and unsafe)',
    );
    process.exit(1);
  }
  return result.data;
}

export const config = loadConfig();
export type Config = typeof config;

export function defaultSolanaRpcUrl(cluster: 'mainnet-beta' | 'devnet'): string {
  return cluster === 'devnet'
    ? 'https://api.devnet.solana.com'
    : 'https://api.mainnet-beta.solana.com';
}