import js from '@eslint/js';
import globals from 'globals';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';

/**
 * Flat ESLint config for null-web.
 *
 * Uses the `globals` package for curated environment presets (browser,
 * node, serviceworker) instead of a manual list — that list is always
 * incomplete and produces false-positive `no-undef` errors for valid
 * Web APIs like crypto, KeyboardEvent, HTMLDivElement, ServiceWorker,
 * caches, self, etc.
 *
 * Correctness rules enforced:
 *   - js.configs.recommended
 *   - @typescript-eslint/no-unused-vars
 *   - react-hooks/rules-of-hooks (error), exhaustive-deps (warn)
 *
 * React Compiler optimization hints (`set-state-in-effect`,
 * `preserve-manual-memoization`, `immutability`) are not enforced — the
 * stable eslint-plugin-react-hooks@5.x doesn't ship those rules; they
 * live in a canary release. React Compiler integration correctness is
 * proven by `next build` succeeding, not by lint.
 */
export default [
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'next-env.d.ts',
      'tsconfig.tsbuildinfo',
      'coverage/**',
    ],
  },
  js.configs.recommended,

  // Application source (TypeScript — components, hooks, lib, app, tests)
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooks,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      // no-undef is redundant in TypeScript — TS already catches undefined
      // variables, and ESLint without project-mode type info flags type-only
      // references (like `React.ReactNode`) as values. The backend's
      // eslint.config.js already disables this rule for the same reason.
      // https://typescript-eslint.io/troubleshooting/faqs/general/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
      'no-undef': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': ['warn', { allow: ['error', 'warn'] }],
    },
  },

  // Service worker (public/sw.js) — runs in ServiceWorkerGlobalScope,
  // not the browser window. Needs serviceworker globals (self, caches,
  // fetch, Response, etc.), not browser globals.
  {
    files: ['public/**/*.js', 'public/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.serviceworker,
      },
    },
  },
];