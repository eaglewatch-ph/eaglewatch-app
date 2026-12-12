// eslint.config.mjs — react-hooks rules ONLY (`npm run lint:hooks`, run by
// .github/workflows/checks.yml). The other plugins are loaded solely so the
// ~1,950 existing `eslint-disable-next-line <their-rule>` comments resolve
// (ESLint reports a directive naming an unknown rule as an error); none of
// their rules are enabled.
//
// Pre-existing exhaustive-deps violations live in eslint-suppressions.json
// (ESLint bulk suppressions) — a ratchet: a NEW violation fails, and fixing
// a suppressed one makes the run fail until the file is pruned with
// `npx eslint app components hooks lib --prune-suppressions`. Never
// hand-edit that file.
//
// Next 16 never runs ESLint during `next build` (the old
// `eslint.ignoreDuringBuilds` key is gone), so CI is the only gate.
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import nextPlugin from '@next/eslint-plugin-next'
import jsxA11y from 'eslint-plugin-jsx-a11y'

export default [
  { ignores: ['.next/**', 'node_modules/**', 'supabase/**', 'scripts/**', 'e2e/**', 'tests/**', '**/*.d.ts'] },
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs}'],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: {
      'react-hooks': reactHooks,
      '@typescript-eslint': tseslint.plugin,
      '@next/next': nextPlugin,
      'jsx-a11y': jsxA11y,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
]
