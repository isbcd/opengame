const EMBED_STORAGE_KEY = 'opentv.studio.embed';
const ARTIFACT_PANE_STORAGE_KEY = 'opentv.studio.artifactPane';

let cachedStudioEmbed: boolean | null = null;
let cachedArtifactPane: boolean | null = null;

export function isStudioEmbed(): boolean {
  if (cachedStudioEmbed !== null) return cachedStudioEmbed;
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('embed') === 'studio') {
      window.sessionStorage?.setItem(EMBED_STORAGE_KEY, '1');
      cachedStudioEmbed = true;
      return true;
    }
    if (window.self !== window.top && window.sessionStorage?.getItem(EMBED_STORAGE_KEY) === '1') {
      cachedStudioEmbed = true;
      return true;
    }
  } catch {
    // Ignore storage restriction.
  }
  cachedStudioEmbed = false;
  return false;
}

/**
 * Returns true only when OpenTV Studio is embedded inside SuperAgent's right-hand
 * split-pane artifact viewer (`embed=studio&pane=artifact`), distinguishing it
 * from the standalone full-page TV Studio route (`/studios/tv`).
 */
export function isArtifactPaneEmbed(): boolean {
  if (cachedArtifactPane !== null) return cachedArtifactPane;
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const pane = params.get('pane');
    if (pane === 'artifact') {
      window.sessionStorage?.setItem(ARTIFACT_PANE_STORAGE_KEY, '1');
      cachedArtifactPane = true;
      return true;
    }
    // Explicit studio entry without `pane=artifact` belongs to standalone TV Studio.
    if (params.get('embed') === 'studio') {
      window.sessionStorage?.removeItem(ARTIFACT_PANE_STORAGE_KEY);
      cachedArtifactPane = false;
      return false;
    }
    if (window.self !== window.top && window.sessionStorage?.getItem(ARTIFACT_PANE_STORAGE_KEY) === '1') {
      cachedArtifactPane = true;
      return true;
    }
  } catch {
    // Ignore storage restriction.
  }
  cachedArtifactPane = false;
  return false;
}

export function resetStudioEmbedCache(): void {
  cachedStudioEmbed = null;
  cachedArtifactPane = null;
}
