import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * AUD-020: silent catch blocks replaced with structured logging.
 *
 * Behavioral coverage already exists — the existing submit/refunds tests
 * inject a failing RPC and confirm the response contract still holds
 * (broadcast: false, DB state unchanged). What's missing is a direct
 * assertion that the error is now OBSERVABLE (logged, not swallowed).
 *
 * Logger output goes through pino transports that are hard to intercept
 * from inside a test. Source inspection is the pragmatic equivalent of
 * the source-verification test used for AUD-012's outbox dispatcher fix.
 */
describe('AUD-020: silent catches replaced with logger.warn', () => {
  it('src/payments/submit.ts logs broadcast failures', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/payments/submit.ts'),
      'utf8',
    );
    expect(src).toContain("from '../logger.js'");
    expect(src).toMatch(/logger\.warn\(/);
    expect(src).toContain('deferring to reconciliation');
    // The pre-fix pattern `catch {\n    broadcast = false;\n  }` is gone.
    expect(src).not.toMatch(/catch\s*\{\s*[\s\S]{0,80}broadcast\s*=\s*false;/);
  });

  it('src/refunds/transaction.ts logs refund broadcast failures', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/refunds/transaction.ts'),
      'utf8',
    );
    expect(src).toContain("from '../logger.js'");
    expect(src).toMatch(/logger\.warn\(/);
    expect(src).toContain('deferring to reconciliation');
  });

  it('src/routes/pay.ts logs opportunistic reconcile failures', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/routes/pay.ts'),
      'utf8',
    );
    expect(src).toContain("from '../logger.js'");
    expect(src).toMatch(/logger\.warn\(/);
    // The specific pre-fix marker `/* swallow */` must be gone.
    expect(src).not.toContain('/* swallow */');
  });

  it('src/routes/refunds.ts logs opportunistic reconcile failures', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/routes/refunds.ts'),
      'utf8',
    );
    expect(src).toContain("from '../logger.js'");
    expect(src).toMatch(/logger\.warn\(/);
    expect(src).not.toContain('/* swallow */');
  });
});