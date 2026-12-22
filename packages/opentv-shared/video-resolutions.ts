/** AMR can send either an array or a capability with a values array. */
export function cloudVideoResolutions(model: string, capability?: unknown): string[] {
  const raw = Array.isArray(capability) ? capability : (capability as { values?: unknown })?.values;
  const tiers = Array.isArray(raw)
    ? [...new Set(raw.filter((v): v is string => typeof v === 'string' && /^[1-9]\d{1,4}p$/i.test(v))
      .map(v => v.toLowerCase()))]
    : [];
  const bare = model.replace(/^opendesign:/, '');
  if (bare === 'kling-4.5-preview') {
    const priced = ['480p', '1080p'].filter(tier => tiers.includes(tier));
    return priced.length ? priced : ['480p', '1080p'];
  }
  if (bare === 'minimax-h3' && tiers.length) {
    return ['768p', ...tiers.filter(tier => tier !== '720p' && tier !== '768p')];
  }
  // Both the dock and the generation planner use the first entry as the default.
  return tiers.sort((a, b) => a === '720p' ? -1 : b === '720p' ? 1 : parseInt(a) - parseInt(b));
}

export function defaultVideoResolution(model: string, requested?: string, tiers = cloudVideoResolutions(model)) {
  if (model.replace(/^opendesign:/, '') === 'minimax-h3' && (!requested || requested.toLowerCase() === '720p')) {
    return '768p';
  }
  return requested?.trim().toLowerCase() || tiers[0] || '720p';
}
