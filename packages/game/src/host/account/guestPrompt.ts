import type { EntitlementAttributionContext } from '../../../../../studio/src/motion/entitlementModalBus.ts';
import { getGameHost } from '../binding.ts';
import type { BoundGameHost } from '../types.ts';

/**
 * Production asks guests to confirm sign-in in the "Sign in to continue creating" dialog
 * before liking, disliking or sending a prompt. Set to false to keep the direct shell
 * sign-in in the mounted Game; every caller then starts sign-in immediately.
 */
export const GUEST_SIGN_IN_PROMPT = true;

/** `retry` keeps the dialog open, `failed` also shows the production sign-in error. */
export type GuestSignInOutcome = 'success' | 'redirect' | 'retry' | 'failed';

export interface GuestSignInStart {
  readonly signal: AbortSignal;
  /** Shows the production "Connecting…" state before a full-page sign-in. */
  readonly redirecting: () => void;
}

export interface GuestPrompt {
  readonly hookId: string;
  readonly entryId: string;
  readonly attribution?: EntitlementAttributionContext;
  readonly draftPreserved?: boolean;
  /** Runs synchronously from the dialog's click so a sign-in window keeps the user gesture. */
  readonly start: (options: GuestSignInStart) => Promise<GuestSignInOutcome>;
  /** The guest dismissed the dialog without signing in. */
  readonly cancel: () => void;
}

export type ActiveGuestPrompt = GuestPrompt & { readonly id: number };

type Slot = { current: ActiveGuestPrompt | null; next: number; listeners: Set<() => void> };
const slots = new WeakMap<BoundGameHost, Slot>();

function slot(host = getGameHost()) {
  const existing = slots.get(host);
  if (existing) return existing;
  const state: Slot = { current: null, next: 0, listeners: new Set() };
  host.signal.addEventListener('abort', () => {
    state.current = null;
    state.listeners.clear();
    slots.delete(host);
  }, { once: true });
  slots.set(host, state);
  return state;
}

function publish(state: Slot) {
  for (const listener of state.listeners) listener();
}

/** Opens the dialog. Returns false when it is disabled or not mounted, so the caller signs in directly. */
export function showGuestPrompt(prompt: GuestPrompt): boolean {
  if (!GUEST_SIGN_IN_PROMPT) return false;
  const state = slot();
  if (!state.listeners.size) return false;
  const previous = state.current;
  state.current = { ...prompt, id: ++state.next };
  // Like production, a newer request replaces the open dialog and cancels its intent.
  previous?.cancel();
  publish(state);
  return true;
}

export function readGuestPrompt(host: BoundGameHost): ActiveGuestPrompt | null {
  return slot(host).current;
}

export function closeGuestPrompt(host: BoundGameHost, id: number) {
  const state = slot(host);
  if (state.current?.id !== id) return;
  state.current = null;
  publish(state);
}

export function subscribeGuestPrompt(host: BoundGameHost, listener: () => void) {
  const { listeners } = slot(host);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
