import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ChangedFileEntry {
  file: string;
  added: number;
  deleted: number;
  total: number;
}

export interface StaticRiskHit {
  file: string;
  line: string;
  kind:
    | 'hardcoded_campaign_or_id'
    | 'tooltip_fallback_overlap_risk'
    | 'zero_discount_display_risk'
    | 'gpt_image_series_prefix_risk'
    | 'unix_socket_path_length_risk';
  message: string;
}

export interface QaGateReport {
  baseRef: string;
  skipped: boolean;
  skipReason?: string;
  totalFiles: number;
  prodFiles: number;
  testFiles: number;
  majorUiFilesGt20: ChangedFileEntry[];
  cmsPricingFiles: ChangedFileEntry[];
  runtimeBoundaryFiles: ChangedFileEntry[];
  staticRiskHits: StaticRiskHit[];
  featureFlagMentions: number;
  requiresUiVisualGate: boolean;
  requiresCmsAntiHardcodeGate: boolean;
  requiresRealRuntimeGate: boolean;
  stubOnlyTestWarning: boolean;
  stubTestAudit: {
    testFilesCount: number;
    stubHits: number;
    realRuntimeHits: number;
    reason: string;
  };
  warnings: string[];
  ok: boolean;
}

const UI_MARKUP_STYLE_EXTS = ['.tsx', '.jsx', '.css', '.scss', '.less', '.html', '.vue', '.svelte', '.astro'];
const FRONTEND_SCRIPT_EXTS = ['.ts', '.js', '.mjs', '.cjs'];
const CMS_CODE_EXTS = [...UI_MARKUP_STYLE_EXTS, ...FRONTEND_SCRIPT_EXTS, '.json'];

const TEST_FILE_RE = /(^|\/)(__tests__|tests?|spec|fixtures?)\/|\.(test|spec)\.[jt]sx?$/i;
const SELF_SCRIPT_RE = /(^|\/)(scripts|tools)\/check-qa-gate\.[cm]?[jt]s$/i;
const FRONTEND_DIR_RE =
  /(^|\/)(studio\/src\/|mcp-ui\/src\/|apps\/(web|admin|desktop|landing|studio|go)\/|web\/src\/|src\/(components|pages|views|layouts|app|styles)\/)/i;
const UI_SCRIPT_NAME_RE =
  /(^|[/_.-])(pricing|prism|copy|i18n|locale|locales|plan|plans|campaign|placement|offer|offers|modal|banner|matrix|section|sections|card|cards|layout|theme|tooltip|badge|label|labels|usage|faq|checkout|upgrade)(?:[/_.-]|$)/i;
const UI_COPY_JSON_RE =
  /(^|[/_.-])(copy|i18n|locale|locales|pricing|placement|campaign|plan|plans|banner|modal)(?:[/_.-]|$).*\.json$/i;
const CMS_PRICING_SEGMENT_RE =
  /(^|[/_.-])(prism|pricing|placement|placements|campaign|campaigns|plan|plans|offer|offers|unlimited|yearend|black-friday|modal|banner)(?:[/_.-]|$)/i;

const FLAG_RE = /(feature.?flag|rollout|kill.?switch|ff_[a-z0-9_]+|FEATURE_[A-Z0-9_]+)/i;
const HARDCODE_CAMPAIGN_RE =
  /^\+.*(?:year_end_20\d\d|black_friday_20\d\d|nano3_yearend|campaignId\s*===|placementId\s*===)/i;
const TOOLTIP_FALLBACK_RE = /^\+.*tooltip\s*:.*\?\?.*queueTip/i;
const ZERO_DISCOUNT_RE = /^\+.*pct\s*!==\s*undefined(?!.*pct\s*>\s*0)/i;
const SERIES_PREFIX_RE = /^\+.*modelId\.startsWith\(\s*["']gpt-["']\s*\)/i;
const IGNORE_DIRECTIVE_RE = /qa-gate-ignore\s*:/i;
const COMMENT_ADDED_LINE_RE = /^\+\s*(\/\/|\/\*|\*)/;

const RUNTIME_BOUNDARY_PATH_RE =
  /(^|\/)(src\/workers\/(render|filmstrip|media|export|worker)|server\.ts$|services\/(fleet|pilot)\/|deploy\/|Dockerfile|[^/]*(render-scratch|render-export|filmstrip-renderer|browser-launcher|chromium|playwright|ffmpeg|sandbox)[^/]*\.(ts|js|mjs|cjs|go|py|sh)$)/i;
const RUNTIME_BOUNDARY_CODE_RE =
  /^\+.*(\bmkdtemp\b|\btmpdir\s*\(|\bTMPDIR\b|\buserDataDir\b|--user-data-dir|\bchromium\.launch\b|\blaunchPersistentContext\b|\bhyperframes\b|\bSingletonSocket\b|\bsockaddr_un\b|\bspawn\s*\(|\bexecFile\s*\(|\bffmpeg\b|\bffprobe\b)/;
const UNIX_SOCKET_PATH_RISK_RE =
  /^\+.*(?:(?:mkdtemp|userDataDir|TMPDIR|renderScratch|scratchDir|attemptDir|renderDir).*(?:randomUUID|uuid|render-attempt|openmotion-render|hyperframes-render)|(?:randomUUID|uuid|render-attempt|openmotion-render).*(?:mkdtemp|userDataDir|TMPDIR|scratchDir))/i;
const STUB_TEST_RE =
  /^\+.*(\bvi\.mock\b|\bmock\.module\b|\bcreateStub\b|\bfakeRenderer\b|\bfakeBrowser\b|\bnoopRenderer\b|\bmockImplementation\b|\bspyOn\b|\bstub\w*\b|\b(?:renderProject|runRender|exportVideo|bakePreview|renderClip|launchBrowser)\s*:\s*(?:async\s*)?\()/i;
const REAL_RUNTIME_TEST_RE =
  /^\+.*(\bchromium\.launch\b|\blaunchPersistentContext\b|\bfindChrome\b|\bexecutablePath\b|--headless|\bSingletonSocket\b|\bffprobe\b|\bffmpeg\b|\bspawnSync\b|\bexecFileSync\b|\bChrome\b.*(?:startup|launch|socket|export|SIGABRT))/i;

function isTestFile(filePath: string): boolean {
  return TEST_FILE_RE.test(filePath);
}

function isSelfScript(filePath: string): boolean {
  return SELF_SCRIPT_RE.test(filePath);
}

function hasAnyExt(filePath: string, exts: string[]): boolean {
  const lower = filePath.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

function isUiFile(filePath: string): boolean {
  if (isTestFile(filePath) || isSelfScript(filePath)) return false;
  if (hasAnyExt(filePath, UI_MARKUP_STYLE_EXTS)) return true;
  if (FRONTEND_DIR_RE.test(filePath) && hasAnyExt(filePath, FRONTEND_SCRIPT_EXTS)) {
    return UI_SCRIPT_NAME_RE.test(filePath);
  }
  if (FRONTEND_DIR_RE.test(filePath) && UI_COPY_JSON_RE.test(filePath)) {
    return true;
  }
  return false;
}

function isCmsPricingFile(filePath: string): boolean {
  if (isTestFile(filePath) || isSelfScript(filePath)) return false;
  if (!hasAnyExt(filePath, CMS_CODE_EXTS)) return false;
  if (CMS_PRICING_SEGMENT_RE.test(filePath)) return true;
  return FRONTEND_DIR_RE.test(filePath) && UI_COPY_JSON_RE.test(filePath);
}

function isRuntimeBoundaryFile(filePath: string): boolean {
  if (isTestFile(filePath) || isSelfScript(filePath)) return false;
  return RUNTIME_BOUNDARY_PATH_RE.test(filePath);
}

export function analyzeDiffTexts(
  numstatText: string,
  diffText: string,
  baseRef = 'origin/main',
  options: { strictRuntime?: boolean } = {},
): QaGateReport {
  const files: ChangedFileEntry[] = [];
  const uiFiles: ChangedFileEntry[] = [];
  const majorUiFilesGt20: ChangedFileEntry[] = [];
  const cmsPricingFiles: ChangedFileEntry[] = [];
  const runtimeBoundaryFiles: ChangedFileEntry[] = [];
  const testFiles: ChangedFileEntry[] = [];
  const testFileSet = new Set<string>();

  for (const rawLine of numstatText.split(/\r?\n/)) {
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const added = /^\d+$/.test(parts[0]) ? Number(parts[0]) : 0;
    const deleted = /^\d+$/.test(parts[1]) ? Number(parts[1]) : 0;
    const file = parts[2].trim();
    if (!file) continue;
    const entry: ChangedFileEntry = { file, added, deleted, total: added + deleted };
    files.push(entry);
    if (isTestFile(file)) {
      testFiles.push(entry);
      testFileSet.add(file);
      continue;
    }
    if (isSelfScript(file)) continue;
    if (isUiFile(file)) {
      uiFiles.push(entry);
      if (entry.total > 20) majorUiFilesGt20.push(entry);
    }
    if (isCmsPricingFile(file)) cmsPricingFiles.push(entry);
    if (isRuntimeBoundaryFile(file)) runtimeBoundaryFiles.push(entry);
  }

  const staticRiskHits: StaticRiskHit[] = [];
  const runtimeCodeHits: Array<{ file: string; line: string }> = [];
  let stubTestHits = 0;
  let realRuntimeTestHits = 0;
  let flagMentions = 0;
  let currentFile = '';

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (!currentFile || isSelfScript(currentFile)) continue;

    if (testFileSet.has(currentFile) || isTestFile(currentFile)) {
      if (STUB_TEST_RE.test(line)) stubTestHits += 1;
      if (REAL_RUNTIME_TEST_RE.test(line)) realRuntimeTestHits += 1;
      continue;
    }

    if (COMMENT_ADDED_LINE_RE.test(line) || IGNORE_DIRECTIVE_RE.test(line)) continue;

    if (HARDCODE_CAMPAIGN_RE.test(line)) {
      staticRiskHits.push({
        file: currentFile,
        line: line.slice(0, 160),
        kind: 'hardcoded_campaign_or_id',
        message: 'Avoid hardcoding specific campaign/placement IDs; consume dynamic config generically (anti-#694).',
      });
    }
    if (TOOLTIP_FALLBACK_RE.test(line)) {
      staticRiskHits.push({
        file: currentFile,
        line: line.slice(0, 160),
        kind: 'tooltip_fallback_overlap_risk',
        message: 'Avoid falling back tooltip to queueTip where duplicate/overlapping copy occurs (anti-#2053).',
      });
    }
    if (ZERO_DISCOUNT_RE.test(line)) {
      staticRiskHits.push({
        file: currentFile,
        line: line.slice(0, 160),
        kind: 'zero_discount_display_risk',
        message: 'Guard discount rendering with `pct > 0` instead of `pct !== undefined` to prevent 0% badges.',
      });
    }
    if (SERIES_PREFIX_RE.test(line)) {
      staticRiskHits.push({
        file: currentFile,
        line: line.slice(0, 160),
        kind: 'gpt_image_series_prefix_risk',
        message: 'Avoid broad `modelId.startsWith("gpt-")` series classification that misclassifies image models.',
      });
    }
    if (UNIX_SOCKET_PATH_RISK_RE.test(line)) {
      staticRiskHits.push({
        file: currentFile,
        line: line.slice(0, 160),
        kind: 'unix_socket_path_length_risk',
        message:
          'Avoid long UUID/prefixed temp/userDataDir paths; Linux Unix Domain Sockets have a 107B sun_path limit (keep < 95B, anti-#1415).',
      });
    }
    if (RUNTIME_BOUNDARY_CODE_RE.test(line)) {
      runtimeCodeHits.push({ file: currentFile, line: line.slice(0, 160) });
    }
    if (FLAG_RE.test(line)) {
      flagMentions += 1;
    }
  }

  const requiresRealRuntimeGate = runtimeBoundaryFiles.length > 0 || runtimeCodeHits.length > 0;
  let stubOnlyTestWarning = false;
  let stubOnlyReason = '';
  if (requiresRealRuntimeGate) {
    if (testFiles.length === 0) {
      stubOnlyTestWarning = true;
      stubOnlyReason = 'no_runtime_tests_in_diff';
    } else if (realRuntimeTestHits === 0) {
      stubOnlyTestWarning = true;
      stubOnlyReason =
        stubTestHits > 0 ? 'stub_only_no_real_runtime_call' : 'unit_tests_without_real_runtime_invocation';
    }
  }

  const warnings: string[] = [];
  if (majorUiFilesGt20.length > 0) {
    const names = majorUiFilesGt20.map((f) => `${f.file} (+${f.added}/-${f.deleted})`).join(', ');
    warnings.push(
      `[UI-SELF-TEST] ${majorUiFilesGt20.length} major UI file(s) (>20 lines): ${names}. Capture real browser screenshots (zh-CN + en, 1440x900 & 390x844), run DOM overlap probe, and classify Class A vs Class B (product confirm) in PR body.`,
    );
  }
  if (cmsPricingFiles.length > 0) {
    warnings.push(
      `[CMS-SELF-TEST] Pricing/CMS files modified (${cmsPricingFiles.length}): test a brand-new campaignId placed at items[0] (negative control against hardcoded campaign lock-in).`,
    );
  }
  if (flagMentions > 0) {
    warnings.push(
      `[FLAG-SELF-TEST] Feature flag mentions detected (${flagMentions}): explicitly list and regression-test all changes outside feature flags in PR body.`,
    );
  }
  if (requiresRealRuntimeGate) {
    if (stubOnlyTestWarning) {
      warnings.push(
        `[RUNTIME-ANTI-STUB] Runtime/render/subprocess boundary changed (${stubOnlyReason}, stubHits=${stubTestHits}, realRuntimeHits=${realRuntimeTestHits}): run at least one unstubbed real execution (e.g. pnpm verify:export / Linux Chromium launch) before requesting QA.`,
      );
    } else {
      warnings.push(
        `[RUNTIME-CHECK] Runtime/subprocess boundary changed: confirm unstubbed Linux execution passes and Unix socket paths stay < 95 bytes.`,
      );
    }
  }

  const runtimeFailed = Boolean(options.strictRuntime && stubOnlyTestWarning);
  const ok = staticRiskHits.length === 0 && !runtimeFailed;

  return {
    baseRef,
    skipped: false,
    totalFiles: files.length,
    prodFiles: files.length - testFiles.length,
    testFiles: testFiles.length,
    majorUiFilesGt20,
    cmsPricingFiles,
    runtimeBoundaryFiles,
    staticRiskHits,
    featureFlagMentions: flagMentions,
    requiresUiVisualGate: uiFiles.length > 0,
    requiresCmsAntiHardcodeGate:
      cmsPricingFiles.length > 0 || staticRiskHits.some((h) => h.kind === 'hardcoded_campaign_or_id'),
    requiresRealRuntimeGate,
    stubOnlyTestWarning,
    stubTestAudit: {
      testFilesCount: testFiles.length,
      stubHits: stubTestHits,
      realRuntimeHits: realRuntimeTestHits,
      reason: stubOnlyReason,
    },
    warnings,
    ok,
  };
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // fail-open: shallow clones or missing remote refs gracefully fall back to the next candidate base ref
    return null;
  }
}

export function resolveDiffBase(cwd: string, requestedBase?: string): { baseRef: string; diffTarget: string } | null {
  const candidates: string[] = [];
  if (requestedBase) candidates.push(requestedBase);
  candidates.push('origin/main', 'main');

  for (const ref of candidates) {
    const mb = tryGit(cwd, ['merge-base', ref, 'HEAD']);
    if (mb && mb.trim()) {
      return { baseRef: ref, diffTarget: mb.trim() };
    }
  }
  const prev = tryGit(cwd, ['rev-parse', '--verify', 'HEAD~1']);
  if (prev && prev.trim()) {
    return { baseRef: 'HEAD~1', diffTarget: prev.trim() };
  }
  return null;
}

export function runQaGate(cwd: string, options: { baseRef?: string; strictRuntime?: boolean } = {}): QaGateReport {
  const resolved = resolveDiffBase(cwd, options.baseRef);
  if (!resolved) {
    return {
      baseRef: options.baseRef || 'origin/main',
      skipped: true,
      skipReason: 'No git merge-base available (shallow clone or non-git directory)',
      totalFiles: 0,
      prodFiles: 0,
      testFiles: 0,
      majorUiFilesGt20: [],
      cmsPricingFiles: [],
      runtimeBoundaryFiles: [],
      staticRiskHits: [],
      featureFlagMentions: 0,
      requiresUiVisualGate: false,
      requiresCmsAntiHardcodeGate: false,
      requiresRealRuntimeGate: false,
      stubOnlyTestWarning: false,
      stubTestAudit: { testFilesCount: 0, stubHits: 0, realRuntimeHits: 0, reason: '' },
      warnings: [],
      ok: true,
    };
  }
  const numstat = tryGit(cwd, ['diff', '--no-renames', '--numstat', resolved.diffTarget]) ?? '';
  const diff = tryGit(cwd, ['diff', '--no-renames', '-U0', resolved.diffTarget]) ?? '';
  return analyzeDiffTexts(numstat, diff, resolved.baseRef, { strictRuntime: options.strictRuntime });
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const strictRuntime = args.includes('--strict-runtime');
  const baseIdx = args.indexOf('--base');
  const baseRef = baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1] : undefined;

  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const report = runQaGate(repoRoot, { baseRef, strictRuntime });

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.skipped) {
    process.stdout.write(`[qa-gate] skipped: ${report.skipReason}\n`);
  } else {
    if (report.staticRiskHits.length > 0) {
      process.stderr.write(`[qa-gate] FAILED — ${report.staticRiskHits.length} static hazard(s) detected vs ${report.baseRef}:\n`);
      for (const hit of report.staticRiskHits) {
        process.stderr.write(`  - [${hit.kind}] ${hit.file}: ${hit.message}\n    ${hit.line}\n`);
      }
      process.stderr.write('  (If a line is genuinely intentional, annotate with `// qa-gate-ignore: <reason>`.)\n');
    }
    for (const warn of report.warnings) {
      process.stdout.write(`[qa-gate] WARN ${warn}\n`);
    }
    if (report.ok && report.warnings.length === 0) {
      process.stdout.write(`[qa-gate] PASS (${report.totalFiles} changed file(s) vs ${report.baseRef}, 0 hazards)\n`);
    } else if (report.ok) {
      process.stdout.write(`[qa-gate] PASS with ${report.warnings.length} self-test reminder(s) vs ${report.baseRef}\n`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
