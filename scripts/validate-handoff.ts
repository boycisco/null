import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const dirs = ['handoff/frontend', 'handoff/real-frontend'];
let failed = false;

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

for (const dir of dirs) {
  if (!existsSync(dir)) {
    console.log(`Skipping ${dir} (not found)`);
    continue;
  }
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  console.log(`Validating ${files.length} JSON files in ${dir}...`);

  const parsed = new Map<string, any>();
  for (const file of files) {
    const path = join(dir, file);
    try {
      const raw = readFileSync(path, 'utf-8');
      const content = stripBom(raw);
      if (content.includes('```')) {
        throw new Error('File contains markdown code fences');
      }
      const data = JSON.parse(content);
      parsed.set(file, data);
      console.log(`  ✅ ${file} is valid JSON`);
    } catch (err) {
      console.error(`  ❌ ${file} failed: ${err instanceof Error ? err.message : err}`);
      failed = true;
    }
  }

  const manifest = parsed.get('manifest.json');
  if (manifest) {
    for (const f of manifest.files) {
      if (!files.includes(f)) {
        console.error(`  ❌ manifest.json references missing file: ${f}`);
        failed = true;
      }
    }
  }
}

if (failed) process.exit(1);
else console.log('\n✅ All JSON files are valid and manifest references resolve.');