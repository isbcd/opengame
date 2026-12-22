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

function stripFragmentLines(raw: string, fragment: string): string {
  const needle = fragment.trim();
  if (!needle) return raw;
  const lines = raw.split('\n');
  const kept = lines.filter(line => line.trim() !== needle);
  return kept.length === lines.length ? raw : kept.join('\n');
}

function containsFragmentLine(raw: string, fragment: string): boolean {
  const needle = fragment.trim();
  if (!needle) return false;
  return raw.split('\n').some(line => line.trim() === needle);
}

function serializePromptSegments(segments: readonly SuperAgentPromptSegment[]): string {
  return segments
    .map(segment => (segment.type === 'mention' ? `@${segment.label}` : segment.text))
    .join('');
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
  _assetId?: string,
): ComposerSnapshot {
  if (!containsFragmentLine(snapshot.text, fragment)) return snapshot;
  if (snapshot.mentions.length === 0) {
    const nextText = stripFragmentLines(snapshot.text, fragment)
      .replace(/^\n+|\n+$/g, '')
      .replace(/\n{3,}/g, '\n\n');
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
    const cleaned = stripFragmentLines(segment.text, fragment);
    if (!cleaned) continue;
    const previous = nextSegments[nextSegments.length - 1];
    if (previous?.type === 'text') {
      nextSegments[nextSegments.length - 1] = { type: 'text', text: previous.text + cleaned };
    } else {
      nextSegments.push({ type: 'text', text: cleaned });
    }
  }
  for (const segment of nextSegments) {
    if (segment.type === 'text') {
      segment.text = segment.text.replace(/\n{3,}/g, '\n\n');
    }
  }
  const first = nextSegments[0];
  if (first?.type === 'text') first.text = first.text.replace(/^\n+/, '');
  const last = nextSegments[nextSegments.length - 1];
  if (last?.type === 'text') last.text = last.text.replace(/\n+$/, '');
  const compactSegments = nextSegments.filter(segment => segment.type !== 'text' || segment.text.length > 0);
  return {
    text: serializePromptSegments(compactSegments),
    segments: compactSegments,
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
    if (containsFragmentLine(composerText, prompt)) {
      onPickPrompt(prompt, { promptMode: 'remove', assetId: asset.id });
    }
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
