import path from 'node:path';
import stylelint from 'stylelint';
import {
  CSS_NAMED_COLOR_RE,
  loadTokenCatalog,
  suggestColorTokens,
  suggestCssLength,
  validateDomainTokenUsage,
} from './token-catalog.mjs';

const { createPlugin, utils } = stylelint;

const RAW_FUNCTIONAL_COLOR_RE = /\b(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch)\s*\(/i;
const RAW_HEX_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/i;
const BARE_HEX_RE = /^#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})$/i;

// Longhand color declarations are enforced by open-source `scale-unlimited/declaration-strict-value`
// for bare `#hex` and named colors. `odui/no-raw-color` covers CSS functions (`rgba()`, `light-dark(#...)`),
// shorthand properties (`border: 1px solid red`), and raw fallbacks inside `var(--token, <fallback>)`
// so every violation produces a single clear diagnostic without duplicates.
const STRICT_LONGHAND_COLOR_PROPS = new Set([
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
]);

const COLOR_SHORTHAND_PROPS = new Set([
  'background',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-inline',
  'border-inline-start',
  'border-inline-end',
  'border-block',
  'border-block-start',
  'border-block-end',
  'outline',
  'box-shadow',
  'text-shadow',
  'text-decoration',
  'column-rule',
]);

const LENGTH_PROP_FAMILY = (prop) => {
  const lower = prop.toLowerCase();
  if (lower === 'font-size') return 'font-size';
  if (/^(?:padding|margin|gap|row-gap|column-gap)(?:-[\w-]+)?$/.test(lower)) return 'spacing';
  if (/^border(?:-[\w-]+)?-radius$/.test(lower)) return 'radius';
  return null;
};

const RAW_LENGTH_UNIT_RE = /(?<![a-zA-Z0-9_.-])(-?(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*))(px|rem|em|pt)\b/gi;
const SAFE_LENGTH_VALUE = /^(?:inherit|initial|unset|revert(?:-layer)?|auto|none|normal|0(?:px|rem|em|%)?)(?:\s+(?:auto|0(?:px|rem|em|%)?))*$/i;

// Matches the tonal fill opacity ladder documented in AGENTS.md (8-10%, 14-15%, plus subtle 12%/20%).
const ALLOWED_COLOR_MIX_PERCENTS = new Set([8, 10, 12, 14, 15, 20]);

const compact = (value) => value.replace(/\s+/g, ' ').trim();

function getRootDir(secondaryOptions) {
  return secondaryOptions?.rootDir ?? process.cwd();
}

function getRepoRelativePath(filePath, rootDir) {
  if (!filePath) return '';
  return (path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath).split(path.sep).join('/');
}

/**
 * Linear-time O(n) balanced-parenthesis extractor for CSS function calls (e.g. `color-mix`, `var`).
 * Avoids catastrophic regex backtracking on deeply nested CSS functions.
 */
export function extractBalancedCalls(text, fnName) {
  const results = [];
  const lower = text.toLowerCase();
  const needle = fnName.toLowerCase();
  let index = 0;

  while (index < text.length) {
    const found = lower.indexOf(needle, index);
    if (found === -1) break;

    // Ensure identifier boundary before fnName (do not match `my-var(` or `foo-color-mix(`).
    if (found > 0 && /[a-z0-9_-]/i.test(text[found - 1])) {
      index = found + needle.length;
      continue;
    }

    let openPos = found + needle.length;
    while (openPos < text.length && /\s/.test(text[openPos])) openPos++;
    if (text[openPos] !== '(') {
      index = found + needle.length;
      continue;
    }

    let depth = 0;
    let closePos = -1;
    let quote = '';
    for (let i = openPos; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') {
          i++;
        } else if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          closePos = i;
          break;
        }
      }
    }

    if (closePos === -1) break;
    results.push({
      full: text.slice(found, closePos + 1),
      args: text.slice(openPos + 1, closePos),
      start: found,
      end: closePos + 1,
    });
    // Advance past the opening paren so nested calls inside arguments are also inspected.
    index = openPos + 1;
  }

  return results;
}

function splitTopLevelFirstComma(args) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      return [args.slice(0, i).trim(), args.slice(i + 1).trim()];
    }
  }
  return [args.trim(), null];
}

function hasNamedColorToken(value) {
  // Strip quoted strings, url(...), and custom property names before scanning identifier tokens.
  const scrubbed = value
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/\burl\s*\([^)]*\)/gi, ' ')
    .replace(/--[\w-]+/g, ' ');
  for (const match of scrubbed.matchAll(/(?<![a-zA-Z0-9_-])([a-zA-Z]+)(?![a-zA-Z0-9_-]|\s*\()/g)) {
    if (CSS_NAMED_COLOR_RE.test(match[1])) return true;
  }
  return false;
}

function hasRawColorFallbackInVar(value) {
  for (const call of extractBalancedCalls(value, 'var')) {
    const [, fallback] = splitTopLevelFirstComma(call.args);
    if (!fallback) continue;
    const withoutVarNames = fallback.replace(/var\(\s*--[\w-]+/g, '');
    if (RAW_HEX_RE.test(withoutVarNames) || RAW_FUNCTIONAL_COLOR_RE.test(withoutVarNames) || hasNamedColorToken(fallback)) {
      return true;
    }
  }
  return false;
}

const noRawColorRule = createPlugin(
  'odui/no-raw-color',
  (primaryOption) => (root, result) => {
    if (!primaryOption) return;
    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      const prop = decl.prop.toLowerCase();
      const value = decl.value.trim();
      const display = compact(value);

      // Always flag raw color fallbacks inside var(--token, #fff / rgba(...) / red).
      if (hasRawColorFallbackInVar(value)) {
        utils.report({
          result,
          ruleName: 'odui/no-raw-color',
          node: decl,
          message: `Raw color fallback in "${decl.prop}: ${display}". Remove the hardcoded fallback and rely on tokens in packages/design-system/tokens.json.`,
        });
        return;
      }

      const withoutVarNames = value.replace(/var\(\s*--[\w-]+/g, '');
      // `scale-unlimited/declaration-strict-value` ignores CSS functions so `var()` / `light-dark()` pass;
      // catch functional color literals on ALL declarations.
      if (RAW_FUNCTIONAL_COLOR_RE.test(withoutVarNames)) {
        utils.report({
          result,
          ruleName: 'odui/no-raw-color',
          node: decl,
          message: `Raw color in "${decl.prop}: ${display}". ${suggestColorTokens('css')}`,
        });
        return;
      }

      // On longhand color props, bare `#hex` and bare named colors are already reported by
      // `scale-unlimited/declaration-strict-value`; still catch `#hex` inside functions like `light-dark(#...)` or `color-mix(..., #...)`.
      if (STRICT_LONGHAND_COLOR_PROPS.has(prop)) {
        if (!BARE_HEX_RE.test(value) && RAW_HEX_RE.test(withoutVarNames)) {
          utils.report({
            result,
            ruleName: 'odui/no-raw-color',
            node: decl,
            message: `Raw hex color inside CSS function in "${decl.prop}: ${display}". ${suggestColorTokens('css')}`,
          });
        }
        return;
      }

      if (RAW_HEX_RE.test(withoutVarNames) || (COLOR_SHORTHAND_PROPS.has(prop) && hasNamedColorToken(value))) {
        utils.report({
          result,
          ruleName: 'odui/no-raw-color',
          node: decl,
          message: `Raw color in "${decl.prop}: ${display}". ${suggestColorTokens('css')}`,
        });
      }
    });
  },
);

const noRawLengthRule = createPlugin(
  'odui/no-raw-length',
  (primaryOption, secondaryOptions) => (root, result) => {
    if (!primaryOption) return;
    const catalog = loadTokenCatalog(getRootDir(secondaryOptions));

    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      const family = LENGTH_PROP_FAMILY(decl.prop);
      if (!family) return;
      const value = decl.value.trim();
      if (SAFE_LENGTH_VALUE.test(value)) return;

      // Strip custom property names so digits in `--motion-space-12` are ignored.
      const scrubbed = value.replace(/--[\w-]+/g, '');
      const matches = [...scrubbed.matchAll(RAW_LENGTH_UNIT_RE)];
      if (!matches.length) return;

      const offending = matches[0][0];
      const suggestion = suggestCssLength(family, offending, catalog);
      utils.report({
        result,
        ruleName: 'odui/no-raw-length',
        node: decl,
        message: `Hardcoded length "${offending}" in "${decl.prop}: ${compact(value)}". ${suggestion}`,
      });
    });
  },
);

const validDesignTokenRule = createPlugin(
  'odui/valid-design-token',
  (primaryOption, secondaryOptions) => (root, result) => {
    if (!primaryOption) return;
    const rootDir = getRootDir(secondaryOptions);
    const catalog = loadTokenCatalog(rootDir);
    const relPath = getRepoRelativePath(root.source?.input?.file, rootDir);
    const isConsumer = relPath.startsWith('studio/src/') || relPath.startsWith('web/') || relPath.startsWith('mcp-ui/');

    root.walkDecls((decl) => {
      if (isConsumer && decl.prop.startsWith('--') && catalog.allCssTokens.has(decl.prop)) {
        utils.report({
          result,
          ruleName: 'odui/valid-design-token',
          node: decl,
          message: `Shared design token "${decl.prop}" cannot be overridden in feature CSS. Extend packages/design-system/tokens.json instead.`,
        });
      }

      for (const match of decl.value.matchAll(/var\(\s*(--(?:motion|domain)-[\w-]+)/g)) {
        const tokenName = match[1];
        if (tokenName.startsWith('--domain-')) {
          const domainError = validateDomainTokenUsage(tokenName, relPath, catalog);
          if (domainError) {
            utils.report({
              result,
              ruleName: 'odui/valid-design-token',
              node: decl,
              message: domainError,
            });
          }
          continue;
        }
        if (!catalog.sharedMotionTokens.has(tokenName)) {
          utils.report({
            result,
            ruleName: 'odui/valid-design-token',
            node: decl,
            message: `Undefined design token "${tokenName}" in "${decl.prop}: ${compact(decl.value)}". Check available tokens in packages/design-system/tokens.json.`,
          });
        }
      }
    });
  },
);

const noArbitraryColorMixRule = createPlugin(
  'odui/no-arbitrary-color-mix',
  (primaryOption) => (root, result) => {
    if (!primaryOption) return;
    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      if (!/\bcolor-mix\s*\(/i.test(decl.value)) return;

      const calls = extractBalancedCalls(decl.value, 'color-mix');
      const badPercents = new Set();
      for (const call of calls) {
        const percents = [...call.args.matchAll(/(\d+(?:\.\d+)?)%/g)].map((m) => Number.parseFloat(m[1]));
        for (const pct of percents) {
          if (!ALLOWED_COLOR_MIX_PERCENTS.has(pct)) badPercents.add(`${pct}%`);
        }
      }

      if (badPercents.size === 0) return;

      utils.report({
        result,
        ruleName: 'odui/no-arbitrary-color-mix',
        node: decl,
        message: `Off-scale color-mix() opacity (${[...badPercents].join(', ')}) in "${decl.prop}: ${compact(decl.value)}". Use semantic tokens (var(--motion-hover), var(--motion-inset), var(--motion-accent-soft)) or canonical tonal-fill steps (8%, 10%, 12%, 14%, 15%, 20%).`,
      });
    });
  },
);

export const oduiStylelintPlugins = [
  noRawColorRule,
  noRawLengthRule,
  validDesignTokenRule,
  noArbitraryColorMixRule,
];

export default oduiStylelintPlugins;
