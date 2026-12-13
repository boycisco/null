/**
 * Stable JSON serialization for idempotency request hashing.
 *
 * Object keys are sorted recursively so `{a:1,b:2}` and `{b:2,a:1}` hash
 * identically. Arrays preserve order (semantically significant). Values
 * must be JSON-safe; anything else (functions, BigInt, undefined) causes a
 * throw — idempotency callers always pass `request.body`, which Fastify has
 * already parsed from JSON, so this is guaranteed.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJson: non-finite number');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return (
      '{' +
      keys
        .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
        .join(',') +
      '}'
    );
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
}