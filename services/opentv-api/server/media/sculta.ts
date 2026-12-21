import { BRAND } from '../../../../packages/opentv-shared/brand.ts';
import { agentInvocation } from '../agents/invocation.ts';
import { buildExternalAgentEnv } from '../agents/environment.ts';
import { runCommand as execFileAsync, spawnManaged as spawn, stopChild } from '../child-processes.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AssetItem,
  ScultaBuildResult,
  ScultaPreset,
  ScultaStatus,
} from '../../../../packages/opentv-shared/types.ts';
import { emitEvent } from '../events.ts';
import { ProjectStore, sanitizeFilename } from '../projects/store.ts';
import { SCULTA_PRESETS } from '../cloud/routes/sculta/presets.ts';

export { SCULTA_PRESETS };


export type ScultaViewMode =
  | 'quad'
  | 'front'
  | 'back'
  | 'right'
  | 'left'
  | 'top'
  | 'iso';

export interface BuildScultaOptions {
  name?: string;
  code: string;
  unit?: 'm' | 'mm';
  views?: ScultaViewMode;
  strict?: boolean;
  drawBlueprint?: boolean;
  canvasId?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
}

export interface RenderScultaViewOptions {
  glbRelativePath: string;
  views?: ScultaViewMode;
  outputName?: string;
  canvasId?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
}

interface ScultaCommandSpec {
  mode: 'native' | 'npx';
  command: string;
  prefixArgs: string[];
  binaryPath?: string;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ScultaPartStat {
  verts?: number;
  faces?: number;
  tris?: number;
  watertight?: boolean;
  non_manifold_edges?: number;
}

interface ScultaEvalJson {
  ok?: boolean;
  error?: string;
  elapsed_ms?: number;
  parts?: Record<string, ScultaPartStat>;
  warnings?: string[];
  text?: string;
  lint?: {
    clean?: boolean;
    findings?: unknown[];
    text?: string;
  };
}

let cachedNpxVersion: string | undefined;

function isWindows(): boolean {
  return process.platform === 'win32';
}

function slugifyModelName(raw?: string): string {
  const base = sanitizeFilename(raw?.trim() || 'sculta-model')
    .replace(/\.[a-z0-9]+$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const stem = base || 'sculta-model';
  return `${stem.slice(0, 48)}-${randomUUID().slice(0, 6)}`;
}

async function resolveBinaryOnPath(name: string): Promise<string | undefined> {
  const locator = isWindows() ? 'where' : 'which';
  try {
    const { stdout } = await execFileAsync(locator, [name], { timeout: 4000 });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return first && existsSync(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

async function findNativeScultaBinary(): Promise<string | undefined> {
  const envBin = process.env.SCULTA_BIN?.trim();
  if (envBin && existsSync(envBin)) {
    return envBin;
  }

  const exeName = isWindows() ? 'sculta.exe' : 'sculta';
  const fromPath = await resolveBinaryOnPath(exeName);
  if (fromPath) {
    return fromPath;
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, '.cargo', 'bin', exeName),
    path.join(home, '.local', 'bin', exeName),
    '/opt/homebrew/bin/sculta',
    '/usr/local/bin/sculta',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function findNpxCommand(): Promise<string | undefined> {
  const npxName = isWindows() ? 'npx.cmd' : 'npx';
  const resolved = await resolveBinaryOnPath(npxName);
  if (resolved || isWindows()) return resolved;
  try {
    await execFileAsync(npxName, ['--version'], { timeout: 4000 });
    return npxName;
  } catch {
    return undefined;
  }
}

async function resolveScultaCommand(): Promise<ScultaCommandSpec | null> {
  const nativeBin = await findNativeScultaBinary();
  if (nativeBin) {
    return {
      mode: 'native',
      command: nativeBin,
      prefixArgs: [],
      binaryPath: nativeBin,
    };
  }
  const npxCmd = await findNpxCommand();
  if (npxCmd) {
    return {
      mode: 'npx',
      command: npxCmd,
      prefixArgs: ['-y', '-p', 'sculta-3d', 'sculta'],
      binaryPath: npxCmd,
    };
  }
  return null;
}

async function runSubprocess(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    stdinText?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ExecResult> {
  const invocation = await agentInvocation(command, args);
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Sculta execution aborted'));
      return;
    }

    const child = spawn(invocation.bin, invocation.args, {
      env: buildExternalAgentEnv(process.env, undefined, invocation.spawnOptions?.env),
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (err: Error | null, res?: ExecResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(res!);
    };

    const onAbort = () => {
      void stopChild(child);
      finish(new Error('Sculta execution cancelled'));
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutMs = opts.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      void stopChild(child);
      finish(new Error(`Sculta timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      finish(new Error(`Failed to spawn Sculta (${command}): ${err.message}`));
    });

    child.on('close', (code) => {
      finish(null, {
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code ?? 1,
      });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

function tryParseEvalJson(stdout: string): ScultaEvalJson | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as ScultaEvalJson;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as ScultaEvalJson;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function formatLintSummary(parsed: ScultaEvalJson | null, rawOut: string): string | undefined {
  if (!parsed) {
    const firstLine = rawOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstLine ? firstLine.slice(0, 200) : undefined;
  }

  const segments: string[] = [];
  if (parsed.parts && typeof parsed.parts === 'object') {
    const entries = Object.values(parsed.parts);
    const totalTris = entries.reduce((sum, p) => sum + (p.tris ?? 0), 0);
    const allWatertight = entries.every((p) => p.watertight !== false);
    segments.push(
      `${entries.length} parts · ${totalTris} tris · ${allWatertight ? 'watertight' : 'open mesh'}`,
    );
  }
  if (parsed.lint?.text) {
    const firstLintLine = parsed.lint.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLintLine) {
      segments.push(firstLintLine);
    }
  } else if (parsed.lint?.clean === true) {
    segments.push('OK lint: 0 findings');
  }
  if (Array.isArray(parsed.warnings) && parsed.warnings.length > 0) {
    segments.push(`${parsed.warnings.length} warning(s)`);
  }
  return segments.length > 0 ? segments.join(' | ') : undefined;
}

export async function getScultaStatus(): Promise<ScultaStatus> {
  const [nativeBin, npxCmd] = await Promise.all([
    findNativeScultaBinary(),
    findNpxCommand(),
  ]);
  const npxAvailable = Boolean(npxCmd);

  if (nativeBin) {
    let version: string | undefined;
    try {
      const invocation = await agentInvocation(nativeBin, ['--version']);
      const { stdout } = await execFileAsync(invocation.bin, invocation.args, {
        timeout: 5000, windowsHide: true,
        env: buildExternalAgentEnv(process.env, undefined, invocation.spawnOptions?.env),
      });
      version = stdout.trim() || undefined;
    } catch {
      version = undefined;
    }
    return {
      available: true,
      mode: 'native',
      binaryPath: nativeBin,
      version,
      npxAvailable,
      hint: 'Using native Rust sculta binary (fastest zero-GPU 3D generation).',
    };
  }

  if (npxAvailable) {
    return {
      available: true,
      mode: 'npx',
      binaryPath: npxCmd,
      version: cachedNpxVersion,
      npxAvailable: true,
      hint:
        'Running via npx -y -p sculta-3d sculta (WASM). Install native Rust binary (`cargo install sculta-cli`) for even faster runs.',
    };
  }

  return {
    available: false,
    mode: 'missing',
    npxAvailable: false,
    hint:
      'Neither native `sculta` nor `npx` was found on PATH. Install Node.js (for `npx -y -p sculta-3d sculta`) or `cargo install sculta-cli`.',
  };
}

export async function buildScultaAsset(
  store: ProjectStore,
  projectId: string,
  opts: BuildScultaOptions,
): Promise<ScultaBuildResult> {
  const code = opts.code?.trim();
  if (!code) {
    throw new Error('Sculta script `code` cannot be empty.');
  }

  const project = await store.getProject(projectId);
  const cmdSpec = await resolveScultaCommand();
  if (!cmdSpec) {
    throw new Error(
      'Sculta engine is unavailable. Install Node.js (for npx sculta-3d) or native `sculta` binary.',
    );
  }

  const unit = opts.unit === 'mm' ? 'mm' : 'm';
  const views: ScultaViewMode = opts.views ?? 'quad';
  const strict = opts.strict !== false;
  const slug = slugifyModelName(opts.name);

  const scriptsDir = path.join(project.rootDir, 'assets', 'scripts');
  const modelsDir = path.join(project.rootDir, 'assets', '3d');
  const imagesDir = path.join(project.rootDir, 'assets', 'images');
  await Promise.all([
    mkdir(scriptsDir, { recursive: true }),
    mkdir(modelsDir, { recursive: true }),
    mkdir(imagesDir, { recursive: true }),
  ]);

  const scriptRelPath = `assets/scripts/${slug}.sculta`;
  const glbRelPath = `assets/3d/${slug}.glb`;
  const previewRelPath = `assets/images/${slug}-${views}.png`;
  const blueprintRelPath = `assets/images/${slug}-blueprint.svg`;

  const absScriptPath = path.join(project.rootDir, scriptRelPath);
  const absGlbPath = path.join(project.rootDir, glbRelPath);
  const absPreviewPath = path.join(project.rootDir, previewRelPath);
  const absBlueprintPath = path.join(project.rootDir, blueprintRelPath);

  await writeFile(absScriptPath, `${code}\n`, 'utf8');

  const buildEvalArgs = (withCritique: boolean): string[] => {
    const args = [
      ...cmdSpec.prefixArgs,
      'eval',
      '--scene',
      '--unit',
      unit,
      strict ? '--strict' : '--no-strict',
      '--json',
      ...(withCritique ? ['--critique'] : []),
      '--out',
      absGlbPath,
      '--render',
      absPreviewPath,
      '--view',
      views,
      '--size',
      '768',
    ];
    if (opts.drawBlueprint) {
      args.push('--draw', absBlueprintPath);
    }
    args.push(absScriptPath);
    return args;
  };

  const startedAt = Date.now();
  let execResult = await runSubprocess(cmdSpec.command, buildEvalArgs(true), {
    cwd: project.rootDir,
    signal: opts.signal,
  });

  // Compatibility fallback if an older native binary rejects `--critique`
  if (
    execResult.exitCode === 2 &&
    /unknown|unexpected|flag|critique/i.test(execResult.stderr || execResult.stdout)
  ) {
    execResult = await runSubprocess(cmdSpec.command, buildEvalArgs(false), {
      cwd: project.rootDir,
      signal: opts.signal,
    });
  }

  const durationMs = Date.now() - startedAt;
  const parsed = tryParseEvalJson(execResult.stdout);

  if (execResult.exitCode !== 0 || parsed?.ok === false) {
    const detail =
      parsed?.error ||
      execResult.stderr.trim() ||
      execResult.stdout.trim() ||
      `Sculta exited with code ${execResult.exitCode}`;
    throw new Error(`Sculta build failed: ${detail}`);
  }

  if (!existsSync(absGlbPath)) {
    throw new Error(
      `Sculta finished without producing GLB output. Check that your script defines at least one geometry part.`,
    );
  }

  const glbStat = await stat(absGlbPath);
  if (glbStat.size === 0) {
    throw new Error('Sculta produced an empty GLB file.');
  }

  if (cmdSpec.mode === 'npx' && !cachedNpxVersion) {
    cachedNpxVersion = 'sculta-3d (npx)';
  }

  const displayName = opts.name?.trim() || slug;

  // Register script source for reproducibility
  opts.signal?.throwIfAborted();
  opts.onPersist?.();
  await store.registerExistingAsset(project.id, scriptRelPath, {
    kind: 'script',
    category: 'script',
    name: `${displayName}.sculta`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    source: 'generated',
  });

  const glbAsset = await store.registerExistingAsset(project.id, glbRelPath, {
    kind: 'model3d',
    category: 'model3d',
    role: 'scene',
    name: `${displayName}.glb`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    prompt: code.slice(0, 600),
    source: 'generated',
  });

  let previewAsset: AssetItem | undefined;
  if (existsSync(absPreviewPath)) {
    previewAsset = await store.registerExistingAsset(project.id, previewRelPath, {
      kind: 'image',
      category: 'scene',
      role: 'reference',
      name: `${displayName}-${views}.png`,
      canvasId: opts.canvasId,
      model: 'sculta-3d',
      prompt: `Sculta ${views} studio render of ${displayName}`,
      source: 'generated',
    });
  }

  let blueprintAsset: AssetItem | undefined;
  if (opts.drawBlueprint && existsSync(absBlueprintPath)) {
    blueprintAsset = await store.registerExistingAsset(project.id, blueprintRelPath, {
      kind: 'image',
      category: 'scene',
      role: 'reference',
      name: `${displayName}-blueprint.svg`,
      canvasId: opts.canvasId,
      model: 'sculta-3d',
      prompt: `Sculta 3-view orthographic blueprint of ${displayName}`,
      source: 'generated',
    });
  }

  const lintSummary = formatLintSummary(parsed, execResult.stdout);

  emitEvent({
    type: 'assets:updated',
    projectId: project.id,
    canvasId: opts.canvasId,
    payload: {
      source: 'sculta',
      glbAssetId: glbAsset.id,
      previewAssetId: previewAsset?.id,
      blueprintAssetId: blueprintAsset?.id,
    },
  });

  return {
    glbAsset,
    previewAsset,
    blueprintAsset,
    durationMs,
    lintSummary,
    stdout: parsed?.text?.trim() || execResult.stdout.trim() || undefined,
  };
}

export async function renderScultaGlbView(
  store: ProjectStore,
  projectId: string,
  opts: RenderScultaViewOptions,
): Promise<{ previewAsset: AssetItem; durationMs: number }> {
  const project = await store.getProject(projectId);
  const absGlbPath = await store.resolveAssetAbsolutePath(
    project.id,
    opts.glbRelativePath,
  );
  if (!existsSync(absGlbPath)) {
    throw new Error(`3D model not found: ${opts.glbRelativePath}`);
  }

  const cmdSpec = await resolveScultaCommand();
  if (!cmdSpec) {
    throw new Error(
      'Sculta engine is unavailable. Install Node.js (for npx sculta-3d) or native `sculta` binary.',
    );
  }

  const views: ScultaViewMode = opts.views ?? 'quad';
  const glbStem = path.basename(absGlbPath, path.extname(absGlbPath));
  const outStem = opts.outputName?.trim()
    ? slugifyModelName(opts.outputName)
    : `${sanitizeFilename(glbStem)}-${views}-${randomUUID().slice(0, 6)}`;
  const previewRelPath = `assets/images/${outStem}.png`;
  const absPreviewPath = path.join(project.rootDir, previewRelPath);
  await mkdir(path.dirname(absPreviewPath), { recursive: true });

  // Prefer paired .sculta script when present (works identically in both native and WASM modes)
  const pairedScriptPath = path.join(
    project.rootDir,
    'assets',
    'scripts',
    `${glbStem}.sculta`,
  );

  const startedAt = Date.now();
  let execResult: ExecResult;

  if (existsSync(pairedScriptPath)) {
    execResult = await runSubprocess(
      cmdSpec.command,
      [
        ...cmdSpec.prefixArgs,
        'render',
        '--scene',
        '--no-strict',
        '--out',
        absPreviewPath,
        '--view',
        views,
        '--size',
        '768',
        pairedScriptPath,
      ],
      { cwd: project.rootDir, signal: opts.signal },
    );
  } else {
    const loadScript = `m = load(${JSON.stringify(absGlbPath)})\n`;
    execResult = await runSubprocess(
      cmdSpec.command,
      [
        ...cmdSpec.prefixArgs,
        'render',
        '--no-strict',
        '--out',
        absPreviewPath,
        '--view',
        views,
        '--size',
        '768',
        '-',
      ],
      {
        cwd: project.rootDir,
        stdinText: loadScript,
        signal: opts.signal,
      },
    );
  }

  const durationMs = Date.now() - startedAt;

  if (execResult.exitCode !== 0 || !existsSync(absPreviewPath)) {
    const rawErr = (execResult.stderr || execResult.stdout).trim();
    if (/filesystem import disabled in sandboxed mode/i.test(rawErr)) {
      throw new Error(
        `Rendering external GLB files without a paired .sculta script requires the native Rust \`sculta\` binary (\`cargo install sculta-cli\`). You can also open this GLB in ${BRAND.displayName}'s 3D Viewport and capture any camera angle directly.`,
      );
    }
    throw new Error(
      `Sculta render failed: ${rawErr || `exit code ${execResult.exitCode}`}`,
    );
  }

  opts.signal?.throwIfAborted();
  opts.onPersist?.();
  const previewAsset = await store.registerExistingAsset(project.id, previewRelPath, {
    kind: 'image',
    category: 'scene',
    role: 'reference',
    name: `${outStem}.png`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    prompt: `Sculta ${views} view render of ${path.basename(absGlbPath)}`,
    source: 'generated',
  });

  emitEvent({
    type: 'assets:updated',
    projectId: project.id,
    canvasId: opts.canvasId,
    payload: {
      source: 'sculta-render',
      previewAssetId: previewAsset.id,
    },
  });

  return { previewAsset, durationMs };
}
