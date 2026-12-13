import { ProviderError, type PriceProvider, type RateResult } from './types.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

const FREE_BASE = 'https://api.coingecko.com/api/v3';
const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const DEFAULT_TIMEOUT_MS = 5_000;
const RATE_DECIMALS = 12;
const BACKOFF_BASE_MS = 300;
const BACKOFF_MAX_MS = 5_000;
const BACKOFF_JITTER_MS = 100;

function numberToString(n: number): string {
  if (!Number.isFinite(n)) throw new Error('non-finite number');
  const s = n.toFixed(RATE_DECIMALS);
  const trimmed = s.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

/**
 * AUD-024: extract the exact decimal literal for a nested key from raw
 * JSON text, avoiding the precision loss of parsing to IEEE-754 `number`
 * and re-serializing.
 *
 * AUD-014: this precision behavior is preserved unchanged. Scientific
 * notation falls back to `numberToString` because toFixed(12) is lossless
 * enough for rates small enough to need exponent form.
 */
function extractRawRateFromJson(
  text: string,
  assetId: string,
  currency: string,
): string | null {
  const asset = escapeRegex(assetId);
  const curr = escapeRegex(currency);
  const pattern = new RegExp(
    `"${asset}"\\s*:\\s*\\{[^}]*?"${curr}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)`,
  );
  const match = text.match(pattern);
  if (!match) return null;
  const raw = match[1]!;
  if (/[eE]/.test(raw)) return null;
  return raw;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  // Retry-After: <seconds> (integer)
  const asNum = Number(header);
  if (Number.isFinite(asNum) && asNum >= 0) return Math.min(asNum * 1000, BACKOFF_MAX_MS);
  // Retry-After: <HTTP-date>
  const asDate = Date.parse(header);
  if (Number.isFinite(asDate)) return Math.min(Math.max(0, asDate - Date.now()), BACKOFF_MAX_MS);
  return undefined;
}

export interface CoinGeckoOptions {
  apiKey?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** Cache TTL in ms. 0 disables cache entirely (tests use this). */
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  retryMaxAttempts?: number;
  requestDeadlineMs?: number;
}

interface CoinGeckoResponse {
  [coingeckoId: string]: {
    [currency: string]: number | undefined;
    last_updated_at?: number;
  };
}

interface CacheEntry {
  result: RateResult;
  expiresAt: number;
}

class RetryableError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'RetryableError';
  }
}

class NonRetryableError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'NonRetryableError';
  }
}

/**
 * CoinGecko Analyst price provider.
 *
 * AUD-014: adds a bounded LRU cache (default 30s TTL, 100 entries) and a
 * bounded exponential-backoff retry loop (default 3 attempts, 20s total
 * deadline). Cache only stores successful non-null `RateResult` objects;
 * `providerTimestamp` is preserved so `classifyFreshness` continues to
 * enforce the 300s staleness threshold downstream. Caching cannot make
 * stale data appear fresh.
 *
 * Concurrency: same-key concurrent requests coalesce into a single fetch
 * (singleflight). Failed requests are not cached and will be re-attempted
 * by the next caller after backoff.
 *
 * AUD-014 product boundary: this provider is the pricing authority for
 * **invoice creation** only. Checkout quotes (Direct USDC + swap) do not
 * call this provider — Direct USDC uses the invoice's outstanding USDC
 * amount, and swaps use Jupiter's ExactOut quote.
 */
export class CoinGeckoPriceProvider implements PriceProvider {
  readonly name = 'coingecko';
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly retryMaxAttempts: number;
  private readonly requestDeadlineMs: number;

  // Bounded LRU: Map preserves insertion order; on hit we delete+set to
  // move the entry to the most-recent end. When size exceeds limit, evict
  // the first (oldest) key.
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RateResult | null>>();

  constructor(opts: CoinGeckoOptions = {}) {
    const apiKey = opts.apiKey ?? config.COINGECKO_API_KEY;
    this.url = apiKey ? PRO_BASE : FREE_BASE;

    this.headers = apiKey
      ? { 'x-cg-pro-api-key': apiKey, accept: 'application/json' }
      : { accept: 'application/json' };

    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? config.COINGECKO_CACHE_TTL_SECONDS * 1000;
    this.cacheMaxEntries = opts.cacheMaxEntries ?? config.COINGECKO_CACHE_MAX_ENTRIES;
    this.retryMaxAttempts = opts.retryMaxAttempts ?? config.COINGECKO_RETRY_MAX_ATTEMPTS;
    this.requestDeadlineMs = opts.requestDeadlineMs ?? config.COINGECKO_REQUEST_DEADLINE_MS;
  }

  async getRate(args: {
    baseAssetId: string;
    quoteCurrency: string;
  }): Promise<RateResult | null> {
    const key = `${args.baseAssetId}:${args.quoteCurrency.toLowerCase()}`;

    // 1. Coalesce in-flight requests for the same key.
    const existing = this.inflight.get(key);
    if (existing) return existing;

    // 2. Serve from cache if still within TTL.
    const cached = this.cache.get(key);
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        // LRU bump
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached.result;
      }
      // Expired — evict immediately so a concurrent caller doesn't see it.
      this.cache.delete(key);
    }

    // 3. Fresh fetch, registered for singleflight coalescing.
    const promise = this.fetchWithRetry(key, args).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchWithRetry(
    key: string,
    args: { baseAssetId: string; quoteCurrency: string },
  ): Promise<RateResult | null> {
    const deadline = Date.now() + this.requestDeadlineMs;
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= this.retryMaxAttempts; attempt++) {
      try {
        const result = await this.fetchOnce(args);
        if (result && this.cacheTtlMs > 0) this.cacheSet(key, result);
        return result;
      } catch (err) {
        if (err instanceof NonRetryableError) {
          throw this.toProviderError(err);
        }
        lastErr = err;

        if (attempt >= this.retryMaxAttempts) break;

        const retryAfterMs =
          err instanceof RetryableError ? err.retryAfterMs : undefined;
        const backoffMs = this.computeBackoff(attempt, retryAfterMs);

        if (Date.now() + backoffMs > deadline) {
          throw this.toProviderError(
            new Error(
              `coingecko retry deadline exceeded after ${attempt} attempt(s); last error: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }

        logger.warn(
          {
            attempt,
            status: err instanceof RetryableError ? err.status : undefined,
            backoffMs,
            lastError: err instanceof Error ? err.message : String(err),
          },
          'coingecko retry',
        );
        await this.sleep(backoffMs);
      }
    }

    throw this.toProviderError(lastErr ?? new Error('coingecko unknown failure'));
  }

  private computeBackoff(attempt: number, retryAfterMs?: number): number {
    const base = Math.min(
      BACKOFF_BASE_MS * Math.pow(2, attempt - 1),
      BACKOFF_MAX_MS,
    );
    const jitter = Math.floor(Math.random() * BACKOFF_JITTER_MS);
    const computed = base + jitter;
    if (retryAfterMs !== undefined) {
      return Math.max(retryAfterMs, computed);
    }
    return computed;
  }

  private async fetchOnce(args: {
    baseAssetId: string;
    quoteCurrency: string;
  }): Promise<RateResult | null> {
    const { baseAssetId, quoteCurrency } = args;
    const currency = quoteCurrency.toLowerCase();
    const url =
      `${this.url}/simple/price` +
      `?ids=${encodeURIComponent(baseAssetId)}` +
      `&vs_currencies=${encodeURIComponent(currency)}` +
      `&include_last_updated_at=true`;

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'GET',
        headers: this.headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new RetryableError(
          `coingecko timeout after ${this.timeoutMs}ms`,
        );
      }
      throw new RetryableError(
        `coingecko network error: ${(err as Error).message}`,
      );
    }

    if (!res.ok) {
      const text = await safeText(res);
      if (res.status === 429 || res.status >= 500) {
        const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        throw new RetryableError(
          `coingecko HTTP ${res.status}: ${text}`,
          res.status,
          retryAfterMs,
        );
      }
      throw new NonRetryableError(
        `coingecko HTTP ${res.status}: ${text}`,
        res.status,
      );
    }

    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new RetryableError('coingecko failed to read body');
    }

    let body: CoinGeckoResponse;
    try {
      body = JSON.parse(text) as CoinGeckoResponse;
    } catch {
      // Malformed JSON is a provider bug — retrying is pointless.
      throw new NonRetryableError('coingecko returned invalid JSON');
    }

    const entry = body[baseAssetId];
    if (!entry) return null;
    const raw = entry[currency];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return null;
    }

    const rawRateStr = extractRawRateFromJson(text, baseAssetId, currency);
    const rate = rawRateStr ?? numberToString(raw);
    if (rate === '0') return null;

    const providerTimestamp =
      typeof entry.last_updated_at === 'number' && entry.last_updated_at > 0
        ? new Date(entry.last_updated_at * 1000)
        : null;

    return {
      rate,
      provider: this.name,
      providerTimestamp,
      retrievedAt: new Date(),
      metadata: {
        coingeckoId: baseAssetId,
        quoteCurrency: currency,
        rawValue: raw,
      },
    };
  }

  private cacheSet(key: string, result: RateResult): void {
    this.cache.delete(key);
    this.cache.set(key, {
      result,
      expiresAt: Date.now() + this.cacheTtlMs,
    });
    while (this.cache.size > this.cacheMaxEntries) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey === undefined) break;
      this.cache.delete(firstKey);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private toProviderError(err: unknown): ProviderError {
    if (err instanceof ProviderError) return err;
    return new ProviderError(
      err instanceof Error ? err.message : String(err),
      this.name,
      err,
    );
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return '<no body>';
  }
}