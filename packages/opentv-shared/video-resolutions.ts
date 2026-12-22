function height(tier: string) {
  return tier.endsWith('k') ? parseFloat(tier) * 540 : parseInt(tier, 10);
}

// AMR can send either an array or a capability with values and an explicit default.
// Keep the preferred entry first for both the dock and the generation planner.
export function cloudVideoResolutions(model: string, capability?: unknown, defaultResolution?: unknown): string[] {
  const config = capability as { values?: unknown; default?: unknown } | undefined;
  const raw = Array.isArray(capability) ? capability : config?.values;
  const declared = defaultResolution ?? config?.default;
  const preferred = typeof declared === 'string' ? declared.trim().toLowerCase() : '';
  const bare = model.replace(/^opendesign:/, '');
  const tiers = new Set<string>();
  if (Array.isArray(raw)) {
    for (const value of raw) {
      const tier = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (!/^(?:[1-9]\d{1,4}p|[1-9]\d?(?:\.\d+)?k)$/.test(tier)) continue;
      if (bare === 'kling-4.5-preview' && tier !== '480p' && tier !== '1080p') continue;
      tiers.add(bare === 'minimax-h3' && tier === '720p' ? '768p' : tier);
    }
  }
  if (bare === 'kling-4.5-preview' && !tiers.size) {
    tiers.add('480p');
    tiers.add('1080p');
  }
  const first = bare === 'minimax-h3' && tiers.has('768p') ? '768p' : tiers.has(preferred) ? preferred : '720p';
  return [...tiers].sort((a, b) => a === first ? -1 : b === first ? 1 : height(a) - height(b));
}

export function defaultVideoResolution(model: string, requested?: string, tiers = cloudVideoResolutions(model)) {
  if (model.replace(/^opendesign:/, '') === 'minimax-h3' && (!requested || requested.toLowerCase() === '720p')) {
    return '768p';
  }
  return requested?.trim().toLowerCase() || tiers[0] || '720p';
}
