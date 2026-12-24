const PREFIX = 'tv:interactive_drama:v1 ';
type Selection = { aspectRatio?: '9:16' | '16:9'; aspectRatioSource?: 'default' | 'explicit' };

export function tvInteractiveHandoff(options: { aspectRatio?: string; aspectRatioSource?: Selection['aspectRatioSource'] } = {}): string {
  const { aspectRatio, aspectRatioSource } = options;
  return PREFIX + JSON.stringify({
    ...(aspectRatio === '9:16' || aspectRatio === '16:9' ? { aspectRatio } : {}),
    ...(aspectRatioSource === 'default' || aspectRatioSource === 'explicit' ? { aspectRatioSource } : {}),
  });
}

export function parseTvInteractiveSelection(value?: string): Selection | undefined {
  if (typeof value !== 'string' || value.length > 256 || !value.startsWith(PREFIX)) return;
  try {
    const data = JSON.parse(value.slice(PREFIX.length));
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.keys(data).some(key => key !== 'aspectRatio' && key !== 'aspectRatioSource')) return;
    const { aspectRatio, aspectRatioSource } = data;
    if (aspectRatio !== undefined && aspectRatio !== '9:16' && aspectRatio !== '16:9') return;
    if (aspectRatioSource !== undefined && aspectRatioSource !== 'explicit' && aspectRatioSource !== 'default') return;
    return data;
  } catch {
    return;
  }
}

export function tvInteractiveGuidance(value?: string): string | undefined {
  const selection = parseTvInteractiveSelection(value);
  if (!selection) return;
  return [
    'This turn is a TV interactive drama. First load the tv skill and read references/interactive-drama.md.',
    'Never call adapt_drama, even for 改编, 翻拍, remakes or attached scripts.',
    selection.aspectRatioSource === 'explicit' && selection.aspectRatio
      ? `Use the selected aspect ratio ${selection.aspectRatio} exactly.`
      : `Honor the aspect ratio in the user prompt, otherwise default to ${selection.aspectRatio ?? '9:16'}.`,
    'At zero generation spend create a TV project with scenario="interactive-drama" and author the branching story with cast, production, characterIds and timed choiceTrigger with a valid timeout destination.',
    'Run the read-only interactive_audit and fix all errors until it passes. Then show the workbench using opendesign_present(target="artifact", studio="tv", projectId, storyId).',
  ].join(' ');
}
