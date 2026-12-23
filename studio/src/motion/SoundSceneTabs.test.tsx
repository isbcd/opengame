// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { SoundSceneTabs } from './SoundSceneTabs';

describe('SoundSceneTabs', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders all 7 peer tabs in one flat row with live and clickable muted Soon states', async () => {
    const onSelectTab = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <SoundSceneTabs activeTab="music" onSelectTab={onSelectTab} />
        </I18nProvider>,
      );
    });

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button[data-sound-tab]')];
    expect(buttons.map(b => b.dataset.soundTab)).toEqual([
      'music',
      'sfx',
      'speech',
      'voice-clone',
      'voice-changer',
      'dubbing',
      'stems',
    ]);
    expect(buttons.filter(b => b.dataset.status === 'live')).toHaveLength(3);
    expect(buttons.filter(b => b.dataset.status === 'soon')).toHaveLength(4);
    expect(buttons.every(b => !b.disabled)).toBe(true);

    const dubbingBtn = host.querySelector<HTMLButtonElement>('button[data-sound-tab="dubbing"]')!;
    await act(async () => { dubbingBtn.click(); });
    expect(onSelectTab).toHaveBeenCalledWith('dubbing');
  });
});
