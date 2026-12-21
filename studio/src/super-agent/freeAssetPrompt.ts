import type { SuperAgentPromptSegment, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import type { ComposerSnapshot } from './ConversationPromptEditor';

export type FreeGameAssetSummary = {
  id: string;
  title: string;
  category: string;
  thumbnailUrl: string;
};

function buildFreeGameAssetAttachment(asset: FreeGameAssetSummary): SuperAgentResourceAttachment {
  return {
    kind: 'asset',
    id: asset.id,
    title: asset.title,
    subtitle: asset.category,
    modality: '3d',
    versionId: 'kit',
    previewUrl: asset.thumbnailUrl,
  };
}

export function collectSelectedFreeGameAssetIds(attachments: readonly SuperAgentResourceAttachment[]): Set<string> {
  return new Set(
    attachments
      .filter(item => item.kind === 'asset' && item.modality === '3d')
      .map(item => item.id),
  );
}

function stripFragmentLines(raw: string, fragment: string, assetId?: string): string {
  const needle = fragment.trim();
  const idToken = assetId?.trim() || '';
  const lines = raw.split('\n');
  const kept = lines.filter(line => {
    const trimmed = line.trim();
    if (needle && trimmed === needle) return false;
    if (idToken && (trimmed.includes(`(${idToken})`) || trimmed.includes(idToken))) return false;
    return true;
  });
  return kept.join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
}

export function appendFreeAssetPromptToSnapshot(
  snapshot: ComposerSnapshot,
  fragment: string,
  assetId?: string,
): ComposerSnapshot {
  const cleanFragment = fragment.trim();
  if (!cleanFragment) return snapshot;
  if (
    (assetId && snapshot.text.includes(assetId))
    || snapshot.text.includes(cleanFragment)
  ) {
    return snapshot;
  }
  if (!snapshot.text.trim() && snapshot.mentions.length === 0) {
    return {
      text: cleanFragment,
      segments: [{ type: 'text', text: cleanFragment }],
      mentions: [],
    };
  }
  const suffix = `${snapshot.text.endsWith('\n') || !snapshot.text ? '' : '\n'}${cleanFragment}`;
  const combined = snapshot.text + suffix;
  return {
    text: combined,
    segments: [...snapshot.segments, { type: 'text', text: suffix }],
    mentions: snapshot.mentions,
  };
}

export function removeFreeAssetPromptFromSnapshot(
  snapshot: ComposerSnapshot,
  fragment: string,
  assetId?: string,
): ComposerSnapshot {
  const nextText = stripFragmentLines(snapshot.text, fragment, assetId);
  if (nextText === snapshot.text) return snapshot;
  if (snapshot.mentions.length === 0) {
    return {
      text: nextText,
      segments: nextText ? [{ type: 'text', text: nextText }] : [],
      mentions: [],
    };
  }
  const nextSegments: SuperAgentPromptSegment[] = [];
  for (const segment of snapshot.segments) {
    if (segment.type !== 'text') {
      nextSegments.push(segment);
      continue;
    }
    const cleaned = stripFragmentLines(segment.text, fragment, assetId);
    if (cleaned) nextSegments.push({ type: 'text', text: cleaned });
  }
  return {
    text: nextText,
    segments: nextSegments,
    mentions: snapshot.mentions,
  };
}

export function toggleFreeGameAssetSelection(params: {
  prompt: string;
  asset: FreeGameAssetSummary;
  composerText: string;
  onToggleAttachment: (item: SuperAgentResourceAttachment) => boolean | void;
  onPickPrompt: (
    prompt: string,
    meta?: {
      optionsPatch?: { gameTemplate: null };
      promptMode?: 'append' | 'remove';
      assetId?: string;
    },
  ) => void;
  onApplyTemplate: () => void;
  onFocusComposer?: () => void;
}): void {
  const { prompt, asset, composerText, onToggleAttachment, onPickPrompt, onApplyTemplate, onFocusComposer } = params;
  const added = onToggleAttachment(buildFreeGameAssetAttachment(asset));
  if (added === false) {
    onPickPrompt(prompt, { promptMode: 'remove', assetId: asset.id });
    return;
  }
  if (!composerText.includes(asset.id)) {
    onPickPrompt(prompt, {
      optionsPatch: { gameTemplate: null },
      promptMode: 'append',
      assetId: asset.id,
    });
  }
  onApplyTemplate();
  onFocusComposer?.();
}
