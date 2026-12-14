import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { Plugin } from 'vite';
import {
  hashMessageKey, I18N_EXTENSION_SOURCES, I18N_NAMESPACES, LEGACY_ZH_EXTRA_SOURCE_KEYS,
  LEGACY_ZH_REVERSE_FILES, NON_ENGLISH_LOCALES, type I18nNamespace, type Message, type NonEnglishLocale,
} from '../../../../studio/src/i18n/manifest.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const prefix = 'virtual:openmotion-i18n/';
type Dictionary = Record<string, Message>;

// Include literal keys in lazy panes and context variants, plus complete feature
// tables for dynamic keys (publish steps, model labels and server messages).
function workspaceKeys(watch: (file: string) => void) {
  const keys = new Set<string>(LEGACY_ZH_EXTRA_SOURCE_KEYS);
  for (const file of globSync('studio/src/{super-agent,motion/game}/**/*.{ts,tsx}', { cwd: root })) {
    if (file.includes('.test.')) continue;
    const path = resolve(root, file);
    watch(path);
    const source = ts.createSourceFile(file, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (ts.isStringLiteralLike(node)) keys.add(node.text);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return keys;
}

export function gameLocalePlugin(): Plugin {
  const cache = new Map<NonEnglishLocale, Map<I18nNamespace, Dictionary>>();
  let keys: Set<string> | undefined;
  function reset() {
    cache.clear();
    keys = undefined;
  }

  function dictionaries(locale: NonEnglishLocale, watch: (file: string) => void) {
    const cached = cache.get(locale);
    if (cached) return cached;
    keys ??= workspaceKeys(watch);
    const messages = new Map<I18nNamespace, Dictionary>(I18N_NAMESPACES.map(ns => [ns, {}]));
    const owners = new Map<string, I18nNamespace>();
    const merged: Dictionary = {};
    function add(path: string, namespace: I18nNamespace, multi = false) {
      const file = resolve(root, path);
      watch(file);
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const entries: Dictionary = multi ? raw[locale] ?? {} : raw;
      const whole = ['game', 'super-agent', 'settings', 'assets'].includes(namespace)
        || path.includes('/game-') || LEGACY_ZH_REVERSE_FILES.some(name => name === path);
      for (const [key, value] of Object.entries(entries)) {
        merged[key] = value;
        if (whole || keys!.has(key) || keys!.has(key.replace(/ \([^)]+\)$/, ''))) {
          const previous = owners.get(key);
          owners.set(key, previous && previous !== namespace ? 'core' : namespace);
        }
      }
    }
    add(`studio/src/i18n/${locale}.json`, 'core');
    for (const source of I18N_EXTENSION_SOURCES) {
      if (source.kind === 'multi-locale-json') add(source.path, source.namespace, true);
      else if (source.kind === 'per-locale-dir') add(`${source.dir}/${locale}.json`, source.namespace);
      else add(locale === 'zh-CN' ? source.zhPath : source.othersPath, source.namespace, locale !== 'zh-CN');
    }
    for (const [key, ns] of owners) messages.get(ns)![key] = merged[key];
    cache.set(locale, messages);
    return messages;
  }

  return {
    name: 'game:locale-chunks',
    buildStart: reset,
    watchChange: reset,
    resolveId(id) {
      if (id === 'virtual:game/messages' || id === 'virtual:game/manifest') {
        return resolve(root, 'studio/src/i18n', id.slice('virtual:game/'.length) + '.ts');
      }
      if (id.startsWith(prefix)) return '\0' + id;
    },
    load(id) {
      if (!id.startsWith('\0' + prefix)) return;
      const watch = (file: string) => this.addWatchFile(file);
      const spec = id.slice(prefix.length + 1);
      if (spec === 'meta') {
        const zh: Dictionary = Object.assign({}, ...dictionaries('zh-CN', watch).values());
        const hashes = Object.keys(zh).map(hashMessageKey).sort((a, b) => a - b);
        if (new Set(hashes).size !== hashes.length) this.error('Game message hash collision');
        const deltas = hashes.map((hash, index) => hash - (hashes[index - 1] ?? 0));
        const reverse: Record<string, string> = {};
        const legacy: Set<string> = new Set(LEGACY_ZH_EXTRA_SOURCE_KEYS);
        for (const file of LEGACY_ZH_REVERSE_FILES) {
          const entries = JSON.parse(readFileSync(resolve(root, file), 'utf8'))['zh-CN'];
          for (const key of Object.keys(entries ?? {})) legacy.add(key);
        }
        for (const key of legacy) {
          const value = zh[key];
          for (const text of typeof value === 'string' ? [value] : Object.values(value ?? {})) {
            if (text && text !== key) reverse[text] = key;
          }
        }
        return `export const knownMessageDeltas = ${JSON.stringify(deltas)}; export const legacyZhReverse = ${JSON.stringify(reverse)};`;
      }
      const [, tag, name] = spec.split('/');
      const locale = NON_ENGLISH_LOCALES.find(value => value === tag);
      const namespace = I18N_NAMESPACES.find(value => value === name);
      if (!locale || !namespace) this.error('Unknown Game locale chunk');
      return 'export default ' + JSON.stringify(dictionaries(locale, watch).get(namespace));
    },
  };
}
