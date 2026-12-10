import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const NON_TEXT_INPUT_TYPES = new Set(['file', 'hidden', 'color', 'range', 'checkbox', 'radio']);

const BUILTIN_NATIVE_CONTROLS = {
  button: {
    tag: 'button',
    match: () => true,
    description: '<button>',
  },
  slider: {
    tag: 'input',
    match: (type) => type === 'range',
    description: '<input type="range">',
  },
  input: {
    tag: 'input',
    match: (type) => !type || !NON_TEXT_INPUT_TYPES.has(type),
    description: '<input>',
  },
  checkbox: {
    tag: 'input',
    match: (type) => type === 'checkbox',
    description: '<input type="checkbox">',
  },
  select: {
    tag: 'select',
    match: () => true,
    description: '<select>',
  },
  textarea: {
    tag: 'textarea',
    match: () => true,
    description: '<textarea>',
  },
  dialog: {
    tag: 'dialog',
    match: () => true,
    description: '<dialog>',
  },
};

// Prefer canonical named tokens over step escape hatches when suggesting replacements.
const CANONICAL_SPACING = /^space-(\d+)$/;
const CANONICAL_TEXT = /^text-(xs|sm|md|body|heading|title|section|display)$/;
const CANONICAL_RADIUS = /^radius-(xs|sm|md|lg|xl|full)$/;

const TAILWIND_TEXT_MAP = [
  ['text-2xs', 10],
  ['text-xs', 12],
  ['text-sm', 14],
  ['text-base', 16],
  ['text-lg', 18],
  ['text-xl', 20],
  ['text-2xl', 24],
];

const TAILWIND_RADIUS_MAP = [
  ['rounded-sm', 4],
  ['rounded-lg', 6],
  ['rounded-xl', 10],
  ['rounded-2xl', 12],
  ['rounded-full', 999],
];

const TAILWIND_SPACING_STEPS = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16];

const catalogCache = new Map();

export const CSS_NAMED_COLOR_RE = /^(?:aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen)$/i;

/**
 * Strip Tailwind variant prefixes (`hover:`, `sm:`, `[&>svg]:`) without splitting
 * colons inside `[...]` or `(...)` (for example `text-[length:13px]` or `text-[color:#fff]`).
 */
export function hasNamedColorToken(value) {
  if (typeof value !== 'string') return false;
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

export function stripTailwindVariants(token) {
  let bracketDepth = 0;
  let parenDepth = 0;
  let lastTopColon = -1;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === ':' && bracketDepth === 0 && parenDepth === 0) lastTopColon = i;
  }
  return lastTopColon >= 0 ? token.slice(lastTopColon + 1) : token;
}

/**
 * Parse a Tailwind arbitrary value utility (supporting Tailwind v4 modifiers `/50`,
 * trailing important `!`, and type hints like `text-[length:13px]` / `text-[color:#fff]`).
 */
export function parseTailwindArbitraryClass(token) {
  const base = stripTailwindVariants(token);
  const match = base.match(/^(!?)(-?)([a-z][a-z0-9-]*?)-\[([^\]]+)\](?:\/[^\s!]+)?(!?)$/i);
  if (!match) return null;
  const rawInner = match[4];
  const hintMatch = rawInner.match(/^([a-z-]+):(.*)$/i);
  const typeHint = hintMatch && !/^https?$/i.test(hintMatch[1]) ? hintMatch[1].toLowerCase() : null;
  const value = typeHint ? hintMatch[2] : rawInner;
  return {
    raw: token,
    important: match[1] === '!' || match[5] === '!',
    negative: match[2] === '-',
    prefix: match[3],
    typeHint,
    rawInner,
    value,
  };
}

export function parsePxValue(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const pxMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)px$/i);
  if (pxMatch) return Number.parseFloat(pxMatch[1]);
  const remMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)rem$/i);
  if (remMatch) return Number.parseFloat(remMatch[1]) * 16;
  return undefined;
}

export function matchScopeGlob(relPath, pattern) {
  const normalized = relPath.split(path.sep).join('/');
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`).test(normalized);
}

function collectCssCustomProperties(cssText, target) {
  for (const match of cssText.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    target.add(match[1]);
  }
}

function loadDomainConfigs(resolvedRoot) {
  const domainsDir = path.join(resolvedRoot, 'packages/design-system/domains');
  const domains = [];
  const tokenIndex = new Map();
  if (!existsSync(domainsDir)) return { domains, tokenIndex };

  const entries = readdirSync(domainsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const filePath = path.join(domainsDir, entry.name);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const domain = String(raw.domain ?? path.basename(entry.name, '.json'));
    const prefix = String(raw.prefix ?? `--domain-${domain}-`);
    const scopes = Array.isArray(raw.scopes) ? raw.scopes.map(String) : [];
    const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt : undefined;
    const tokenNames = new Set();

    const addGroup = (group) => {
      if (!group || typeof group !== 'object') return;
      for (const key of Object.keys(group)) {
        const cssVar = key.startsWith('--') ? key : `${prefix}${key}`;
        tokenNames.add(cssVar);
      }
    };

    addGroup(raw.tokens);
    addGroup(raw.shared);
    addGroup(raw.themes?.light);
    addGroup(raw.themes?.dark);

    const record = { domain, prefix, scopes, expiresAt, file: `packages/design-system/domains/${entry.name}`, tokenNames };
    domains.push(record);
    for (const cssVar of tokenNames) {
      tokenIndex.set(cssVar, record);
    }
  }

  return { domains, tokenIndex };
}

export function loadTokenCatalog(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  if (catalogCache.has(resolvedRoot)) return catalogCache.get(resolvedRoot);

  const tokensPath = path.join(resolvedRoot, 'packages/design-system/tokens.json');
  const materialPath = path.join(resolvedRoot, 'packages/design-system/material.css');
  const studioTokensPath = path.join(resolvedRoot, 'packages/design-system/studio/tokens.css');
  const registryPath = path.join(resolvedRoot, 'packages/open-design-ui/registry.json');

  const tokensJson = JSON.parse(readFileSync(tokensPath, 'utf8'));
  const materialCss = readFileSync(materialPath, 'utf8');
  const studioTokensCss = readFileSync(studioTokensPath, 'utf8');
  const registryJson = JSON.parse(readFileSync(registryPath, 'utf8'));
  const { domains, tokenIndex: domainTokens } = loadDomainConfigs(resolvedRoot);

  const sharedMotionTokens = new Set();
  for (const name of Object.keys(tokensJson.shared ?? {})) sharedMotionTokens.add(`--motion-${name}`);
  for (const name of Object.keys(tokensJson.themes?.light ?? {})) sharedMotionTokens.add(`--motion-${name}`);
  for (const name of Object.keys(tokensJson.themes?.dark ?? {})) sharedMotionTokens.add(`--motion-${name}`);
  collectCssCustomProperties(materialCss, sharedMotionTokens);

  const allCssTokens = new Set(sharedMotionTokens);
  for (const name of Object.keys(tokensJson.studio ?? {})) allCssTokens.add(`--${name}`);
  collectCssCustomProperties(studioTokensCss, allCssTokens);

  const spacing = [];
  const fontSize = [];
  const radius = [];

  for (const [name, value] of Object.entries(tokensJson.shared ?? {})) {
    const px = parsePxValue(value);
    if (px === undefined) continue;
    if (CANONICAL_SPACING.test(name)) spacing.push({ token: `--motion-${name}`, px });
    else if (CANONICAL_TEXT.test(name)) fontSize.push({ token: `--motion-${name}`, px });
    else if (CANONICAL_RADIUS.test(name)) radius.push({ token: `--motion-${name}`, px });
  }

  spacing.sort((a, b) => a.px - b.px);
  fontSize.sort((a, b) => a.px - b.px);
  radius.sort((a, b) => a.px - b.px);

  const enforcedControls = [];
  for (const item of registryJson.items ?? []) {
    if (item.adoption?.mode !== 'enforced') continue;
    const matcher = BUILTIN_NATIVE_CONTROLS[item.name];
    if (!matcher) continue;
    enforcedControls.push({
      name: item.name,
      exportName: item.export,
      importPath: item.import,
      example: item.example,
      source: item.source,
      tag: matcher.tag,
      matchType: matcher.match,
      description: matcher.description,
    });
  }

  const catalog = {
    rootDir: resolvedRoot,
    sharedMotionTokens,
    allCssTokens,
    domains,
    domainTokens,
    scales: { spacing, fontSize, radius },
    registryItems: registryJson.items ?? [],
    enforcedControls,
  };
  catalogCache.set(resolvedRoot, catalog);
  return catalog;
}

export function clearTokenCatalogCache() {
  catalogCache.clear();
}

export function validateDomainTokenUsage(tokenName, relPath, catalog) {
  if (!tokenName.startsWith('--domain-')) return null;
  const owner = catalog.domainTokens.get(tokenName);
  if (!owner) {
    return `Undefined domain token "${tokenName}". Declare business-domain or campaign tokens in packages/design-system/domains/<domain>.json instead of inventing ad-hoc variables.`;
  }
  if (relPath && owner.scopes.length > 0 && !owner.scopes.some((pattern) => matchScopeGlob(relPath, pattern))) {
    return `Domain token "${tokenName}" belongs to "${owner.domain}" (${owner.file}) and cannot be used in "${relPath}". Allowed scopes: ${owner.scopes.join(', ')}.`;
  }
  return null;
}

function nearestEntries(entries, targetPx, limit = 2) {
  if (!entries.length) return [];
  const absPx = Math.abs(targetPx);
  const sorted = [...entries].sort((a, b) => {
    const diff = Math.abs(a.px - absPx) - Math.abs(b.px - absPx);
    return diff !== 0 ? diff : a.px - b.px;
  });
  const exact = sorted.find((entry) => entry.px === absPx);
  return exact ? [exact] : sorted.slice(0, limit);
}

export function suggestCssLength(family, rawValue, catalog) {
  const px = parsePxValue(rawValue);
  const entries = family === 'font-size'
    ? catalog.scales.fontSize
    : family === 'radius'
      ? catalog.scales.radius
      : catalog.scales.spacing;

  if (px === undefined || !entries.length) {
    if (family === 'font-size') return 'Use a typography token such as var(--motion-text-sm) (12px) or var(--motion-text-body) (14px).';
    if (family === 'radius') return 'Use a radius token such as var(--motion-radius-sm) (4px), var(--motion-radius-md) (6px), or var(--motion-radius-xl) (12px).';
    return 'Use a spacing token such as var(--motion-space-8) (8px), var(--motion-space-12) (12px), or var(--motion-space-16) (16px).';
  }

  const maxScalePx = entries.at(-1)?.px ?? 0;
  if (family === 'spacing' && Math.abs(px) > maxScalePx) {
    return `Value exceeds the spacing scale (max ${maxScalePx}px). Use calc(var(--motion-space-*) * N) or a scoped layout CSS custom property (e.g. --dock-clearance).`;
  }

  const sign = px < 0 ? 'calc(-1 * ' : '';
  const suffix = px < 0 ? ')' : '';
  const picks = nearestEntries(entries, px, 2)
    .map((entry) => `${sign}var(${entry.token})${suffix} (${entry.px}px)`);
  return `Use ${picks.join(' or ')}.`;
}

export function suggestTailwindArbitrary(utilityClass, catalog) {
  const parsed = parseTailwindArbitraryClass(utilityClass);
  if (!parsed) return 'Replace arbitrary Tailwind value with a theme utility defined in packages/design-system/studio/tokens.css.';

  const neg = parsed.negative ? '-' : '';
  const { prefix, value: inner, typeHint } = parsed;
  const px = parsePxValue(inner);

  if (prefix === 'text') {
    if (typeHint === 'length' || px !== undefined) {
      const picks = nearestEntries(
        TAILWIND_TEXT_MAP.map(([cls, value]) => ({ cls, px: value })),
        px ?? 14,
        2,
      ).map((entry) => `${entry.cls} (${entry.px}px)`);
      return `Use ${picks.join(' or ')} instead of ${utilityClass}.`;
    }
    return `Use a semantic text color utility (text-text-0, text-text-body, text-text-2, text-text-muted, text-accent, text-danger) instead of ${utilityClass}.`;
  }

  if (prefix === 'bg' || prefix === 'from' || prefix === 'to' || prefix === 'via') {
    return `Use a semantic surface utility (bg-bg-0, bg-surface, bg-raised, bg-bg-2, bg-hover, bg-accent) instead of ${utilityClass}.`;
  }

  if (prefix.startsWith('border') || prefix === 'outline' || prefix === 'ring') {
    if (px !== undefined) {
      return `Use a standard width utility (${prefix}, ${prefix}-2) instead of ${utilityClass}.`;
    }
    return `Use a semantic border utility (border-border, border-border-strong, border-hairline, border-accent) instead of ${utilityClass}.`;
  }

  if (prefix.startsWith('rounded')) {
    if (px !== undefined) {
      const picks = nearestEntries(
        TAILWIND_RADIUS_MAP.map(([cls, value]) => ({ cls: prefix === 'rounded' ? cls : cls.replace('rounded', prefix), px: value })),
        px,
        2,
      ).map((entry) => `${entry.cls} (${entry.px}px)`);
      return `Use ${picks.join(' or ')} instead of ${utilityClass}.`;
    }
    return `Use a radius scale utility (rounded-sm, rounded-lg, rounded-xl, rounded-2xl, rounded-full) instead of ${utilityClass}.`;
  }

  if (/^(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)$/.test(prefix)) {
    if (px !== undefined) {
      const picks = nearestEntries(
        TAILWIND_SPACING_STEPS.map((step) => ({ cls: `${neg}${prefix}-${step}`, px: step * 4 })),
        px,
        2,
      ).map((entry) => `${entry.cls} (${entry.px}px)`);
      return `Use ${picks.join(' or ')} instead of ${utilityClass}.`;
    }
    return `Use a spacing scale utility (${prefix}-1 through ${prefix}-12) instead of ${utilityClass}.`;
  }

  if (prefix === 'shadow') {
    return `Use a shared shadow utility (shadow-menu, shadow-popover) or var(--motion-shadow-sm/md/lg) instead of ${utilityClass}.`;
  }

  if (/^(?:w|h|min-w|max-w|min-h|max-h|size)$/.test(prefix) && px !== undefined) {
    const absPx = Math.abs(px);
    let picks;
    if (absPx > 64) {
      const low = Math.floor(absPx / 4);
      const high = Math.ceil(absPx / 4);
      const steps = low === high ? [low] : [low, high];
      picks = steps.map((step) => `${prefix}-${step} (${step * 4}px)`);
    } else {
      picks = nearestEntries(
        TAILWIND_SPACING_STEPS.map((step) => ({ cls: `${prefix}-${step}`, px: step * 4 })),
        absPx,
        2,
      ).map((entry) => `${entry.cls} (${entry.px}px)`);
    }
    const controlHint = /^(?:h|min-h|max-h|size)$/.test(prefix) && absPx >= 20 && absPx <= 44
      ? ' (or h-ctl-lg for 32px controls)'
      : '';
    return `Use ${picks.join(' or ')}${controlHint} instead of ${utilityClass}.`;
  }

  void catalog;
  return `Replace arbitrary utility ${utilityClass} with a standard Tailwind theme utility from packages/design-system/studio/tokens.css.`;
}

export function suggestColorTokens(target = 'css') {
  if (target === 'tailwind') {
    return 'Use existing semantic color utilities (bg-surface, bg-raised, bg-bg-2, text-text-0, text-text-body, text-text-muted, border-border, text-accent, text-danger). Do not add one-off page colors to packages/design-system/tokens.json; for isolated campaign/domain visuals, use a scoped overlay under packages/design-system/domains/.';
  }
  return 'Use existing semantic CSS tokens from packages/design-system/tokens.json (e.g. var(--motion-panel), var(--motion-raised), var(--motion-inset), var(--motion-text), var(--motion-muted), var(--motion-border), var(--motion-accent)). Do not add one-off page colors to core tokens.json; for isolated campaign/domain visuals, use a scoped overlay under packages/design-system/domains/.';
}
