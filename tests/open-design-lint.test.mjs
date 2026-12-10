import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import stylelint from 'stylelint';
import { clearTokenCatalogCache } from '../packages/open-design-lint/token-catalog.mjs';
import { isDiagnosticInDiff, parseUnifiedDiff } from '../packages/open-design-lint/git-diff.mjs';
import { formatMarkdownReport, formatTextReport, runUiLint, scanLintDisableDirectives } from '../packages/open-design-lint/cli.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function createTempRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'open-design-lint-test-'));
  t.after(() => {
    clearTokenCatalogCache();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const rel of [
    'packages/design-system/tokens.json',
    'packages/design-system/tokens.css',
    'packages/design-system/material.css',
    'packages/design-system/tailwind.css',
    'packages/design-system/studio/tokens.css',
    'packages/design-system/studio/palette-reset.css',
    'packages/design-system/studio/theme.css',
    'packages/open-design-ui/registry.json',
    'studio/src/styles/studio.css',
    'studio/src/styles/components.css',
    'studio/src/styles/theme.css',
    'studio/src/styles/palette-reset.css',
  ]) {
    const dest = path.join(dir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(path.join(REPO_ROOT, rel), dest);
  }
  return dir;
}

test('parseUnifiedDiff tracks added/modified lines and ignores pure deletion hunks', () => {
  const diff = [
    'diff --git a/studio/src/A.tsx b/studio/src/A.tsx',
    '--- a/studio/src/A.tsx',
    '+++ b/studio/src/A.tsx',
    '@@ -4,2 +4,0 @@',
    '-old1',
    '-old2',
    '@@ -10 +8,3 @@',
    '+new8',
    '+new9',
    '+new10',
    '@@ -25 +26 @@',
    '+single26',
  ].join('\n');

  const parsed = parseUnifiedDiff(diff);
  const lines = parsed.get('studio/src/A.tsx');
  assert.deepEqual([...lines].sort((a, b) => a - b), [8, 9, 10, 26]);
  assert.equal(isDiagnosticInDiff(lines, 7, 7), false);
  assert.equal(isDiagnosticInDiff(lines, 7, 8), true);
  assert.equal(isDiagnosticInDiff(lines, 26, 26), true);
  assert.equal(isDiagnosticInDiff('all', 999, 999), true);
});

test('ESLint rules catch UI drift with token hints and allow valid patterns', async () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const [bad] = await eslint.lintText(
    `
import { Button } from '../components/ui/Button';
export function Bad({ pct }: { pct: number }) {
  return (
    <div
      className="p-[13px] text-[13px] bg-[#123456] p-2 p-4 flex flex"
      style={{ padding: 13, color: '#fff', width: \`\${pct}%\` }}
    >
      <button onClick={() => {}}>Legacy</button>
      <input type="range" />
      <input type="file" />
      <svg><path fill="#ff0000" /></svg>
    </div>
  );
}
`,
    { filePath: path.join(REPO_ROOT, 'studio/src/motion/BadDemo.tsx') },
  );

  const rules = new Set(bad.messages.map((m) => m.ruleId));
  assert.ok(rules.has('odui/component-import-boundary'));
  assert.ok(rules.has('odui/no-raw-color'));
  assert.ok(rules.has('odui/no-arbitrary-tw'));
  assert.ok(rules.has('odui/no-static-inline-style'));
  assert.ok(rules.has('odui/no-native-control'));
  assert.ok(rules.has('better-tailwindcss/no-conflicting-classes'));
  assert.ok(rules.has('better-tailwindcss/no-duplicate-classes'));

  // Dynamic inline width, <input type="file">, and <svg> artwork should not trigger errors.
  assert.equal(bad.messages.some((m) => m.message.includes('width')), false);
  assert.equal(bad.messages.some((m) => m.message.includes('file')), false);
  assert.equal(bad.messages.some((m) => m.message.includes('#ff0000')), false);

  // Actionable token hints should appear in messages.
  assert.ok(bad.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('p-3 (12px)')));
  assert.ok(bad.messages.some((m) => m.ruleId === 'odui/no-native-control' && m.message.includes('open-design-ui/button')));

  const [good] = await eslint.lintText(
    `
import { Button } from 'open-design-ui/button';
export function Good({ width }: { width: number }) {
  return (
    <div
      className="flex gap-2 p-3 text-xs rounded-lg bg-surface text-text-body grid-cols-[1fr_auto] h-(--motion-control)"
      style={{ width: \`\${width}px\`, padding: 0 }}
    >
      <Button type="button" variant="primary" onClick={() => {}}>Save</Button>
    </div>
  );
}
`,
    { filePath: path.join(REPO_ROOT, 'studio/src/motion/GoodDemo.tsx') },
  );
  assert.deepEqual(good.messages, []);
});

test('Stylelint rules enforce tokens, !important, lengths, and canonical color-mix without duplicates', async () => {
  const res = await stylelint.lint({
    cwd: REPO_ROOT,
    codeFilename: path.join(REPO_ROOT, 'studio/src/motion/StyleDemo.css'),
    code: `
.bad {
  color: #123456;
  background-color: rgba(0, 0, 0, 0.5);
  border: 1px solid rgba(255, 255, 255, 0.2);
  padding: 13px 0;
  border-radius: 8px;
  font-size: 13px;
  background: color-mix(in srgb, var(--motion-accent) 17%, transparent);
  color: var(--motion-nonexistent);
  display: block !important;
  --motion-panel: #fff;
}
.good {
  color: var(--motion-text);
  background: color-mix(in srgb, var(--motion-text) 10%, transparent);
  padding: var(--motion-space-12) 0;
  border-radius: var(--motion-radius-md);
  font-size: var(--motion-text-md);
  border: 1px solid var(--motion-border);
}
`,
  });

  const warnings = res.results[0].warnings;
  const byLine = new Map();
  for (const w of warnings) {
    byLine.set(w.line, [...(byLine.get(w.line) ?? []), w]);
  }

  // Every bad line reports its own clear error, with zero duplicate color errors on lines 3-5.
  assert.equal(byLine.get(3)?.length, 1);
  assert.equal(byLine.get(3)?.[0].rule, 'scale-unlimited/declaration-strict-value');
  assert.equal(byLine.get(4)?.length, 1);
  assert.equal(byLine.get(4)?.[0].rule, 'odui/no-raw-color');
  assert.equal(byLine.get(5)?.length, 1);
  assert.equal(byLine.get(5)?.[0].rule, 'odui/no-raw-color');
  assert.ok(byLine.get(6)?.some((w) => w.rule === 'odui/no-raw-length' && w.text.includes('var(--motion-space-12)')));
  assert.ok(byLine.get(7)?.some((w) => w.rule === 'odui/no-raw-length' && w.text.includes('var(--motion-radius-md)')));
  assert.ok(byLine.get(8)?.some((w) => w.rule === 'odui/no-raw-length' && w.text.includes('var(--motion-text-md)')));
  assert.ok(byLine.get(9)?.some((w) => w.rule === 'odui/no-arbitrary-color-mix' && w.text.includes('17%')));
  assert.ok(byLine.get(10)?.some((w) => w.rule === 'odui/valid-design-token' && w.text.includes('--motion-nonexistent')));
  assert.ok(byLine.get(11)?.some((w) => w.rule === 'declaration-no-important'));
  assert.ok(byLine.get(12)?.some((w) => w.rule === 'odui/valid-design-token' && w.text.includes('--motion-panel')));

  // Lines 14-21 (.good including canonical 10% color-mix) must produce zero warnings.
  for (let line = 14; line <= 21; line++) {
    assert.equal(byLine.has(line), false, `Unexpected warning on valid CSS line ${line}: ${JSON.stringify(byLine.get(line))}`);
  }
});

test('open-design-ui registry and business-domain token overlays work dynamically', async (t) => {
  const dir = createTempRepo(t);
  const registryPath = path.join(dir, 'packages/open-design-ui/registry.json');
  writeFileSync(
    registryPath,
    JSON.stringify({
      name: 'open-design-ui',
      items: [
        {
          name: 'select',
          export: 'Select',
          import: 'open-design-ui/select',
          example: '<Select value={v} onChange={setV} />',
          source: 'packages/open-design-ui/select.tsx',
          adoption: { mode: 'enforced' },
        },
      ],
    }),
  );

  mkdirSync(path.join(dir, 'packages/design-system/domains'), { recursive: true });
  writeFileSync(
    path.join(dir, 'packages/design-system/domains/arcade.json'),
    JSON.stringify({
      domain: 'arcade',
      prefix: '--domain-arcade-',
      scopes: ['studio/src/campaigns/arcade/*'],
      tokens: { neon: '#7353ff' },
    }),
  );

  clearTokenCatalogCache();

  // Stylelint allows --domain-arcade-neon inside its declared scope and rejects it outside.
  const styleCfg = (await import('../stylelint.config.mjs')).default;
  const scopedConfig = {
    ...styleCfg,
    rules: {
      ...styleCfg.rules,
      'odui/no-raw-length': [true, { rootDir: dir }],
      'odui/valid-design-token': [true, { rootDir: dir }],
    },
  };

  const inScope = await stylelint.lint({
    cwd: dir,
    config: scopedConfig,
    codeFilename: path.join(dir, 'studio/src/campaigns/arcade/Hero.css'),
    code: '.hero { color: var(--domain-arcade-neon); }\n',
  });
  assert.deepEqual(inScope.results[0].warnings, []);

  const outOfScope = await stylelint.lint({
    cwd: dir,
    config: scopedConfig,
    codeFilename: path.join(dir, 'studio/src/motion/Settings.css'),
    code: '.settings { color: var(--domain-arcade-neon); }\n',
  });
  assert.equal(outOfScope.results[0].warnings.length, 1);
  assert.equal(outOfScope.results[0].warnings[0].rule, 'odui/valid-design-token');
  assert.match(outOfScope.results[0].warnings[0].text, /cannot be used/);

  // ESLint automatically enforces <select> once registered in open-design-ui/registry.json.
  const { oduiEslintPlugin } = await import('../packages/open-design-lint/eslint-plugin.mjs');
  const tsParser = (await import('@typescript-eslint/parser')).default;
  const eslint = new ESLint({
    cwd: dir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.tsx'],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        plugins: { odui: oduiEslintPlugin },
        settings: { odui: { rootDir: dir } },
        rules: {
          'odui/no-native-control': 'error',
          'odui/no-arbitrary-tw': 'error',
        },
      },
    ],
  });

  const [res] = await eslint.lintText(
    `export const View = () => <div className="bg-[var(--domain-arcade-neon)]"><select /></div>;\n`,
    { filePath: path.join(dir, 'studio/src/motion/Other.tsx') },
  );
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-native-control' && m.message.includes('open-design-ui/select')));
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('cannot be used')));
});

test('runUiLint enforces new lines only and ignores legacy debt outside the diff', async (t) => {
  const dir = createTempRepo(t);
  mkdirSync(path.join(dir, 'studio/src/motion'), { recursive: true });
  const cssFile = path.join(dir, 'studio/src/motion/Legacy.css');
  writeFileSync(
    cssFile,
    [
      '.legacy-one {',
      '  color: #111111;',
      '  padding: 13px;',
      '}',
      '',
      '.legacy-two {',
      '  margin: 7px;',
      '}',
      '',
    ].join('\n'),
  );

  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial legacy baseline']);

  // Append a new clean rule — untouched legacy lines must be skipped.
  writeFileSync(
    cssFile,
    [
      '.legacy-one {',
      '  color: #111111;',
      '  padding: 13px;',
      '}',
      '',
      '.legacy-two {',
      '  margin: 7px;',
      '}',
      '',
      '.new-clean {',
      '  padding: var(--motion-space-12);',
      '}',
      '',
    ].join('\n'),
  );

  const cleanReport = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.errorCount, 0);
  assert.equal(cleanReport.skippedLegacyCount, 3);

  // Now introduce one new violation on a changed line — only that line must fail.
  writeFileSync(
    cssFile,
    [
      '.legacy-one {',
      '  color: #111111;',
      '  padding: 13px;',
      '}',
      '',
      '.legacy-two {',
      '  margin: 7px;',
      '}',
      '',
      '.new-dirty {',
      '  padding: 15px !important;',
      '}',
      '',
    ].join('\n'),
  );

  const dirtyReport = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(dirtyReport.ok, false);
  assert.equal(dirtyReport.errorCount, 2);
  assert.equal(dirtyReport.skippedLegacyCount, 3);
  assert.ok(dirtyReport.findings.every((f) => f.line === 11));
  assert.match(formatTextReport(dirtyReport, { githubAnnotations: true }), /::error file=studio\/src\/motion\/Legacy\.css,line=11/);
  assert.match(formatMarkdownReport(dirtyReport), /Legacy findings outside diff skipped: 3/);
});

test('regression: nested color-mix stays linear-time and catches depth-2 off-scale opacity + hex/named colors in CSS functions and shorthands', async () => {
  const start = performance.now();
  const res = await stylelint.lint({
    cwd: REPO_ROOT,
    codeFilename: path.join(REPO_ROOT, 'studio/src/motion/NestedColorMix.css'),
    code: `
.nested-mix {
  background: color-mix(in srgb, var(--creation-very-long-local-token-name, var(--motion-accent)) 13%, var(--motion-bg));
  color: light-dark(#202124, #eeeef2);
  background-color: color-mix(in srgb, #123456 10%, transparent);
  color: var(--motion-text, red);
  background: white;
  border: 1px solid red;
}
`,
  });
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 2000, `Expected linear-time Stylelint check, took ${elapsedMs}ms`);

  const byLine = new Map();
  for (const w of res.results[0].warnings) {
    byLine.set(w.line, [...(byLine.get(w.line) ?? []), w]);
  }
  assert.ok(byLine.get(3)?.some((w) => w.rule === 'odui/no-arbitrary-color-mix' && w.text.includes('13%')));
  assert.ok(byLine.get(4)?.some((w) => w.rule === 'odui/no-raw-color'));
  assert.ok(byLine.get(5)?.some((w) => w.rule === 'odui/no-raw-color'));
  assert.ok(byLine.get(6)?.some((w) => w.rule === 'odui/no-raw-color'));
  assert.ok(byLine.get(7)?.some((w) => w.rule === 'odui/no-raw-color'));
  assert.ok(byLine.get(8)?.some((w) => w.rule === 'odui/no-raw-color'));
});

test('regression: Tailwind v4 modifiers/hints, standalone nested cn(), 0px inline combo, and multi-line legacy button edits', async (t) => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const [tw] = await eslint.lintText(
    `
const helper = cn('bg-[#123456]/50 text-[length:13px] text-[color:#ff0000] p-[13px]! text-[13px]/5 bg-(--domain-nope-x)/50', cn('m-[13px]'));
export const Demo = () => (
  <div className={helper} style={{ padding: '0px var(--motion-space-12)' }} />
);
`,
    { filePath: path.join(REPO_ROOT, 'studio/src/motion/TwV4Edge.tsx') },
  );

  // Every Tailwind v4 variant/modifier/type-hint bypass must be caught cleanly.
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('bg-[#123456]/50')));
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('text-[color:#ff0000]')));
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('text-[length:13px]')));
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('p-[13px]!')));
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('text-[13px]/5')));
  assert.ok(tw.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('--domain-nope-x')));
  // Nested cn('m-[13px]') must only report once.
  assert.equal(tw.messages.filter((m) => m.message.includes('m-[13px]')).length, 1);
  // `padding: '0px var(--motion-space-12)'` must NOT trigger `odui/no-static-inline-style`.
  assert.equal(tw.messages.some((m) => m.ruleId === 'odui/no-static-inline-style'), false);

  // Diff-only git tests: (a) editing onClick on a multi-line legacy <button> must not fail,
  // (b) parse errors must never be swallowed, (c) merge-base prevents false positives when main advances,
  // (d) diff.noprefix=true does not break diff parsing, (e) --fix only touches changed lines.
  const dir = createTempRepo(t);
  mkdirSync(path.join(dir, 'studio/src/motion'), { recursive: true });
  const tsxFile = path.join(dir, 'studio/src/motion/LegacyBtn.tsx');
  writeFileSync(
    tsxFile,
    [
      'export function LegacyBtn({ onClick }: { onClick: () => void }) {',
      '  return (',
      '    <button',
      '      type="button"',
      '      className="flex flex"',
      '      onClick={onClick}',
      '    >',
      '      Click',
      '    </button>',
      '  );',
      '}',
      '',
    ].join('\n'),
  );

  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'diff.noprefix', 'true']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);

  // Branch off main, then advance main with an unrelated file containing legacy debt.
  git(['checkout', '-q', '-b', 'feature']);
  git(['checkout', '-q', 'main']);
  writeFileSync(path.join(dir, 'studio/src/motion/UpstreamOnly.css'), '.up { color: #ff0000; }\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Advance main']);
  git(['checkout', '-q', 'feature']);

  // Edit ONLY the onClick line on the multi-line legacy <button> and add a duplicate class on a new span.
  writeFileSync(
    tsxFile,
    [
      'export function LegacyBtn({ onClick }: { onClick: () => void }) {',
      '  return (',
      '    <button',
      '      type="button"',
      '      className="flex flex"',
      '      onClick={() => onClick()}',
      '    >',
      '      Click',
      '    </button>',
      '  );',
      '}',
      '',
    ].join('\n'),
  );

  const attrEditReport = await runUiLint({
    rootDir: dir,
    base: 'main',
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(attrEditReport.ok, true, `Unexpected findings: ${JSON.stringify(attrEditReport.findings)}`);
  assert.equal(attrEditReport.checkedFiles.stylelint.length, 0);

  // `--fix` in diff-only mode must autofix the changed line (`gap-2 gap-2` -> `gap-2`)
  // while NEVER rewriting untouched legacy line 5 (`flex flex`).
  writeFileSync(
    tsxFile,
    [
      'export function LegacyBtn({ onClick }: { onClick: () => void }) {',
      '  return (',
      '    <button',
      '      type="button"',
      '      className="flex flex"',
      '      onClick={() => onClick()}',
      '    >',
      '      <span className="gap-2 gap-2">Click</span>',
      '    </button>',
      '  );',
      '}',
      '',
    ].join('\n'),
  );
  await runUiLint({
    rootDir: dir,
    changed: true,
    fix: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  const afterFix = (await import('node:fs')).readFileSync(tsxFile, 'utf8');
  assert.match(afterFix, /className="flex flex"/);
  assert.match(afterFix, /<span className="gap-2\s*">Click<\/span>/);

  // Fatal syntax error in a modified TSX file must fail, never silently pass.
  writeFileSync(tsxFile, 'export function Broken( { return <div />; }\n');
  const parseErrReport = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(parseErrReport.ok, false);
  assert.ok(parseErrReport.findings.some((f) => f.rule === 'parse-error'));
});

test('odui/no-lint-disable blocks new eslint-disable and stylelint-disable directives without false positives', async (t) => {
  // Parser-backed scanner handles JSX apostrophes and string literals accurately.
  const jsHits = scanLintDisableDirectives(
    [
      'export function Demo() {',
      '  const msg = "eslint-disable-next-line should be ignored in strings";',
      '  return <p>Don\'t miss comments after apostrophes</p>;',
      '}',
      '/* eslint-disable */',
      '// eslint-disable-next-line odui/no-raw-color',
      '/* eslint odui/no-raw-color: "off" */',
      '/* eslint odui/no-raw-color: "warn" */',
      '/* eslint odui/no-raw-color: [1] */',
      '/* eslint better-tailwindcss/no-duplicate-classes: "error", odui/no-raw-color: "warn" */',
      '// eslint rule note: plain line comment should not trigger',
    ].join('\n'),
    'js',
  );
  assert.deepEqual(jsHits.map((h) => h.line), [5, 6, 7, 8, 9, 10]);

  const cssHits = scanLintDisableDirectives(
    [
      '.a { content: "stylelint-disable"; }',
      '/* stylelint-disable */',
      '/* stylelint-disable-next-line odui/no-raw-length */',
      '.b { padding: 10px; /* stylelint-disable-line */ }',
    ].join('\n'),
    'css',
  );
  assert.deepEqual(cssHits.map((h) => h.line), [2, 3, 4]);

  // End-to-end diff-only test: untouched legacy disable comment is skipped; newly added disable comment fails CI.
  const dir = createTempRepo(t);
  mkdirSync(path.join(dir, 'studio/src/motion'), { recursive: true });
  const tsxFile = path.join(dir, 'studio/src/motion/DisableTest.tsx');
  const cssFile = path.join(dir, 'studio/src/motion/DisableTest.css');

  writeFileSync(
    tsxFile,
    [
      'export function Legacy() {',
      '  // eslint-disable-next-line odui/no-raw-color',
      '  return <div style={{ color: "#111" }}>Don\'t touch</div>;',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    cssFile,
    [
      '/* stylelint-disable-next-line odui/no-raw-length */',
      '.legacy { padding: 13px; }',
      '',
    ].join('\n'),
  );

  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Baseline with legacy disable']);

  // Add new disable directives in both TSX and CSS — must fail via odui/no-lint-disable while skipping legacy disables.
  writeFileSync(
    tsxFile,
    [
      'export function Legacy() {',
      '  // eslint-disable-next-line odui/no-raw-color',
      '  return <div style={{ color: "#111" }}>Don\'t touch</div>;',
      '}',
      'export function Sneaky() {',
      '  /* eslint-disable odui/no-raw-color */',
      '  return <div style={{ color: "#222" }} />;',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    cssFile,
    [
      '/* stylelint-disable-next-line odui/no-raw-length */',
      '.legacy { padding: 13px; }',
      '/* stylelint-disable-next-line odui/no-raw-length */',
      '.sneaky { padding: 15px; }',
      '',
    ].join('\n'),
  );

  const report = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(report.ok, false);
  const disableFindings = report.findings.filter((f) => f.rule === 'odui/no-lint-disable');
  assert.equal(disableFindings.length, 2);
  assert.deepEqual(
    disableFindings.map((f) => `${f.file}:${f.line}`),
    ['studio/src/motion/DisableTest.css:3', 'studio/src/motion/DisableTest.tsx:6'],
  );
  assert.equal(report.skippedLegacyCount, 2);
});

test('regression: named colors in inline shorthands/fallbacks and arbitrary sizing/border-width utilities are caught', async () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const [res] = await eslint.lintText(
    `
export function ReviewFixes() {
  return (
    <>
      <div
        className="bg-[var(--x,red)] w-[13px] h-[38px] min-w-[20px] max-w-[340px] min-h-[30px] max-h-[42px] size-[18px] border-[1.5px] outline-[2px] ring-[3px]"
        style={{ border: '1px solid white', outline: '1px solid red', color: 'var(--x, red)' }}
      />
      <section className="max-w-[min(420px,calc(100vw-48px))] max-h-[40vh]" />
    </>
  );
}
`,
    { filePath: path.join(REPO_ROOT, 'studio/src/motion/ReviewFixes.tsx') },
  );

  // Named colors in inline shorthands and fallbacks.
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('bg-[var(--x,red)]')));
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('border: 1px solid white')));
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('outline: 1px solid red')));
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('color: var(--x, red)')));

  // Arbitrary sizing and border/outline/ring width utilities.
  for (const token of ['w-[13px]', 'h-[38px]', 'min-w-[20px]', 'max-w-[340px]', 'min-h-[30px]', 'max-h-[42px]', 'size-[18px]', 'border-[1.5px]', 'outline-[2px]', 'ring-[3px]']) {
    assert.ok(
      res.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes(token)),
      `Expected odui/no-arbitrary-tw to report ${token}`,
    );
  }
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('h-9 (36px) or h-10 (40px)')));
  assert.ok(res.messages.some((m) => m.ruleId === 'odui/no-arbitrary-tw' && m.message.includes('max-w-85 (340px)')));

  // Responsive viewport/calc container sizing stays allowed.
  assert.equal(res.messages.some((m) => m.message.includes('min(420px')), false);
  assert.equal(res.messages.some((m) => m.message.includes('40vh')), false);
});

test('regression: CSS syntax errors fail unconditionally, pure file renames skip legacy debt, and inline gradient/image colors are caught', async (t) => {
  // 1. Inline gradient/borderImage/textDecoration colors are caught while url(...) stays allowed.
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const [grad] = await eslint.lintText(
    `
export function Gradients() {
  return (
    <>
      <div
        style={{
          backgroundImage: 'linear-gradient(rgba(255,255,255,.12), transparent)',
          borderImageSource: 'linear-gradient(#111, #222)',
          borderImage: 'linear-gradient(red, blue) 1',
          textDecoration: 'underline red',
        }}
      />
      <div style={{ backgroundImage: 'url(https://cdn.example.com/white-hero#abc)' }} />
    </>
  );
}
`,
    { filePath: path.join(REPO_ROOT, 'studio/src/motion/Gradients.tsx') },
  );
  assert.ok(grad.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('backgroundImage')));
  assert.ok(grad.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('borderImageSource')));
  assert.ok(grad.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('borderImage:')));
  assert.ok(grad.messages.some((m) => m.ruleId === 'odui/no-raw-color' && m.message.includes('textDecoration')));
  assert.equal(grad.messages.some((m) => m.message.includes('cdn.example.com')), false);

  // 2. Pure git mv of a legacy dirty CSS file reports 0 new errors, while an edited line in a renamed file is caught.
  const dir = createTempRepo(t);
  mkdirSync(path.join(dir, 'studio/src/motion'), { recursive: true });
  const oldCss = path.join(dir, 'studio/src/motion/OldLegacy.css');
  const movedCss = path.join(dir, 'studio/src/motion/MovedLegacy.css');
  const legacyContent = ['.legacy {', '  color: #111111;', '  padding: 13px;', '}', ''].join('\n');
  writeFileSync(oldCss, legacyContent);

  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Baseline legacy stylesheet']);

  git(['mv', 'studio/src/motion/OldLegacy.css', 'studio/src/motion/MovedLegacy.css']);
  const pureRenameReport = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(pureRenameReport.ok, true, `Pure rename should not fail: ${JSON.stringify(pureRenameReport.findings)}`);
  assert.equal(pureRenameReport.checkedFiles.stylelint.length, 0);

  // 3. Broken CSS syntax in a modified stylesheet fails unconditionally (never passes silently).
  writeFileSync(movedCss, `${legacyContent}\n.broken { color:\n`);
  const syntaxReport = await runUiLint({
    rootDir: dir,
    changed: true,
    eslintConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
    stylelintConfigFile: path.join(REPO_ROOT, 'stylelint.config.mjs'),
  });
  assert.equal(syntaxReport.ok, false);
  assert.ok(syntaxReport.findings.some((f) => f.rule === 'CssSyntaxError'));
});
