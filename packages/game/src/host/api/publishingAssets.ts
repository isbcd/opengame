import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import ts from 'typescript';
import { normalizePath, type Plugin } from 'vite';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const guide = 'skills/openmotion-game/references/openpaas-runtime3-port.md';
const virtual = 'virtual:game-publishing/';
const devPath = '/@game-publishing/';
const targets = [
  {
    path: 'packages/opengame-sdk/src/bridges/common.ts',
    name: 'buildStandardSdkModulesSnippet',
    expressions: [
      'hostJson', 'storagePrefixJson', "preserveExisting ? 'true' : 'false'",
      "buildReadOrInitSdkGlobalSnippet('targetHost', 'bridge')", 'analyticsConfigJson',
      'OPENGAME_SDK_VERSION', 'OPENGAME_SDK_VERSION', "buildInstallSdkGlobalsSnippet('targetHost', 'bridge')",
    ],
  },
  {
    path: 'shared/game-sdk/playgama-bridge.ts',
    name: 'buildPlaygamaOpenGameBridgeScript',
    expressions: [
      'GAME_SDK_CONFIG.globalName', 'initTimeoutMs', 'showTimeoutMs', 'interstitialCooldownsJson',
      'standaloneAudioGuardSnippet', 'localPrefixJson', 'pendingJournalKeyJson', 'readExistingSnippet',
      'primaryNameJson', 'installGlobalsSnippet', 'standardModulesSnippet',
    ],
  },
  {
    path: 'studio/src/super-agent/gamePublish/gamePublishStore.ts',
    name: 'buildXiaohongshuSkillInstructions',
    expressions: null,
  },
] as const;

type Target = typeof targets[number];
function changed(target: Target): never {
  throw new Error(`Review publishing text in ${target.path}#${target.name}: source shape changed`);
}

// Only static text leaves these functions. Each original expression remains
// a template interpolation, preserving evaluation and coercion in source order.
function compileText(target: Target, code: string) {
  const file = ts.createSourceFile(target.path, code, ts.ScriptTarget.Latest, true);
  const functions = file.statements.filter(ts.isFunctionDeclaration).filter(fn => fn.name?.text === target.name);
  const fn = functions[0];
  if (functions.length !== 1 || !fn.body) return changed(target);
  const f = ts.factory;
  const data = f.createUniqueName('publishingText');
  const at = (n: number) => f.createElementAccessExpression(data, n);
  const replacements = new Map<ts.Node, ts.Node>();
  const parts: string[] = [];
  if (target.expressions) {
    const returns = fn.body.statements.filter(ts.isReturnStatement);
    const template = returns[0]?.expression;
    if (!fn.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)
      || returns.length !== 1 || !template || !ts.isTemplateExpression(template)
      || template.templateSpans.length !== target.expressions.length) return changed(target);
    parts.push(template.head.text);
    const spans = [f.createTemplateSpan(at(0), f.createTemplateMiddle(''))];
    for (const [i, span] of template.templateSpans.entries()) {
      if (span.expression.getText(file) !== target.expressions[i]) return changed(target);
      parts.push(span.literal.text);
      spans.push(f.createTemplateSpan(span.expression, f.createTemplateMiddle('')));
      spans.push(f.createTemplateSpan(at(i + 1), i + 1 === template.templateSpans.length
        ? f.createTemplateTail('') : f.createTemplateMiddle('')));
    }
    replacements.set(template, f.createTemplateExpression(f.createTemplateHead(''), spans));
  } else {
    const imports = file.statements.filter(ts.isImportDeclaration).filter(node =>
      node.importClause?.name?.text === 'openpaasPortGuide' && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === '../../../../' + guide + '?raw');
    const pushes = fn.body.statements.filter(ts.isExpressionStatement).map(stmt => stmt.expression)
      .filter(ts.isCallExpression).filter(call => call.expression.getText(file) === 'lines.push'
        && call.arguments.length === 3 && ts.isStringLiteral(call.arguments[0])
        && call.arguments[0].text.startsWith('Platform constraints: single root index.html')
        && call.arguments[2].getText(file) === 'NON_DESTRUCTIVE_ASSET_RULE');
    const line = pushes[0]?.arguments[0];
    if (imports.length !== 1 || pushes.length !== 1 || !line || !ts.isStringLiteral(line)) return changed(target);
    parts.push(line.text, readFileSync(resolve(root, guide), 'utf8'));
    replacements.set(line, at(0));
    replacements.set(imports[0], f.createVariableStatement(undefined, f.createVariableDeclarationList([
      f.createVariableDeclaration('openpaasPortGuide', undefined, undefined, at(1)),
    ], ts.NodeFlags.Const)));
  }
  const result = ts.transform(file, [context => source => {
    const visit = (node: ts.Node): ts.Node => replacements.get(node) ?? ts.visitEachChild(node, visit, context);
    const dependency = f.createImportDeclaration(undefined, f.createImportClause(false, data, undefined),
      f.createStringLiteral(virtual + target.name));
    return f.updateSourceFile(source, [dependency, ...source.statements.map(stmt => ts.visitNode(stmt, visit, ts.isStatement)!)]);
  }]);
  try {
    return { code: ts.createPrinter().printFile(result.transformed[0]), parts };
  } finally {
    result.dispose();
  }
}

export function gamePublishingAssetsPlugin(): Plugin {
  const assets = new Map<string, string>();
  let dev = false;
  return {
    name: 'game:publishing-assets',
    enforce: 'pre',
    configureServer(server) {
      dev = true;
      server.middlewares.use(devPath, (req, res, next) => {
        const data = assets.get(req.url?.slice(1).split('?')[0] ?? '');
        if (!data) return next();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(data);
      });
    },
    transform(code, id) {
      const target = targets.find(item => normalizePath(resolve(root, item.path)) === normalizePath(id));
      if (!target) return;
      const compiled = compileText(target, code);
      if (!target.expressions) this.addWatchFile(resolve(root, guide));
      const source = JSON.stringify(compiled.parts);
      assets.set(target.name, source);
      return { code: compiled.code, map: null };
    },
    resolveId(id) {
      if (id.startsWith(virtual)) return '\0' + id;
    },
    resolveFileUrl({ moduleId, relativePath }) {
      if (moduleId.startsWith('\0' + virtual)) return `new URL(${JSON.stringify(relativePath)}, import.meta.url).href`;
    },
    load(id) {
      if (!id.startsWith('\0' + virtual)) return;
      const name = id.slice(virtual.length + 1);
      const source = assets.get(name);
      if (!source) this.error('Unknown Game publishing data: ' + name);
      const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
      const fileName = `publishing/${name}-${hash}.json`;
      const url = dev ? JSON.stringify(devPath + name)
        : 'import.meta.ROLLUP_FILE_URL_' + this.emitFile({ type: 'asset', fileName, source });
      return `
        const response = await fetch(${url}, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
        if (!response.ok) throw new Error('Game publishing data unavailable');
        const text = await response.json();
        if (!Array.isArray(text) || text.length !== ${JSON.parse(source).length} || text.some(item => typeof item !== 'string')) {
          throw new Error('Invalid Game publishing data');
        }
        export default text;
      `;
    },
  };
}
