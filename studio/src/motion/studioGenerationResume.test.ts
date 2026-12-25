// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armGuestStudioAutoSubmit, cancelAuthPendingIntent, savePersistedStudioDraft } from './authRecoveryStore';
import { prepareGenerationResume, consumeGenerationResume } from './studioGenerationResume';
import { setPrivateSwrIdentity } from './swrCache';

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, run: () => void) => run() } });
  history.replaceState(null, '', '/create');
});
afterEach(() => {
  setPrivateSwrIdentity(null);
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe.each(['image', 'audio'] as const)('%s guest generation', modality => {
  const draft = { modality, prompt: 'Morning', references: [], parameters: { style: 'original' } };
  const key = modality + '/draft';
  const submit = vi.fn();
  const balance = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    savePersistedStudioDraft(key, draft);
  });
  const click = () => prepareGenerationResume(key, 'model', draft);
  const consume = (low = false, current = draft) =>
    consumeGenerationResume(key, 'model', current, low, submit, balance);

  it.each(['popup', 'redirect'] as const)('consumes one %s click across duplicate callbacks, tabs and reloads', async mode => {
    const resume = click();
    cancelAuthPendingIntent();
    if (mode === 'popup') setPrivateSwrIdentity({ userId: 'first' });
    resume(mode);
    const copy = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!).map(name => [name, sessionStorage.getItem(name)!]);
    setPrivateSwrIdentity({ userId: 'first' });
    await consume();
    resume(mode);
    await consume();
    for (const [name, value] of copy) sessionStorage.setItem(name, value);
    await consume();
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it.each(['dismiss', 'switch', 'edit', 'navigate', 'balance', 'failed'])('never retries after %s', async reason => {
    const resume = click();
    setPrivateSwrIdentity({ userId: 'first' });
    if (reason !== 'dismiss' && reason !== 'failed') resume('popup');
    if (reason === 'switch') setPrivateSwrIdentity({ userId: 'second' });
    if (reason === 'navigate') history.pushState(null, '', '/other');
    await consume(reason === 'balance', reason === 'edit' ? { ...draft, prompt: 'Changed' } : draft);
    await consume();
    expect(submit).not.toHaveBeenCalled();
    expect(balance).toHaveBeenCalledTimes(reason === 'balance' ? 1 : 0);
  });
  it('rejects a draft edited while waiting for the other tab', async () => {
    const lock = Promise.withResolvers<void>();
    vi.stubGlobal('navigator', { locks: { request: async (_name: string, run: () => void) => {
      await lock.promise;
      run();
    } } });
    const resume = click();
    setPrivateSwrIdentity({ userId: 'first' });
    resume('popup');
    const pending = consume();
    savePersistedStudioDraft(key, { ...draft, parameters: { style: 'edited' } });
    lock.resolve();
    await pending;
    expect(submit).not.toHaveBeenCalled();
  });

  it('leaves legacy redirect submission synchronous', () => {
    armGuestStudioAutoSubmit(key, 'model');
    void consume();
    expect(submit).toHaveBeenCalledOnce();
  });
});
