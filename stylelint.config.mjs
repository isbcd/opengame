import path from 'node:path';
import { fileURLToPath } from 'node:url';
import declarationStrictValue from 'stylelint-declaration-strict-value';
import { oduiStylelintPlugins } from './packages/open-design-lint/stylelint-plugin.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

export default {
  ignoreFiles: [
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    'templates/**',
    'packages/design-system/tokens.css',
    'packages/design-system/studio/tokens.css',
    'packages/design-system/material.css',
    'studio/src/styles/theme.css',
    'studio/src/styles/palette-reset.css',
  ],
  plugins: [
    declarationStrictValue,
    ...oduiStylelintPlugins,
  ],
  rules: {
    // Open-source Stylelint core rules.
    'declaration-no-important': [
      true,
      {
        message: 'Avoid !important in UI stylesheets. Use @layer, semantic tokens, or open-design-ui variants instead.',
      },
    ],
    'at-rule-no-unknown': [
      true,
      {
        ignoreAtRules: [
          'theme',
          'source',
          'utility',
          'variant',
          'custom-variant',
          'apply',
          'layer',
          'reference',
          'plugin',
          'config',
        ],
      },
    ],

    // Open-source strict token enforcement for longhand color declarations.
    'scale-unlimited/declaration-strict-value': [
      [
        'color',
        'background-color',
        'border-color',
        'border-top-color',
        'border-right-color',
        'border-bottom-color',
        'border-left-color',
        'border-inline-color',
        'border-block-color',
        'outline-color',
        'caret-color',
        'accent-color',
        'fill',
        'stroke',
      ],
      {
        ignoreValues: [
          'transparent',
          'currentColor',
          'currentcolor',
          'inherit',
          'initial',
          'unset',
          'revert',
          'revert-layer',
          'none',
        ],
        disableFix: true,
        message: 'Raw color value in UI stylesheet. Reuse existing semantic tokens from packages/design-system/tokens.json (e.g. var(--motion-panel), var(--motion-text), var(--motion-border)) — do not add one-off page colors to core tokens.json.',
      },
    ],

    // OpenDesign UI custom Stylelint rules (backed by packages/design-system/tokens.json).
    'odui/no-raw-color': true,
    'odui/no-raw-length': [true, { rootDir: ROOT_DIR }],
    'odui/valid-design-token': [true, { rootDir: ROOT_DIR }],
    'odui/no-arbitrary-color-mix': true,
  },
};
