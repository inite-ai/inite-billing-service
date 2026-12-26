import tseslint from 'typescript-eslint';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';

/**
 * Flat config. ESLint 9 reads only this shape, and the eslintrc fallback it
 * still honours is gone in 10 — migrating now rather than the next time a
 * security advisory forces the upgrade.
 *
 * Same rules as the `.eslintrc.js` it replaces, including the deliberate ones:
 * `no-explicit-any` stays off for the backend, where Prisma transaction clients
 * and provider payloads are genuinely untyped at the boundary, and `_`-prefixed
 * names are the way to drop an argument.
 */
/**
 * The size of a source file: 400 lines of code, blank lines and comments not
 * counted (comments here say why a line exists, and are meant to be long).
 * INITE Auth holds its backend to the same rule at 300.
 *
 * A file past the limit is where two responsibilities have grown together:
 * the 1 945-line payment orchestrator and the 1 733-line checkout service
 * were each split into a class and its parts in December 2026.
 */
const MAX_LINES = 400;
const maxLines = (max) => ['error', { max, skipBlankLines: true, skipComments: true }];

/**
 * The files that were past the limit when the rule was turned on, each held
 * at the size it had that day: it may shrink, not grow. An entry is deleted
 * when its file is under 400 (the pull request that splits it says so), and
 * none is added.
 */
const OVER_BUDGET = {
  // Split in open pull requests (the number is the PR). Delete the entry when it is merged.
  'src/payment-orchestrator/payment-orchestrator.service.ts': 1454, // #424
  'src/checkout/checkout.service.ts': 1383, // #430
  'src/assistant/assistant.service.ts': 770, // #431
  'src/wallet/agent-payments.service.ts': 688, // #428
  'src/affiliates/affiliates.service.ts': 634, // #432
  'src/adapters/lava/lava.adapter.ts': 611, // #433
  'src/adapters/crypto/x402/settlements.ts': 602, // #426
  'src/crypto/crypto-admin.service.ts': 588, // #432
  'src/wallet/self-agent-wallet.service.ts': 547, // #428
  'src/mcp/paid-calls.ts': 540, // #423
  'src/funnel/funnel.service.ts': 505, // #431
  'src/adapters/crypto/crypto.adapter.ts': 471, // #426
  'src/wallet/treasury.service.ts': 457, // #428
  'src/mcp/mcp-x402-calls.ts': 445, // #423
  'src/credits/metering.service.ts': 424, // #432
  'src/adapters/crypto/x402/relayer.ts': 424, // #426
  'src/wallet/wallet.service.ts': 418, // #428
  'src/outreach/outreach.service.ts': 417, // #431
  'src/adapters/stripe/stripe.adapter.ts': 413, // #433
  'src/adapters/hodle/hodle.adapter.ts': 401, // #433
  // Controllers, not split here: the access work is editing every controller.
  // One class for every admin resource; AGENTS.md already sends new admin
  // routes to their own controller. Goes when it is split by resource.
  'src/admin/admin.controller.ts': 579,
  // Builds two MCP servers and holds their tool handlers. Goes when the tool
  // definitions move to a service beside it.
  'src/wallet/wallet-mcp.controller.ts': 440,
};

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'mcp/dist/**',
      'node_modules/**',
      'coverage/**',
      'eslint.config.mjs',
      'frontend/**',
    ],
  },
  ...tseslint.configs.recommended,
  prettierRecommended,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
      parserOptions: {
        // Separate tsconfig: the build config excludes test/, but lint must cover it
        project: 'tsconfig.eslint.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // What ships. A test file is long for another reason: one `it` per property.
    files: ['src/**/*.ts'],
    rules: { 'max-lines': maxLines(MAX_LINES) },
  },
  ...Object.entries(OVER_BUDGET).map(([file, lines]) => ({
    files: [file],
    rules: { 'max-lines': maxLines(lines) },
  })),
);
