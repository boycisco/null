import { randomBytes } from 'node:crypto';

/**
 * Convert a merchant name to a URL-safe slug.
 *   "Acme Corp!"    -> "acme-corp"
 *   "Café Leblanc"  -> "cafe-leblanc"
 */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/** Deterministic-length random suffix (8 hex chars) for collision retry. */
export function appendSuffix(base: string): string {
  const suffix = randomBytes(4).toString('hex');
  return base ? `${base}-${suffix}` : suffix;
}