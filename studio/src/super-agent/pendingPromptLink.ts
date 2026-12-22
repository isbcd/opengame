import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
import { getPrivateSwrIdentity } from '../motion/swrCache';
import { generateId } from '../utils/generateId';
import { guestLogoutRevision, PENDING_PROMPT_LINK_KEY } from '../utils/guestSendDraftSession';
import { readSuperAgentPromptLink, SUPER_AGENT_PROMPT_PARAMS, withoutSuperAgentPromptLink } from './superAgentPromptLink';

type PendingLink = {
  visit: string;
  owner: string | null;
  logout: string | null;
  path: string;
  params: string;
};

function readPending(): PendingLink | null {
  try {
    const raw = readStorage('session', PENDING_PROMPT_LINK_KEY);
    return raw ? JSON.parse(raw) as PendingLink : null;
  } catch {
    // fail-open: an unreadable session cannot restore a previous visit.
    return null;
  }
}

function storePending(record: PendingLink | null) {
  try {
    writeStorage('session', PENDING_PROMPT_LINK_KEY, record && JSON.stringify(record));
    return record === null || readPending()?.visit === record.visit;
  } catch {
    // fail-open: keep the URL until settlement if storage is unavailable.
    return false;
  }
}

function promptParams(url: URL) {
  const params = new URLSearchParams();
  for (const key of SUPER_AGENT_PROMPT_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null) params.set(key, value);
  }
  return params.toString();
}

export function openPendingPromptLink() {
  const url = currentGameUrl();
  const owner = getPrivateSwrIdentity();
  const logout = guestLogoutRevision();
  // Mode alone selects a Studio page. Only an explicit link supersedes a reload.
  const fresh = SUPER_AGENT_PROMPT_PARAMS.some(key => key !== 'mode' && url.searchParams.has(key));
  const record = fresh
    ? { visit: generateId(), owner, logout, path: url.pathname, params: promptParams(url) }
    : readPending();
  if (!record) return;
  const link = typeof record.params === 'string' && readSuperAgentPromptLink(record.params);
  if (!link || typeof record.visit !== 'string' || record.logout !== logout
    || (record.owner !== null && record.owner !== owner)) {
    storePending(null);
    if (fresh) replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    return;
  }
  if (record.path !== url.pathname) return;
  const stored = !fresh || storePending(record);
  if (fresh) {
    if (stored) replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    else storePending(null);
  }
  const retire = () => {
    if (stored) {
      if (readPending()?.visit === record.visit) storePending(null);
      return;
    }
    const current = currentGameUrl();
    if (current.pathname === record.path && promptParams(current) === record.params) {
      replaceGameUrl(withoutSuperAgentPromptLink(current.href));
    }
  };
  return { link, retire, visit: record.visit };
}
