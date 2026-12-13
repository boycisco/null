import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { config } from '../config.js';
import { logger } from '../logger.js';
import * as schema from './schema.js';

export const sql = postgres(config.DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
  onnotice: () => {},
});

export const db = drizzle(sql, { schema });

export async function closeDb(): Promise<void> {
  logger.info('closing database connection');
  await sql.end({ timeout: 5 });
}