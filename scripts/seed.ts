import { closeDb } from '../src/db/index.js';
import { seedReference } from '../src/reference/service.js';

const main = async (): Promise<void> => {
  console.log('Seeding reference data...');
  const result = await seedReference();
  console.log(
    `Done. ${result.currencies} currencies, ${result.tokens} tokens.`,
  );
  await closeDb();
};

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});