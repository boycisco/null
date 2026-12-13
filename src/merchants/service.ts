import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { merchants } from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  pgErrorInfo,
} from '../errors.js';
import { appendSuffix, slugify } from './slug.js';

export interface MerchantRecord {
  id: string;
  userId: string;
  name: string;
  slug: string | null;
  defaultCurrency: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

function toRecord(row: typeof merchants.$inferSelect): MerchantRecord {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    slug: row.slug,
    defaultCurrency: row.defaultCurrency,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function createMerchant(args: {
  userId: string;
  name: string;
  slug?: string;
  defaultCurrency?: string;
}): Promise<MerchantRecord> {
  const trimmedName = args.name.trim();
  if (!trimmedName) throw new ValidationError('merchant name is required');
  if (trimmedName.length > 255) throw new ValidationError('merchant name is too long');

  const baseSlug = args.slug ? slugify(args.slug) : slugify(trimmedName);
  if (args.slug && !baseSlug) throw new ValidationError('slug is not URL-safe');

  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = attempt === 0 ? baseSlug : appendSuffix(baseSlug);
    try {
      const [row] = await db
        .insert(merchants)
        .values({
          userId: args.userId,
          name: trimmedName,
          slug: candidate || null,
          defaultCurrency: args.defaultCurrency ?? null,
          status: 'pending',
        })
        .returning();
      if (!row) throw new Error('failed to create merchant');
      return toRecord(row);
    } catch (err: unknown) {
      const info = pgErrorInfo(err);
      if (info.code === '23505' && info.constraint === 'merchants_slug_uq') {
        continue;
      }
      throw err;
    }
  }
  throw new ConflictError('could not generate a unique slug');
}

export async function getMerchant(args: {
  userId: string;
  merchantId: string;
}): Promise<MerchantRecord> {
  const [row] = await db
    .select()
    .from(merchants)
    .where(and(eq(merchants.id, args.merchantId), eq(merchants.userId, args.userId)))
    .limit(1);
  if (!row) throw new NotFoundError('merchant not found');
  return toRecord(row);
}

export async function listMerchants(userId: string): Promise<MerchantRecord[]> {
  const rows = await db
    .select()
    .from(merchants)
    .where(eq(merchants.userId, userId));
  return rows.map(toRecord);
}

export async function updateMerchant(args: {
  userId: string;
  merchantId: string;
  name?: string;
  defaultCurrency?: string | null;
  status?: string;
}): Promise<MerchantRecord> {
  const updates: Partial<typeof merchants.$inferInsert> = {};
  if (args.name !== undefined) {
    const trimmed = args.name.trim();
    if (!trimmed) throw new ValidationError('merchant name cannot be empty');
    updates.name = trimmed;
  }
  if (args.defaultCurrency !== undefined) updates.defaultCurrency = args.defaultCurrency;
  if (args.status !== undefined) updates.status = args.status;
  if (Object.keys(updates).length === 0) {
    return getMerchant({ userId: args.userId, merchantId: args.merchantId });
  }
  updates.updatedAt = new Date();

  const [row] = await db
    .update(merchants)
    .set(updates)
    .where(and(eq(merchants.id, args.merchantId), eq(merchants.userId, args.userId)))
    .returning();
  if (!row) throw new NotFoundError('merchant not found');
  return toRecord(row);
}