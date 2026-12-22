import { parseHTMLContent } from '@hyperframes/core/compiler';
import { decodedUrlPath } from '@hyperframes/parsers/asset-paths';
import { isPlaceholder, isRemoteOrInlineUrl, lintProjectInMemory } from '../studio/engine/lint-project.ts';
import { InMemoryVirtualProject, resolveCompositionReference, type VirtualFileRecord } from '../studio/virtual-project-store.ts';
import { CloudError } from '../contracts/errors.ts';
import { getMimeType, sha256Hex } from '../studio/etag.ts';
import { isTextProjectPath } from '../../shared/project-validation.ts';
import { isBinaryBuffer } from './project-files-service.ts';

// Keep diagnostic categories separate from the user-facing error, which may contain a project title.
export class ArchiveValidationError extends CloudError {
  readonly reason: 'entry' | 'manifest' | 'projects';

  constructor(reason: ArchiveValidationError['reason'], message: string) {
    super('INVALID_ARGUMENT', message, { status: 400, applied: false });
    this.reason = reason;
  }
}

function requireArchiveEntry(projectTitle: string, files: ReadonlyMap<string, Buffer>): void {
  if (!files.has('index.html')) {
    throw new ArchiveValidationError('entry', `Project "${projectTitle}" is missing required index.html.`);
  }
}

// Import historically ignored all render diagnostics. Preserve the parser's behavior for
// mounted documents (including malformed document roots) without loading external scripts.
export function validateImportStructure(projectTitle: string, files: ReadonlyMap<string, Buffer>): void {
  requireArchiveEntry(projectTitle, files);
  const visited = new Set<string>();
  const project = { exists: (path: string) => files.has(path) };
  function visitDocument(path: string): void {
    if (visited.has(path)) return;
    visited.add(path);
    const bytes = files.get(path);
    if (!bytes?.length || !isTextProjectPath(path) || isBinaryBuffer(bytes)) return;
    const doc = parseHTMLContent(bytes.toString('utf8'));
    const root = path === 'index.html' ? doc : doc.querySelector('[data-composition-id]') ?? doc.body;
    function visit(parent: ParentNode): void {
      for (const node of Array.from(parent.children)) {
        if (node.tagName === 'TEMPLATE') {
          visit((node as HTMLTemplateElement).content);
          continue;
        }
        const src = node.getAttribute('data-composition-src')?.trim();
        if (src && !isPlaceholder(src) && !isRemoteOrInlineUrl(src)) {
          const target = resolveCompositionReference(project, path, decodedUrlPath(src));
          if (target) visitDocument(target);
        }
        visit(node);
      }
    }
    if (root) visit(root);
  }
  visitDocument('index.html');
}

export async function validateExportProject(projectTitle: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
  requireArchiveEntry(projectTitle, files);
  const now = new Date();
  const records: VirtualFileRecord[] = [];
  const textContents = new Map<string, string>();

  for (const [filePath, buf] of files) {
    const isText = isTextProjectPath(filePath) && !isBinaryBuffer(buf);
    if (isText) textContents.set(filePath, buf.toString('utf8'));
    records.push({
      path: filePath,
      blobScope: 'workspace',
      sha256: sha256Hex(buf),
      sizeBytes: buf.byteLength,
      mimeType: getMimeType(filePath),
      isText,
      updatedAt: now,
    });
  }

  const virtual = new InMemoryVirtualProject({
    projectId: 'archive-validation',
    projectName: projectTitle,
    revision: '0'.repeat(64),
    files: records,
    textContents,
  });

  // Verify HTML/composition parsing works cleanly without local disk.
  await lintProjectInMemory(virtual);
}
