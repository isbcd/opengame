// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { TvCanvasArtifactView } from './TvCanvasArtifactView';

vi.mock('../motion/AccountSettings', () => ({
  useAccountSummary: () => ({
    account: { activeWorkspace: { id: 'ws-1', externalWorkspaceId: 'ws-ext-1' } },
  }),
}));

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

function mountWithMessageCapture(node: React.ReactElement) {
  const messageListeners: Array<(event: MessageEvent) => void> = [];
  const origAdd = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'message' && typeof listener === 'function') {
      messageListeners.push(listener as (event: MessageEvent) => void);
    }
    return origAdd(type, listener, options);
  }) as typeof window.addEventListener);

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  activeRoot = root;
  activeContainer = container;

  const emitMessage = (event: MessageEvent) => {
    act(() => {
      for (const listener of messageListeners) {
        listener(event);
      }
    });
  };
  return { container, emitMessage };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeContainer) {
    activeContainer.remove();
    activeContainer = null;
  }
  vi.restoreAllMocks();
});

describe('TvCanvasArtifactView', () => {
  const canvasUrl = '/opentv-app/projects/proj-1/canvas/canvas-1?cloud=1&embed=studio';

  it('renders iframe with pane=1 and handles opentv:attach-nodes and opentv:super-agent', () => {
    const onAttachTvContext = vi.fn();
    const onFocusComposer = vi.fn();

    const { container, emitMessage } = mountWithMessageCapture(
      <I18nProvider>
        <TvCanvasArtifactView
          url={canvasUrl}
          title="Episode 1 Canvas"
          reloadKey={0}
          artifact={{ id: 'art-tv-1', kind: 'web', title: 'Episode 1 Canvas', url: canvasUrl }}
          onAttachTvContext={onAttachTvContext}
          onFocusComposer={onFocusComposer}
        />
      </I18nProvider>,
    );

    const iframe = container.querySelector('iframe');
    expect(iframe).toBeTruthy();
    const src = new URL(iframe!.getAttribute('src')!, window.location.origin);
    expect(src.searchParams.get('cloud')).toBe('1');
    expect(src.searchParams.get('embed')).toBe('studio');
    expect(src.searchParams.get('pane')).toBe('1');

    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe!, 'contentWindow', {
      configurable: true,
      value: fakeFrameWindow,
    });

    // Cross-origin messages must be ignored
    emitMessage(
      new MessageEvent('message', {
        origin: 'https://evil.example',
        source: fakeFrameWindow,
        data: {
          type: 'opentv:attach-nodes',
          nodes: [{ id: 'n1', type: 'image', label: 'Shot 1' }],
        },
      }),
    );
    expect(onAttachTvContext).not.toHaveBeenCalled();

    // Valid same-origin opentv:attach-nodes attaches node context, focuses composer, and ACKs
    emitMessage(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: {
          type: 'opentv:attach-nodes',
          handoffId: 'hoff-attach-1',
          projectId: 'proj-1',
          canvasId: 'canvas-1',
          nodes: [
            { id: 'n1', type: 'image', label: 'Shot 1', model: 'nano-banana-3', prompt: 'Neon alley' },
            { id: 'n2', type: 'video', label: 'Clip 1', model: 'happywan' },
          ],
        },
      }),
    );
    expect(onAttachTvContext).toHaveBeenCalledTimes(1);
    const attached = onAttachTvContext.mock.calls[0][0];
    expect(attached.kind).toBe('browser-annotation');
    expect(attached.annotation?.projectId).toBe('proj-1');
    expect(attached.annotation?.comment).toContain('Shot 1');
    expect(attached.annotation?.comment).toContain('Clip 1');
    expect(onFocusComposer).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).toHaveBeenCalledWith(
      { type: 'opentv:super-agent-ack', handoffId: 'hoff-attach-1', ok: true },
      window.location.origin,
    );

    // Valid opentv:super-agent focuses composer and replies ACK
    emitMessage(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: {
          type: 'opentv:super-agent',
          handoffId: 'hoff-chat-1',
          prompt: '',
          projectId: 'proj-1',
          canvasId: 'canvas-1',
        },
      }),
    );
    expect(onFocusComposer).toHaveBeenCalledTimes(2);
    expect(postMessageSpy).toHaveBeenCalledWith(
      { type: 'opentv:super-agent-ack', handoffId: 'hoff-chat-1', ok: true },
      window.location.origin,
    );
  });

  it('redirects to login preserving current conversation URL on opentv:auth-required', () => {
    const assignSpy = vi.fn();
    vi.spyOn(window.location, 'assign').mockImplementation(assignSpy);
    window.history.replaceState({}, '', '/chats/chat-42?tab=tv');

    const { container, emitMessage } = mountWithMessageCapture(
      <I18nProvider>
        <TvCanvasArtifactView url={canvasUrl} title="TV Canvas" reloadKey={0} />
      </I18nProvider>,
    );
    const iframe = container.querySelector('iframe')!;
    const fakeFrameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: fakeFrameWindow,
    });

    emitMessage(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'opentv:auth-required', returnPath: '/projects/proj-1/canvas/canvas-1' },
      }),
    );
    expect(assignSpy).toHaveBeenCalledWith('/auth/login?returnTo=%2Fchats%2Fchat-42%3Ftab%3Dtv');
  });

  it('mounts TV interactive story URLs and sends in-place opentv:refresh-interactive on revision updates without remounting the iframe', () => {
    const v1Url = '/opentv-app/projects/proj-ig/interactive/c-1?cloud=1&embed=studio&story=story-1&rev=rev-1';
    const v2Url = '/opentv-app/projects/proj-ig/interactive/c-1?cloud=1&embed=studio&story=story-1&rev=rev-2';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider>
          <TvCanvasArtifactView
            url={v1Url}
            title="Midnight Elevator"
            reloadKey={0}
            artifact={{
              id: 'tv-interactive:proj-ig:story-1',
              kind: 'web',
              title: 'Midnight Elevator',
              url: v1Url,
              revision: 'rev-1',
              createdAt: 1,
              updatedAt: 1,
            }}
          />
        </I18nProvider>,
      );
    });

    const iframeBefore = container.querySelector('iframe')!;
    expect(iframeBefore.getAttribute('src')).toContain('/opentv-app/projects/proj-ig/interactive/c-1?');
    expect(iframeBefore.getAttribute('src')).toContain('story=story-1');
    expect(iframeBefore.getAttribute('src')).toContain('pane=1');
    expect(iframeBefore.getAttribute('src')).not.toContain('rev=');

    const postMessageSpy = vi.fn();
    Object.defineProperty(iframeBefore, 'contentWindow', {
      configurable: true,
      value: { postMessage: postMessageSpy } as unknown as Window,
    });
    act(() => {
      iframeBefore.dispatchEvent(new Event('load'));
    });

    act(() => {
      root.render(
        <I18nProvider>
          <TvCanvasArtifactView
            url={v2Url}
            title="Midnight Elevator"
            reloadKey={0}
            artifact={{
              id: 'tv-interactive:proj-ig:story-1',
              kind: 'web',
              title: 'Midnight Elevator',
              url: v2Url,
              revision: 'rev-2',
              createdAt: 1,
              updatedAt: 2,
            }}
          />
        </I18nProvider>,
      );
    });

    const iframeAfter = container.querySelector('iframe')!;
    expect(iframeAfter).toBe(iframeBefore);
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        type: 'opentv:refresh-interactive',
        projectId: 'proj-ig',
        storyId: 'story-1',
        revision: 'rev-2',
      },
      window.location.origin,
    );

    act(() => root.unmount());
    container.remove();
  });
});
