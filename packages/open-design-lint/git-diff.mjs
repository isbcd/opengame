import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

export const normalizeRelPath = (filePath) => filePath.split(path.sep).join('/').replace(/^\.\//, '');

const SAFE_GIT_CONFIG = [
  '-c', 'core.quotepath=false',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.renames=true',
];

/**
 * Parse `git diff -U0 --no-renames` output into exact 1-based changed line numbers per file.
 * Returns a Map<relativePath, Set<number>> for modified/added lines.
 */
export function parseUnifiedDiff(diffText) {
  const changedLinesByFile = new Map();
  let currentFile = null;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length).trim();
      if (!changedLinesByFile.has(currentFile)) {
        changedLinesByFile.set(currentFile, new Set());
      }
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }
    if (!currentFile || !line.startsWith('@@ ')) continue;

    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!hunk) continue;

    const start = Number.parseInt(hunk[1], 10);
    const count = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
    if (count === 0) continue;

    const lines = changedLinesByFile.get(currentFile);
    for (let lineNo = start; lineNo < start + count; lineNo++) {
      lines.add(lineNo);
    }
  }

  return changedLinesByFile;
}

function runGit(rootDir, args) {
  return execFileSync('git', [...SAFE_GIT_CONFIG, ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function resolveMergeBase(rootDir, base, target = 'HEAD') {
  const result = spawnSync('git', [...SAFE_GIT_CONFIG, 'merge-base', base, target], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (result.status === 0) {
    const sha = result.stdout.trim();
    if (sha) return sha;
  }
  return base;
}

function parseNullDelimited(output) {
  return output.split('\0').map((item) => item.trim()).filter(Boolean).map(normalizeRelPath);
}

/**
 * Collect diff scope for incremental ("new code only") linting.
 * - With `base` and `head`: compares `base..head` (exact PR commit range in CI).
 * - With `base` and no `head`: compares working tree against `merge-base(base, HEAD)` + untracked files,
 *   so advancing `origin/main` never produces inverted false positives on untouched files.
 * - Without `base` (`--changed`): compares working tree against `HEAD` + untracked files.
 */
export function collectGitDiffScope(rootDir, { base, head, includeUntracked = true } = {}) {
  const diffRange = base
    ? (head ? [base, head] : [resolveMergeBase(rootDir, base, 'HEAD')])
    : ['HEAD'];

  const diffText = runGit(rootDir, [
    'diff',
    '-U0',
    '-M',
    '--no-ext-diff',
    '--no-color',
    '--diff-filter=ACMR',
    ...diffRange,
  ]);
  const changedLinesByFile = parseUnifiedDiff(diffText);

  const addedOutput = runGit(rootDir, [
    'diff',
    '--name-only',
    '-z',
    '-M',
    '--no-ext-diff',
    '--no-color',
    '--diff-filter=A',
    ...diffRange,
  ]);
  const addedFiles = new Set(parseNullDelimited(addedOutput));
  for (const file of addedFiles) {
    changedLinesByFile.set(file, 'all');
  }

  if (includeUntracked && !head) {
    const untrackedOutput = runGit(rootDir, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const file of parseNullDelimited(untrackedOutput)) {
      addedFiles.add(file);
      changedLinesByFile.set(file, 'all');
    }
  }

  return {
    changedLinesByFile,
    addedFiles,
    changedFiles: [...changedLinesByFile.keys()].sort(),
  };
}

/**
 * Returns true if a diagnostic range [line, endLine] overlaps any changed line in the diff.
 */
export function isDiagnosticInDiff(changedLines, line, endLine = line) {
  if (!changedLines) return false;
  if (changedLines === 'all') return true;
  const start = Math.max(1, line || 1);
  const finish = Math.max(start, endLine || start);
  for (let current = start; current <= finish; current++) {
    if (changedLines.has(current)) return true;
  }
  return false;
}
