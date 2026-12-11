import path from 'node:path';
import {
  hasNamedColorToken,
  loadTokenCatalog,
  parsePxValue,
  parseTailwindArbitraryClass,
  stripTailwindVariants,
  suggestColorTokens,
  suggestCssLength,
  suggestTailwindArbitrary,
  validateDomainTokenUsage,
} from './token-catalog.mjs';

const RAW_COLOR_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch)\s*\(/i;
const NON_ZERO_LENGTH_UNIT_RE = /(?<![a-zA-Z0-9_.-])(?:-?(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*))(?:px|rem|em|pt)\b/i;

const COLOR_STYLE_PROPS = new Set([
  'color', 'background', 'backgroundColor', 'borderColor',
  'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
  'borderInlineColor', 'borderBlockColor', 'outlineColor', 'caretColor', 'accentColor',
  'fill', 'stroke',
]);

const LENGTH_STYLE_FAMILIES = new Map([
  ['fontSize', 'font-size'],
  ['padding', 'spacing'],
  ['paddingTop', 'spacing'],
  ['paddingRight', 'spacing'],
  ['paddingBottom', 'spacing'],
  ['paddingLeft', 'spacing'],
  ['paddingInline', 'spacing'],
  ['paddingInlineStart', 'spacing'],
  ['paddingInlineEnd', 'spacing'],
  ['paddingBlock', 'spacing'],
  ['paddingBlockStart', 'spacing'],
  ['paddingBlockEnd', 'spacing'],
  ['margin', 'spacing'],
  ['marginTop', 'spacing'],
  ['marginRight', 'spacing'],
  ['marginBottom', 'spacing'],
  ['marginLeft', 'spacing'],
  ['marginInline', 'spacing'],
  ['marginInlineStart', 'spacing'],
  ['marginInlineEnd', 'spacing'],
  ['marginBlock', 'spacing'],
  ['marginBlockStart', 'spacing'],
  ['marginBlockEnd', 'spacing'],
  ['gap', 'spacing'],
  ['rowGap', 'spacing'],
  ['columnGap', 'spacing'],
  ['borderRadius', 'radius'],
  ['borderTopLeftRadius', 'radius'],
  ['borderTopRightRadius', 'radius'],
  ['borderBottomLeftRadius', 'radius'],
  ['borderBottomRightRadius', 'radius'],
]);

const SHADOW_STYLE_PROPS = new Set(['boxShadow', 'textShadow']);
const SAFE_STYLE_KEYWORDS = /^(?:0(?:px|rem|em|%)?|auto|none|inherit|initial|unset|revert|transparent|currentcolor|normal|100%|50%)(?:\s+(?:0(?:px|rem|em|%)?|auto))*$/i;
const CLASS_CALLEES = new Set(['cn', 'clsx', 'cx', 'classNames', 'classnames', 'twMerge', 'twJoin', 'cva']);

const ARBITRARY_DESIGN_PREFIX = /^(?:text|p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|rounded|rounded-[trblse]{1,2}|shadow|leading|w|h|min-w|max-w|min-h|max-h|size|border|border-[trblxyse]|outline|ring)$/;
const ARBITRARY_SIZING_OR_BORDER_WIDTH_PREFIX = /^(?:w|h|min-w|max-w|min-h|max-h|size|border|border-[trblxyse]|outline|ring)$/;
const ARBITRARY_COLOR_PREFIX = /^(?:text|bg|border|border-[trblxyse]|outline|ring|fill|stroke|caret|accent|from|to|via|decoration)$/;

const LEGACY_CONTROL_ENTRIES = new Set([
  'studio/src/components/ui/Button',
  'studio/src/components/ui/IconButton',
  'studio/src/components/ui/Slider',
]);

function normalizePath(filePath) {
  return filePath.split(path.sep).join('/');
}

function getRepoRelativePath(filename, rootDir) {
  if (!filename || filename === '<input>' || filename === '<text>') return '';
  if (path.isAbsolute(filename)) {
    return normalizePath(path.relative(rootDir, filename));
  }
  return normalizePath(filename);
}

function isInsideSvg(node) {
  let current = node.parent;
  while (current) {
    if (
      current.type === 'JSXElement'
      && current.openingElement?.name?.type === 'JSXIdentifier'
      && current.openingElement.name.name === 'svg'
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * Returns true if `callNode` is nested inside a JSX `className` attribute or an outer
 * `cn`/`clsx`/`cva` call, preventing duplicate reports on nested calls.
 */
function isNestedClassCall(callNode) {
  let parent = callNode.parent;
  while (parent) {
    if (parent.type === 'JSXAttribute' && parent.name?.name === 'className') return true;
    if (
      parent.type === 'CallExpression'
      && parent.callee?.type === 'Identifier'
      && CLASS_CALLEES.has(parent.callee.name)
    ) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function getPropKeyName(prop) {
  if (prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

function getStaticLiteralValue(node) {
  if (!node) return undefined;
  if (node.type === 'Literal') {
    if (typeof node.value === 'string' || typeof node.value === 'number') return node.value;
  }
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument?.type === 'Literal' && typeof node.argument.value === 'number') {
    return -node.argument.value;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return undefined;
}

function collectClassStrings(node, out) {
  if (!node) return;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    out.push({ node, text: node.value });
    return;
  }
  if (node.type === 'TemplateLiteral') {
    for (const quasi of node.quasis) {
      const text = quasi.value.cooked ?? quasi.value.raw;
      if (text) out.push({ node: quasi, text });
    }
    for (const expr of node.expressions) collectClassStrings(expr, out);
    return;
  }
  if (node.type === 'ConditionalExpression') {
    collectClassStrings(node.consequent, out);
    collectClassStrings(node.alternate, out);
    return;
  }
  if (node.type === 'LogicalExpression') {
    collectClassStrings(node.right, out);
    return;
  }
  if (node.type === 'ArrayExpression') {
    for (const elem of node.elements) collectClassStrings(elem, out);
    return;
  }
  if (node.type === 'ObjectExpression') {
    for (const prop of node.properties) {
      if (prop.type === 'Property' && !prop.computed) {
        if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') {
          out.push({ node: prop.key, text: prop.key.value });
        }
      }
    }
    return;
  }
  if (node.type === 'CallExpression') {
    const calleeName = node.callee.type === 'Identifier' ? node.callee.name : null;
    if (calleeName && CLASS_CALLEES.has(calleeName)) {
      for (const arg of node.arguments) collectClassStrings(arg, out);
    }
  }
}

function isTokenVarExpression(value) {
  const trimmed = value.trim();
  if (/^var\(\s*--[\w-]+\s*\)$/.test(trimmed)) return true;
  if (/^calc\(/i.test(trimmed) && trimmed.includes('var(--') && !NON_ZERO_LENGTH_UNIT_RE.test(trimmed.replace(/--[\w-]+/g, ''))) {
    return true;
  }
  return false;
}

function hasRawColorValue(raw) {
  if (typeof raw !== 'string') return false;
  const cleaned = raw
    .replace(/\burl\s*\([^)]*\)/gi, ' ')
    .replace(/var\(\s*--[\w-]+/g, '');
  if (RAW_COLOR_RE.test(cleaned)) return true;
  return hasNamedColorToken(raw);
}

function getRootDir(context) {
  return context.settings?.odui?.rootDir ?? context.cwd;
}

function findJsxAttribute(openingElement, attrName) {
  for (const attr of openingElement.attributes ?? []) {
    if (attr.type === 'JSXAttribute' && attr.name?.type === 'JSXIdentifier' && attr.name.name === attrName) {
      return attr;
    }
  }
  return undefined;
}

function getJsxAttributeString(openingElement, attrName) {
  const attr = findJsxAttribute(openingElement, attrName);
  if (!attr) return undefined;
  if (!attr.value) return '';
  if (attr.value.type === 'Literal' && typeof attr.value.value === 'string') return attr.value.value;
  if (attr.value.type === 'JSXExpressionContainer') {
    const value = getStaticLiteralValue(attr.value.expression);
    if (typeof value === 'string') return value;
  }
  return undefined;
}

const noRawColorRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow hardcoded color literals in JSX inline styles and Tailwind arbitrary utilities.',
    },
    schema: [],
  },
  create(context) {
    function inspectClassExpression(expr) {
      const strings = [];
      collectClassStrings(expr, strings);
      for (const { node, text } of strings) {
        for (const token of text.split(/\s+/).filter(Boolean)) {
          const parsed = parseTailwindArbitraryClass(token);
          if (!parsed) continue;
          const isColorUtility = ARBITRARY_COLOR_PREFIX.test(parsed.prefix) || parsed.typeHint === 'color';
          if (!isColorUtility) continue;
          if (isTokenVarExpression(parsed.value)) continue;
          if (!hasRawColorValue(parsed.value)) continue;
          context.report({
            node,
            message: `Raw color in Tailwind arbitrary class "${token}". ${suggestColorTokens('tailwind')}`,
          });
        }
      }
    }

    return {
      JSXAttribute(node) {
        if (node.name?.type !== 'JSXIdentifier' || isInsideSvg(node)) return;
        const name = node.name.name;

        if (name === 'className' && node.value) {
          const expr = node.value.type === 'JSXExpressionContainer' ? node.value.expression : node.value;
          inspectClassExpression(expr);
          return;
        }

        if (name !== 'style' || node.value?.type !== 'JSXExpressionContainer') return;
        const expr = node.value.expression;
        if (expr?.type !== 'ObjectExpression') return;

        for (const prop of expr.properties) {
          if (prop.type !== 'Property') continue;
          const key = getPropKeyName(prop);
          if (!key || key.startsWith('--')) continue;
          const literal = getStaticLiteralValue(prop.value);
          if (typeof literal !== 'string') continue;

          const isColorProp = COLOR_STYLE_PROPS.has(key)
            || /Color$/.test(key)
            || /^(?:border(?:Top|Right|Bottom|Left|Inline|Block)?|outline)$/.test(key)
            || key === 'backgroundImage'
            || /^borderImage(?:Source)?$/.test(key)
            || key === 'textDecoration'
            || key === 'columnRule'
            || key === 'boxShadow'
            || key === 'textShadow';
          if (!isColorProp) continue;

          if (!hasRawColorValue(literal)) continue;

          context.report({
            node: prop,
            message: `Raw color literal "${key}: ${literal}" in inline style. ${suggestColorTokens('css')}`,
          });
        }
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || !CLASS_CALLEES.has(node.callee.name)) return;
        if (isInsideSvg(node) || isNestedClassCall(node)) return;
        for (const arg of node.arguments) inspectClassExpression(arg);
      },
    };
  },
};

const noStaticInlineStyleRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow static design-scale visual values (spacing, typography, radius, shadow) in JSX inline styles.',
    },
    schema: [],
  },
  create(context) {
    const catalog = loadTokenCatalog(getRootDir(context));

    return {
      JSXAttribute(node) {
        if (node.name?.type !== 'JSXIdentifier' || node.name.name !== 'style' || isInsideSvg(node)) return;
        if (node.value?.type !== 'JSXExpressionContainer') return;
        const expr = node.value.expression;
        if (expr?.type !== 'ObjectExpression') return;

        for (const prop of expr.properties) {
          if (prop.type !== 'Property') continue;
          const key = getPropKeyName(prop);
          if (!key || key.startsWith('--')) continue;

          const literal = getStaticLiteralValue(prop.value);
          if (literal === undefined) continue;

          const strVal = typeof literal === 'number' ? `${literal}px` : literal.trim();
          if (SAFE_STYLE_KEYWORDS.test(strVal) || isTokenVarExpression(strVal)) continue;

          if (LENGTH_STYLE_FAMILIES.has(key)) {
            if (typeof literal === 'number' && literal === 0) continue;
            const px = parsePxValue(strVal);
            if (px === 0) continue;
            const scrubbed = strVal.replace(/--[\w-]+/g, '');
            const lengthMatch = scrubbed.match(NON_ZERO_LENGTH_UNIT_RE);
            if (typeof literal === 'string' && !lengthMatch) continue;

            const family = LENGTH_STYLE_FAMILIES.get(key);
            const offending = lengthMatch ? lengthMatch[0] : strVal;
            context.report({
              node: prop,
              message: `Static inline style "${key}: ${literal}" bypasses design tokens. ${suggestCssLength(family, offending, catalog)} Or use a standard Tailwind utility class.`,
            });
            continue;
          }

          if (SHADOW_STYLE_PROPS.has(key) && !RAW_COLOR_RE.test(strVal)) {
            context.report({
              node: prop,
              message: `Static inline style "${key}: ${literal}" bypasses shadow tokens. Use var(--motion-shadow-sm), var(--motion-shadow-md), or shadow-menu / shadow-popover.`,
            });
          }
        }
      },
    };
  },
};

const noArbitraryTwRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow arbitrary bracket values on Tailwind design-scale utilities (spacing, typography, radius, shadow, color-mix).',
    },
    schema: [],
  },
  create(context) {
    const rootDir = getRootDir(context);
    const relPath = getRepoRelativePath(context.filename, rootDir);
    const catalog = loadTokenCatalog(rootDir);

    function checkNode(expr) {
      const strings = [];
      collectClassStrings(expr, strings);
      for (const { node, text } of strings) {
        for (const token of text.split(/\s+/).filter(Boolean)) {
          // Validate Tailwind v4 shorthand CSS variable syntax (with optional `/opacity` or trailing `!`),
          // e.g. `bg-(--domain-arcade-neon)/50` or `bg-(--domain-arcade-neon)!`.
          const base = stripTailwindVariants(token);
          const shorthandVar = base.match(/^!?-?[a-z][a-z0-9-]*-\((--domain-[\w-]+)\)(?:\/[^\s!]+)?!?$/i);
          if (shorthandVar) {
            const domainError = validateDomainTokenUsage(shorthandVar[1], relPath, catalog);
            if (domainError) context.report({ node, message: domainError });
            continue;
          }

          const parsed = parseTailwindArbitraryClass(token);
          if (!parsed) continue;
          if (isTokenVarExpression(parsed.value)) {
            for (const match of parsed.value.matchAll(/var\(\s*(--domain-[\w-]+)/g)) {
              const domainError = validateDomainTokenUsage(match[1], relPath, catalog);
              if (domainError) {
                context.report({ node, message: domainError });
              }
            }
            continue;
          }

          if (/color-mix\(/i.test(parsed.value)) {
            context.report({
              node,
              message: `Arbitrary color-mix utility "${token}" creates an untracked color. ${suggestColorTokens('tailwind')}`,
            });
            continue;
          }

          // Raw colors on color utilities are reported by odui/no-raw-color to avoid duplicate errors.
          if ((ARBITRARY_COLOR_PREFIX.test(parsed.prefix) || parsed.typeHint === 'color') && hasRawColorValue(parsed.value)) {
            continue;
          }
          if (!ARBITRARY_DESIGN_PREFIX.test(parsed.prefix)) continue;

          // For sizing and border/outline/ring widths, flag fixed px/rem literals while preserving
          // responsive container expressions like `max-w-[min(420px,calc(100vw-48px))]` or `max-h-[40vh]`.
          if (ARBITRARY_SIZING_OR_BORDER_WIDTH_PREFIX.test(parsed.prefix)) {
            const px = parsePxValue(parsed.value);
            if (px === undefined || px === 0) continue;
          } else if (parsed.prefix !== 'shadow' && !NON_ZERO_LENGTH_UNIT_RE.test(parsed.value.replace(/--[\w-]+/g, ''))) {
            continue;
          }

          context.report({
            node,
            message: `Arbitrary Tailwind utility "${token}" bypasses the design scale. ${suggestTailwindArbitrary(token, catalog)}`,
          });
        }
      }
    }

    return {
      JSXAttribute(node) {
        if (node.name?.type !== 'JSXIdentifier' || node.name.name !== 'className' || isInsideSvg(node)) return;
        if (!node.value) return;
        const expr = node.value.type === 'JSXExpressionContainer' ? node.value.expression : node.value;
        checkNode(expr);
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || !CLASS_CALLEES.has(node.callee.name)) return;
        if (isInsideSvg(node) || isNestedClassCall(node)) return;
        for (const arg of node.arguments) checkNode(arg);
      },
    };
  },
};

const noNativeControlRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Enforce open-design-ui components registered as enforced in packages/open-design-ui/registry.json.',
    },
    schema: [],
  },
  create(context) {
    const rootDir = getRootDir(context);
    const relPath = getRepoRelativePath(context.filename, rootDir);
    if (
      relPath.startsWith('packages/open-design-ui/')
      || relPath.startsWith('studio/src/components/ui/')
      || /(?:^|\/)(?:__tests__|tests|fixtures)\/|\.(?:test|spec)\.[jt]sx?$/.test(relPath)
    ) {
      return {};
    }

    const catalog = loadTokenCatalog(rootDir);
    if (!catalog.enforcedControls.length) return {};

    return {
      JSXOpeningElement(node) {
        if (node.name?.type !== 'JSXIdentifier') return;
        const tag = node.name.name;
        const typeAttrNode = tag === 'input' ? findJsxAttribute(node, 'type') : undefined;
        const typeAttr = tag === 'input' ? (getJsxAttributeString(node, 'type') ?? '').toLowerCase() : '';

        for (const control of catalog.enforcedControls) {
          if (control.tag !== tag || !control.matchType(typeAttr)) continue;
          // Report on `node.name` (or the `type` attribute for specialized inputs) so editing
          // unrelated attributes like `onClick` on an existing multi-line legacy control does not false-positive in diff-only mode.
          const reportNode = tag === 'input' && typeAttrNode ? typeAttrNode : node.name;
          context.report({
            node: reportNode,
            message: `Native ${control.description} is restricted in Studio UI. Import { ${control.exportName} } from "${control.importPath}" instead (example: ${control.example}).`,
          });
          return;
        }
      },
    };
  },
};

const componentImportBoundaryRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require importing shared controls through the open-design-ui/* alias.',
    },
    schema: [],
  },
  create(context) {
    const rootDir = getRootDir(context);
    const relPath = getRepoRelativePath(context.filename, rootDir);
    if (!relPath || relPath.startsWith('packages/open-design-ui/')) return {};

    return {
      ImportDeclaration(node) {
        const specifier = node.source?.value;
        if (typeof specifier !== 'string') return;
        const target = specifier.startsWith('.')
          ? path.posix.normalize(path.posix.join(path.posix.dirname(relPath), specifier.split(/[?#]/)[0])).replace(/\.[cm]?tsx?$/, '')
          : specifier;

        if (LEGACY_CONTROL_ENTRIES.has(target) || (target.startsWith('packages/open-design-ui/') && target !== 'packages/open-design-ui/cn')) {
          context.report({
            node: node.source,
            message: `Import shared controls through the "open-design-ui/*" alias instead of "${specifier}". See packages/open-design-ui/registry.json.`,
          });
        }
      },
    };
  },
};

export const oduiEslintPlugin = {
  meta: {
    name: 'eslint-plugin-odui',
    version: '1.0.0',
  },
  rules: {
    'no-raw-color': noRawColorRule,
    'no-static-inline-style': noStaticInlineStyleRule,
    'no-arbitrary-tw': noArbitraryTwRule,
    'no-native-control': noNativeControlRule,
    'component-import-boundary': componentImportBoundaryRule,
  },
};

export default oduiEslintPlugin;
