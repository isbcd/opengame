import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentRuntimeDirectory } from '../../../../../shared/agent-runtimes.ts';
import type { AgentDirectory, LocalAgent } from '../../../../../shared/local-agents.ts';
import { gameAccount } from '../account/index.ts';
import { getGameHost, isCurrentGameHost } from '../binding.ts';
import { gatewayRequest } from './client.ts';
import { applyPilotModels, shellCatalog } from './models.ts';

const listeners = new Map<() => void, 'agents' | 'runtimes'>();
const lastPickerReturn = new WeakMap<ReturnType<typeof getGameHost>, number>();
const FRESH_MS = 5_000;

export function notifyRuntimesChanged() {
  for (const refresh of listeners.keys()) refresh();
}

export function useCloudPickerReturns(open: boolean) {
  const host = getGameHost();
  useEffect(() => {
    if (!open) return;
    const doc = host.root.ownerDocument;
    const resume = () => {
      if (!isCurrentGameHost(host) || doc.visibilityState !== 'visible') return;
      const now = performance.now();
      if (now - (lastPickerReturn.get(host) ?? -Infinity) < FRESH_MS) return;
      lastPickerReturn.set(host, now);
      for (const [refresh, key] of listeners) {
        if (key === 'runtimes') refresh();
      }
    };
    doc.defaultView?.addEventListener('focus', resume);
    doc.addEventListener('visibilitychange', resume);
    return () => {
      doc.defaultView?.removeEventListener('focus', resume);
      doc.removeEventListener('visibilitychange', resume);
    };
  }, [host, open]);
}

export const notifyAgentsChanged = notifyRuntimesChanged;

export async function openAgentRuntimesSettings() {
  const result = await getGameHost().chrome.openSettings({ section: 'agents' });
  if (!result.ok) throw new Error('Agent settings unavailable');
}

export async function inspectBridgeAgent(runtimeId: string, agentId: string) {
  const bridge = encodeURIComponent(runtimeId.replace(/^bridge:/, ''));
  const agent = await gatewayRequest<LocalAgent>(`agent-runtimes/bridge/${bridge}/inspect/${encodeURIComponent(agentId)}`, 'POST', {});
  notifyRuntimesChanged();
  return agent;
}

function useDirectory<T extends AgentDirectory | AgentRuntimeDirectory>(path: string, key: 'agents' | 'runtimes') {
  const { account, models } = getGameHost();
  const owner = useSyncExternalStore(account.subscribe, account.owner);
  const [revision, bump] = useState(0);
  const freshUntil = useRef(0);
  const refresh = useCallback((options?: { force?: boolean }) => {
    if (options?.force === false && Date.now() < freshUntil.current) return;
    bump(value => value + 1);
  }, []);
  const [state, setState] = useState<{ data: T | null; owner: string | null; error: boolean; loading: boolean }>({
    data: null, owner, error: false, loading: !!owner || key === 'runtimes',
  });
  useEffect(() => {
    if (key !== 'runtimes' || !owner) return;
    const store = gameAccount();
    let plan = store.billing.read().plan;
    return store.subscribeView(() => {
      if (store.owner() !== owner) return;
      const next = store.billing.read().plan;
      if (!next || next === plan) return;
      const previous = plan;
      plan = next;
      if (previous) refresh();
    });
  }, [key, owner, refresh]);
  useEffect(() => {
    listeners.set(refresh, key);
    const off = key === 'runtimes' ? models?.on('catalogChanged', () => refresh()) : undefined;
    return () => { off?.(); listeners.delete(refresh); };
  }, [refresh, models, key]);
  useEffect(() => {
    if (!owner && key === 'agents') {
      setState({ data: null, owner, error: false, loading: false });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setState(prev => {
      const data = prev.owner === owner ? prev.data : null;
      return { owner, data, loading: key === 'agents' || !data, error: false };
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (retry: boolean) => {
      try {
        const [data, catalog] = await Promise.all([
          gatewayRequest<T & Record<typeof key, unknown>>(path, 'GET', undefined, { signal }),
          key === 'runtimes' ? shellCatalog(models, revision > 0) : undefined,
        ]);
        if (!Array.isArray(data?.[key])) throw new Error('Invalid Agent directory');
        if (signal.aborted) return;
        if ('runtimes' in data) applyPilotModels(data as AgentRuntimeDirectory, catalog);
        freshUntil.current = Date.now() + FRESH_MS;
        setState({ data, owner, loading: false, error: false });
      } catch {
        if (signal.aborted) return;
        if (retry) timer = setTimeout(() => void read(false), 1500);
        else setState(prev => ({ ...prev, loading: false, error: !prev.data }));
      }
    };
    void read(key === 'runtimes');
    return () => { clearTimeout(timer); controller.abort(); };
  }, [owner, path, key, revision, models]);
  return { ...state, data: state.owner === owner ? state.data : null, refresh };
}

export const useAgentRuntimes = () => useDirectory<AgentRuntimeDirectory>('agent-runtimes', 'runtimes');
export const useLocalAgents = () => useDirectory<AgentDirectory>('settings/agents', 'agents');
