import { useMemo } from 'react';
import { DesignProjectCover } from '../../../packages/opendesign-studio/src/components/cloud/DesignProjectCover';
import { designPreviewHref, type DesignProject } from '../../../shared/design-project';
import { designClient } from '../design/designClient';

export default function AssetDesignCover({ project }: { project: DesignProject }) {
  const { id, previewBase, entry, versionId } = project;
  const client = useMemo(() => ({
    async readPreviewFile(projectId: string, path: string, { signal }: { signal?: AbortSignal }) {
      const url = new URL(designPreviewHref({ id: projectId, previewBase }, path.split('/').map(encodeURIComponent).join('/')), location.origin);
      const response = await fetch(url, { signal, credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error('Project preview unavailable');
      return response;
    },
    async getProject(projectId: string) {
      const { project: detail } = await designClient.getProject(projectId);
      return {
        filesManifest: detail.files.map(file => ({ path: file.path, sizeBytes: file.size, blobSha256: file.sha256 })),
      };
    },
  }), [previewBase]);
  return <DesignProjectCover client={client} project={{ projectId: id, entryPath: entry, currentVersionId: versionId }} />;
}
