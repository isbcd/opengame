import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import betterTailwindcss from 'eslint-plugin-better-tailwindcss';
import { oduiEslintPlugin } from './packages/open-design-lint/eslint-plugin.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      'templates/**',
      'studio/src/**/__tests__/**',
      'studio/src/**/tests/**',
      'studio/src/**/*.test.{ts,tsx}',
      'studio/src/**/*.spec.{ts,tsx}',
      'studio/src/styles/tailwind-preset.*',
      'studio/src/components/ComponentInspector.tsx',
      'studio/src/components/componentInspector.tsx',
    ],
  },
  {
    files: ['studio/src/**/*.{ts,tsx}', 'packages/open-design-ui/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      'better-tailwindcss': betterTailwindcss,
      odui: oduiEslintPlugin,
    },
    settings: {
      'better-tailwindcss': {
        cwd: ROOT_DIR,
        entryPoint: path.join(ROOT_DIR, 'studio/src/styles/studio.css'),
      },
      odui: {
        rootDir: ROOT_DIR,
      },
    },
    rules: {
      // Open-source Tailwind v4 correctness & canonicalization rules.
      'better-tailwindcss/no-conflicting-classes': 'error',
      'better-tailwindcss/no-duplicate-classes': 'error',
      'better-tailwindcss/no-deprecated-classes': 'error',
      'better-tailwindcss/enforce-canonical-classes': 'error',

      // OpenDesign UI governance rules (backed by tokens.json + open-design-ui/registry.json).
      'odui/no-raw-color': 'error',
      'odui/no-static-inline-style': 'error',
      'odui/no-arbitrary-tw': 'error',
      'odui/no-native-control': 'error',
      'odui/component-import-boundary': 'error',
    },
  },
];
