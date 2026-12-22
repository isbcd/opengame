// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { DesignSystemPalettePopover, resetDesignSystemsPaletteCache } from './DesignSystemPalettePopover';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  resetDesignSystemsPaletteCache();
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  resetDesignSystemsPaletteCache();
});

describe('DesignSystemPalettePopover', () => {
  it('loads presets from the Studio catalog route (/motion-api/design/catalog/systems) and opens CloudDesignSystemsModal on Preview all', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/motion-api/design/catalog/systems/linear-precision')) {
        return new Response(JSON.stringify({
          system: {
            id: 'linear-precision',
            title: 'Linear Precision',
            category: 'SaaS',
            description: 'High-contrast dark productivity UI',
            swatches: ['#09090b', '#6366f1', '#f4f4f5'],
            previewUrl: null,
            designMd: '# Linear Precision Guide',
            tokensCss: ':root { --brand: #6366f1; }',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('/motion-api/design/catalog/systems')) {
        return new Response(JSON.stringify({
          systems: [
            {
              id: 'editorial-ink',
              title: 'Editorial Ink',
              category: 'Editorial',
              description: 'Warm serif layout system',
              swatches: ['#faf8f5', '#1c1917', '#b45309'],
              previewUrl: null,
            },
            {
              id: 'linear-precision',
              title: 'Linear Precision',
              category: 'SaaS',
              description: 'High-contrast dark productivity UI',
              swatches: ['#09090b', '#6366f1', '#f4f4f5'],
              previewUrl: null,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onSelect = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      const [selected, setSelected] = useState<{ id: string; name: string } | null>(null);
      return (
        <I18nProvider initialLocale="en">
          <DesignSystemPalettePopover
            open={open}
            onOpenChange={setOpen}
            selectedId={selected?.id ?? null}
            selectedName={selected?.name ?? null}
            onSelect={sys => {
              setSelected(sys);
              onSelect(sys);
            }}
          />
        </I18nProvider>
      );
    }

    await act(async () => root.render(<Harness />));
    await flushUi();

    expect(fetchMock).toHaveBeenCalledWith(
      '/motion-api/design/catalog/systems',
      expect.any(Object),
    );
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map(el => el.textContent)).toEqual([
      expect.stringContaining('No design system'),
      expect.stringContaining('Editorial Ink'),
      expect.stringContaining('Linear Precision'),
    ]);

    // Hover the second preset so previewSystem points to linear-precision, then click Preview all.
    const linearOption = options.find(el => el.textContent?.includes('Linear Precision'))!;
    await act(async () => {
      linearOption.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      linearOption.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });
    const previewAllBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      el => el.textContent?.trim() === 'Preview all',
    )!;
    expect(previewAllBtn).toBeTruthy();
    await act(async () => previewAllBtn.click());
    await flushUi();

    // Shared CloudDesignSystemsModal opens initialized to linear-precision and loads DESIGN.md.
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Linear Precision');
    expect(dialog.textContent).toContain('# Linear Precision Guide');

    // Clicking the modal's primary select action chooses the preset and closes the modal.
    const useBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      el => el.textContent?.includes('Use') || el.textContent?.includes('Create with'),
    )!;
    expect(useBtn).toBeTruthy();
    await act(async () => useBtn.click());
    await flushUi();

    expect(onSelect).toHaveBeenCalledWith({ id: 'linear-precision', name: 'Linear Precision' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('falls back to /api/design/design-systems when the local catalog route is unavailable and invokes custom onPreviewAll', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/motion-api/design/catalog/systems')) {
        return new Response('Not found', { status: 404 });
      }
      if (url === '/api/design/design-systems') {
        return new Response(JSON.stringify({
          designSystems: [
            {
              id: 'swiss-grid',
              name: 'Swiss Grid',
              category: 'Minimal',
              description: 'Crisp modular grid',
              swatches: ['#ffffff', '#111111', '#ef4444'],
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onPreviewAll = vi.fn();
    const onOpenChange = vi.fn();
    await act(async () => root.render(
      <I18nProvider initialLocale="zh-CN">
        <DesignSystemPalettePopover
          open
          onOpenChange={onOpenChange}
          onSelect={vi.fn()}
          onPreviewAll={onPreviewAll}
        />
      </I18nProvider>,
    ));
    await flushUi();

    expect(document.body.textContent).toContain('Swiss Grid');
    const previewAllBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      el => el.textContent?.trim() === '预览全部',
    )!;
    expect(previewAllBtn).toBeTruthy();
    await act(async () => previewAllBtn.click());

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onPreviewAll).toHaveBeenCalledWith('swiss-grid');
  });
});
