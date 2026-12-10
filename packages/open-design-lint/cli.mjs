import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ESLint } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import postcss from 'postcss';
import stylelint from 'stylelint';
import { collectGitDiffScope, isDiagnosticInDiff, normalizeRelPath } from './git-diff.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SKIPPED_PATH = /(?:^|\/)(?:__tests__|tests|fixtures|__fixtures__|node_modules|dist|build|__mocks__)(?:\/|$)|(?:\.test[^/]*|\.spec|TestHarness|TestMocks)\.[jt]sx?$|\/(?:test-setup|ComponentInspector|componentInspector|tailwind-preset)\.[^/]+$/;

const IGNORED_CSS_FILES = new Set([
  'packages/design-system/tokens.css',
  'packages/design-system/studio/tokens.css',
  'packages/design-system/material.css',
  'studio/src/styles/theme.css',
  'studio/src/styles/palette-reset.css',
]);

export function isEslintUiTarget(relPath) {
  const file = normalizeRelPath(relPath);
  if (SKIPPED_PATH.test(file)) return false;
  if (!/\.(?:ts|tsx)$/.test(file) || file.endsWith('.d.ts')) return false;
  return file.startsWith('studio/src/') || file.startsWith('packages/open-design-ui/');
}

export function isStylelintUiTarget(relPath) {
  const file = normalizeRelPath(relPath);
  if (SKIPPED_PATH.test(file) || IGNORED_CSS_FILES.has(file)) return false;
  if (!file.endsWith('.css')) return false;
  return (
    file.startsWith('studio/src/')
    || file.startsWith('packages/open-design-ui/')
    || file.startsWith('web/')
    || file.startsWith('mcp-ui/')
  );
}

function walkUiFiles(rootDir, directories, predicate) {
  const results = [];
  function visit(relDir) {
    const absDir = path.join(rootDir, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (SKIPPED_PATH.test(rel)) continue;
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile() && predicate(rel)) results.push(rel);
    }
  }
  for (const dir of directories) visit(dir);
  return results.sort();
}

function cleanStylelintText(text, rule) {
  const suffix = ` (${rule})`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

const ESLINT_DISABLE_DIRECTIVE_RE = /^\s*eslint-disable(?:-next-line|-line)?\b/;
const ESLINT_INLINE_CONFIG_RE = /^\s*eslint\s+[\s\S]*?:/;
const STYLELINT_DISABLE_DIRECTIVE_RE = /^\s*stylelint-disable(?:-next-line|-line)?\b/;

/**
 * Extract real JS/TSX or CSS comments using `@typescript-eslint/parser` and `postcss` so that
 * JSX apostrophes (e.g. `<p>Don't</p>`), regex literals, and strings never fool the scanner,
 * while remaining completely unbypassable by `/* eslint-disable *\/` or `/* stylelint-disable *\/`.
 */
export function scanLintDisableDirectives(source, kind) {
  const hits = [];

  if (kind === 'css') {
    try {
      const root = postcss.parse(source);
      root.walkComments((comment) => {
        const match = comment.text.match(STYLELINT_DISABLE_DIRECTIVE_RE);
        if (!match) return;
        hits.push({
          line: comment.source?.start?.line ?? 1,
          endLine: comment.source?.end?.line ?? comment.source?.start?.line ?? 1,
          column: comment.source?.start?.column ?? 1,
          directive: match[0].trim(),
        });
      });
    } catch {
      // Syntax errors are already reported unconditionally by Stylelint (`CssSyntaxError`).
    }
    return hits;
  }

  try {
    const ast = tsParser.parse(source, {
      comment: true,
      loc: true,
      ecmaVersion: 'latest',
      sourceType: 'module',
      ecmaFeatures: { jsx: true },
    });
    for (const comment of ast.comments ?? []) {
      const disableMatch = comment.value.match(ESLINT_DISABLE_DIRECTIVE_RE);
      // Block-only inline ESLint rule config comments (`/* eslint rule: "warn" | [1] | "off" | 0 */`)
      // can silently downgrade errors to warnings or disable rules; plain `// eslint ...` line comments are prose.
      const configMatch = !disableMatch && comment.type === 'Block'
        ? comment.value.match(ESLINT_INLINE_CONFIG_RE)
        : null;
      const match = disableMatch ?? configMatch;
      if (!match) continue;
      hits.push({
        line: comment.loc?.start?.line ?? 1,
        endLine: comment.loc?.end?.line ?? comment.loc?.start?.line ?? 1,
        column: (comment.loc?.start?.column ?? 0) + 1,
        directive: configMatch ? comment.value.trim().replace(/\s+/g, ' ') : match[0].trim(),
      });
    }
  } catch {
    // Parse errors are already reported unconditionally by ESLint (`parse-error`).
  }

  return hits;
}

function escapeAnnotationData(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export async function runUiLint({
  rootDir = DEFAULT_ROOT,
  files = [],
  changed = false,
  base,
  head,
  all = false,
  fix = false,
  eslintConfigFile,
  stylelintConfigFile,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  let candidateFiles = [];
  let changedLinesByFile = null;
  let mode = 'files';

  if (all) {
    mode = 'all';
    candidateFiles = [
      ...walkUiFiles(resolvedRoot, ['studio/src', 'packages/open-design-ui'], isEslintUiTarget),
      ...walkUiFiles(resolvedRoot, ['studio/src', 'packages/open-design-ui', 'web', 'mcp-ui'], isStylelintUiTarget),
    ];
  } else if (base || changed) {
    mode = base ? `diff(${base}${head ? `..${head}` : ''})` : 'diff(HEAD)';
    const diff = collectGitDiffScope(resolvedRoot, { base, head, includeUntracked: !head });
    changedLinesByFile = diff.changedLinesByFile;
    if (files.length > 0) {
      const explicitSet = new Set(
        files.map((file) => normalizeRelPath(path.isAbsolute(file) ? path.relative(resolvedRoot, file) : file)),
      );
      candidateFiles = diff.changedFiles.filter((file) => explicitSet.has(file));
    } else {
      candidateFiles = diff.changedFiles;
    }
  } else if (files.length > 0) {
    mode = 'files';
    candidateFiles = files
      .map((file) => normalizeRelPath(path.isAbsolute(file) ? path.relative(resolvedRoot, file) : file))
      .sort();
  } else {
    // Default to --changed when invoked without arguments so local runs stay fast and diff-scoped.
    mode = 'diff(HEAD)';
    const diff = collectGitDiffScope(resolvedRoot, { includeUntracked: true });
    changedLinesByFile = diff.changedLinesByFile;
    candidateFiles = diff.changedFiles;
  }

  const existingFiles = candidateFiles.filter((rel) => existsSync(path.join(resolvedRoot, rel)));
  const eslintFiles = existingFiles.filter(isEslintUiTarget);
  const stylelintFiles = existingFiles.filter(isStylelintUiTarget);

  const findings = [];
  let skippedLegacyCount = 0;

  if (eslintFiles.length > 0) {
    const results = [];
    if (fix && changedLinesByFile) {
      // Scope ESLint autofixes strictly to changed lines so diff-only `--fix` never mutates untouched legacy code.
      for (const file of eslintFiles) {
        const changedLines = changedLinesByFile.get(file);
        const scopedEslint = new ESLint({
          cwd: resolvedRoot,
          fix: (msg) => isDiagnosticInDiff(changedLines, msg.line, msg.endLine),
          ...(eslintConfigFile ? { overrideConfigFile: eslintConfigFile } : {}),
        });
        const fileResults = await scopedEslint.lintFiles([path.join(resolvedRoot, file)]);
        await ESLint.outputFixes(fileResults);
        results.push(...fileResults);
      }
    } else {
      const eslint = new ESLint({
        cwd: resolvedRoot,
        fix,
        ...(eslintConfigFile ? { overrideConfigFile: eslintConfigFile } : {}),
      });
      const absPaths = eslintFiles.map((file) => path.join(resolvedRoot, file));
      const batchResults = await eslint.lintFiles(absPaths);
      if (fix) await ESLint.outputFixes(batchResults);
      results.push(...batchResults);
    }

    for (const result of results) {
      const rel = normalizeRelPath(path.relative(resolvedRoot, result.filePath));
      const changedLines = changedLinesByFile ? changedLinesByFile.get(rel) : 'all';
      for (const msg of result.messages) {
        if (!msg.ruleId && !msg.fatal) continue;
        const line = msg.line ?? 1;
        const endLine = msg.endLine ?? line;
        // Always surface fatal parse errors so broken files cannot silently skip linting.
        if (!msg.fatal && changedLinesByFile && !isDiagnosticInDiff(changedLines, line, endLine)) {
          skippedLegacyCount++;
          continue;
        }
        findings.push({
          file: rel,
          line,
          column: msg.column ?? 1,
          endLine,
          severity: msg.fatal || msg.severity === 2 ? 'error' : 'warning',
          rule: msg.ruleId ?? 'parse-error',
          engine: 'eslint',
          message: msg.message,
        });
      }
    }
  }

  if (stylelintFiles.length > 0) {
    const absPaths = stylelintFiles.map((file) => path.join(resolvedRoot, file));
    const { results } = await stylelint.lint({
      cwd: resolvedRoot,
      files: absPaths,
      allowEmptyInput: true,
      ...(stylelintConfigFile ? { configFile: stylelintConfigFile } : {}),
    });

    for (const result of results) {
      if (!result.source) continue;
      const rel = normalizeRelPath(path.relative(resolvedRoot, result.source));
      const changedLines = changedLinesByFile ? changedLinesByFile.get(rel) : 'all';
      const initialFindingsCount = findings.length;

      for (const parseError of result.parseErrors ?? []) {
        const line = parseError.line ?? 1;
        const endLine = parseError.endLine ?? line;
        findings.push({
          file: rel,
          line,
          column: parseError.column ?? 1,
          endLine,
          severity: 'error',
          rule: 'CssSyntaxError',
          engine: 'stylelint',
          message: parseError.text ?? parseError.reason ?? parseError.message ?? 'CSS parse error',
        });
      }

      for (const optionWarning of result.invalidOptionWarnings ?? []) {
        findings.push({
          file: rel,
          line: 1,
          column: 1,
          endLine: 1,
          severity: 'error',
          rule: 'stylelint-config-error',
          engine: 'stylelint',
          message: optionWarning.text ?? 'Invalid Stylelint configuration option',
        });
      }

      for (const warning of result.warnings ?? []) {
        const line = warning.line ?? 1;
        const endLine = warning.endLine ?? line;
        const isSyntaxError = warning.rule === 'CssSyntaxError';
        // Never hide CSS syntax errors behind diff-line filtering; an unclosed brace skips linting the rest of the file.
        if (!isSyntaxError && changedLinesByFile && !isDiagnosticInDiff(changedLines, line, endLine)) {
          skippedLegacyCount++;
          continue;
        }
        findings.push({
          file: rel,
          line,
          column: warning.column ?? 1,
          endLine,
          severity: isSyntaxError || warning.severity !== 'warning' ? 'error' : 'warning',
          rule: warning.rule,
          engine: 'stylelint',
          message: cleanStylelintText(warning.text, warning.rule),
        });
      }

      // Guard against Stylelint marking a file errored with no surfaced error diagnostic (when all errors were filtered or omitted).
      const hasFileError = findings.slice(initialFindingsCount).some((f) => f.severity === 'error');
      const hadErrorWarnings = (result.warnings ?? []).some((w) => w.severity !== 'warning');
      if (result.errored && !hasFileError && !hadErrorWarnings) {
        findings.push({
          file: rel,
          line: 1,
          column: 1,
          endLine: 1,
          severity: 'error',
          rule: 'CssSyntaxError',
          engine: 'stylelint',
          message: 'Stylelint failed to parse or lint this stylesheet cleanly.',
        });
      }
    }
  }

  // Block newly added/modified eslint-disable / stylelint-disable comments so Agents cannot silently bypass UI lint.
  for (const { files: targetFiles, kind, engine } of [
    { files: eslintFiles, kind: 'js', engine: 'eslint' },
    { files: stylelintFiles, kind: 'css', engine: 'stylelint' },
  ]) {
    for (const rel of targetFiles) {
      const changedLines = changedLinesByFile ? changedLinesByFile.get(rel) : 'all';
      const source = readFileSync(path.join(resolvedRoot, rel), 'utf8');
      for (const hit of scanLintDisableDirectives(source, kind)) {
        if (changedLinesByFile && !isDiagnosticInDiff(changedLines, hit.line, hit.endLine)) {
          skippedLegacyCount++;
          continue;
        }
        findings.push({
          file: rel,
          line: hit.line,
          column: hit.column,
          endLine: hit.endLine,
          severity: 'error',
          rule: 'odui/no-lint-disable',
          engine,
          message: `Lint suppression or inline rule-override directive "${hit.directive}" is not allowed in new UI code. Fix the underlying token or component issue instead of disabling or downgrading the rule (do not add page-specific tokens to packages/design-system/tokens.json).`,
        });
      }
    }
  }

  findings.sort((a, b) =>
    a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule));

  const errors = findings.filter((item) => item.severity === 'error');
  const warnings = findings.filter((item) => item.severity === 'warning');

  return {
    ok: errors.length === 0,
    mode,
    checkedFiles: {
      eslint: eslintFiles,
      stylelint: stylelintFiles,
      total: eslintFiles.length + stylelintFiles.length,
    },
    errorCount: errors.length,
    warningCount: warnings.length,
    skippedLegacyCount,
    findings,
  };
}

export function formatTextReport(report, { githubAnnotations = false } = {}) {
  const lines = [];

  if (report.checkedFiles.total === 0) {
    lines.push(`UI lint passed (${report.mode}): no UI files changed.`);
    return lines.join('\n');
  }

  for (const item of report.findings) {
    lines.push(`${item.file}:${item.line}:${item.column} [${item.rule}] (${item.severity})`);
    lines.push(`  ${item.message}`);
    if (githubAnnotations) {
      const level = item.severity === 'error' ? 'error' : 'warning';
      lines.push(`::${level} file=${item.file},line=${item.line},col=${item.column},title=${item.rule}::${escapeAnnotationData(item.message)}`);
    }
  }

  if (report.findings.length > 0) lines.push('');

  const legacyNote = report.skippedLegacyCount > 0
    ? ` (${report.skippedLegacyCount} legacy findings outside diff skipped)`
    : '';
  const status = report.ok ? 'UI lint passed' : 'UI lint failed';
  lines.push(
    `${status} (${report.mode}): ${report.errorCount} error(s), ${report.warningCount} warning(s) across ${report.checkedFiles.total} UI file(s)${legacyNote}.`,
  );
  if (!report.ok) {
    lines.push('Fix the reported lines and re-run: npm run lint:ui -- --changed');
  }
  return lines.join('\n');
}

export function formatMarkdownReport(report) {
  const lines = [
    '# UI lint report',
    '',
    `- Mode: \`${report.mode}\``,
    `- Checked UI files: ${report.checkedFiles.total} (${report.checkedFiles.eslint.length} TS/TSX, ${report.checkedFiles.stylelint.length} CSS)`,
    `- New errors: **${report.errorCount}**`,
    `- New warnings: **${report.warningCount}**`,
    `- Legacy findings outside diff skipped: ${report.skippedLegacyCount}`,
    '',
  ];

  if (report.findings.length === 0) {
    lines.push('No new UI style or component violations found.');
    return lines.join('\n');
  }

  lines.push('## Findings', '');
  const limit = 50;
  for (const item of report.findings.slice(0, limit)) {
    lines.push(`- \`${item.file}:${item.line}\` **\`${item.rule}\`** — ${item.message}`);
  }
  if (report.findings.length > limit) {
    lines.push(`- ...and ${report.findings.length - limit} more findings in \`report.json\`.`);
  }
  lines.push('', 'Run `npm run lint:ui -- --changed` locally to verify fixes.');
  return lines.join('\n');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      changed: { type: 'boolean', default: false },
      base: { type: 'string' },
      head: { type: 'string' },
      all: { type: 'boolean', default: false },
      fix: { type: 'boolean', default: false },
      format: { type: 'string', default: 'text' },
      out: { type: 'string' },
      'github-annotations': { type: 'boolean', default: process.env.GITHUB_ACTIONS === 'true' },
    },
  });

  const report = await runUiLint({
    files: positionals,
    changed: values.changed,
    base: values.base,
    head: values.head,
    all: values.all,
    fix: values.fix,
  });

  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(path.join(values.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(path.join(values.out, 'report.md'), `${formatMarkdownReport(report)}\n`);
  }

  if (values.format === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else if (values.format === 'markdown') {
    console.log(formatMarkdownReport(report));
  } else {
    console.log(formatTextReport(report, { githubAnnotations: values['github-annotations'] }));
  }

  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
