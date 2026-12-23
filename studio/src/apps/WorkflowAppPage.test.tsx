// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_APPS,
  DRAMA_AD_MODEL_PRESETS,
  workflowAppsApiPath,
  workflowAssetContentPath,
  type WorkflowAppRunRecord,
} from '../../../shared/workflow-apps';
import { I18nProvider } from '../i18n/I18n';
import { invalidateGatewayCache } from '../motion/gatewayClient';
import { WorkflowAppPage } from './WorkflowAppPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function makeSampleRun(overrides: Partial<WorkflowAppRunRecord> = {}): WorkflowAppRunRecord {
  const now = new Date().toISOString();
  return {
    runId: 'run_test_001',
    batchId: 'batch_test_01',
    appSlug: 'drama-ad',
    workspaceId: 'ws-1',
    userId: 'user-1',
    title: 'Alien & Crispy Yam Chips',
    mode: 'confirm_turnaround',
    status: 'awaiting_confirmation',
    currentStep: 'confirm_turnaround',
    input: { title: 'Alien & Crispy Yam Chips', script: 'Girl: Test\nAlien: Ready', modelPresetId: 'seedance25' },
    state: {
      steps: [
        { id: 'plan', label: 'Script breakdown & storyboard', kind: 'llm', status: 'succeeded', summary: '2 characters · 6 shots' },
        { id: 'turnaround', label: 'Character turnaround sheet', kind: 'image', status: 'succeeded', summary: 'Turnaround V1 ready' },
        { id: 'confirm_turnaround', label: 'Confirm turnaround sheet', kind: 'checkpoint', status: 'awaiting_confirmation' },
      ],
      turnaround: {
        version: 1,
        prompt: '3:2 sheet',
        status: 'succeeded',
        url: workflowAssetContentPath('a1', 'v1'),
        versions: [{ version: 1, prompt: '3:2 sheet', url: workflowAssetContentPath('a1', 'v1'), createdAt: now }],
      },
      outputs: {
        turnaround: {
          slot: 'turnaround',
          label: 'Turnaround V1',
          kind: 'image',
          mimeType: 'image/png',
          url: workflowAssetContentPath('a1', 'v1'),
        },
        subtitles: {
          slot: 'subtitles',
          label: 'Subtitles',
          kind: 'subtitle',
          mimeType: 'text/plain',
          url: workflowAppsApiPath('/drama-ad/runs/run_test_001/artifacts/subtitles'),
        },
      },
      traces: [
        {
          id: 'trace_1',
          stepId: 'plan',
          operation: 'atomic_llm',
          model: 'deepseek-v3',
          requestId: 'run_test_001:llm_plan',
          status: 'succeeded',
          startedAt: now,
        },
      ],
    },
    errorMessage: null,
    creditsCharged: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  invalidateGatewayCache();
  vi.restoreAllMocks();
});

describe('WorkflowAppPage (V1 3-column Feed Drama Ad Workbench)', () => {
  it('renders 3-column workbench, submits batch with USD estimate, and confirms turnaround', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const createdRun = makeSampleRun();
    const resumedRun = makeSampleRun({ status: 'running', currentStep: 'shots' });
    const appsRoot = workflowAppsApiPath();
    const dramaRunsPath = workflowAppsApiPath('/drama-ad/runs');
    const dramaBootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');
    const confirmPath = workflowAppsApiPath('/drama-ad/runs/run_test_001/confirm');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push({ method, url });

        if (url === appsRoot && method === 'GET') {
          return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
        }
        if (url === dramaBootstrapPath && method === 'GET') {
          return Response.json({
            bootstrap: {
              workspaceId: 'ws-1',
              userId: 'user-1',
              role: 'owner',
              concurrencyLimit: 3,
              activeRuns: 0,
              todayCompleted: 4,
              modelPresets: DRAMA_AD_MODEL_PRESETS,
            },
          });
        }
        if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
          return Response.json({ runs: [] });
        }
        if (url === dramaRunsPath && method === 'POST') {
          return Response.json({ batchId: 'batch_test_01', runs: [createdRun] }, { status: 201 });
        }
        if (url === confirmPath && method === 'POST') {
          return Response.json({ run: resumedRun }, { status: 200 });
        }
        return Response.json({ error: `Unexpected ${method} ${url}` }, { status: 404 });
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Script Intake');
    expect(container.textContent).toContain('24h Queue');
    expect(container.textContent).toContain('$0.08');

    const submitButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generate turnarounds & queue'),
    );
    expect(submitButton).toBeTruthy();

    await act(async () => {
      submitButton!.click();
    });

    expect(calls.some((c) => c.method === 'POST' && c.url === dramaRunsPath)).toBe(true);
    expect(container.textContent).toContain('Approve all');

    const confirmButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Confirm turnaround & render 6 videos'),
    );
    expect(confirmButton).toBeTruthy();

    await act(async () => {
      confirmButton!.click();
    });

    expect(calls.some((c) => c.method === 'POST' && c.url === confirmPath)).toBe(true);
  });

  it('reuses CreationModelPicker from live catalog and submits chosen imageModel & videoModel', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const createdRun = makeSampleRun();
    const appsRoot = workflowAppsApiPath();
    const dramaRunsPath = workflowAppsApiPath('/drama-ad/runs');
    const dramaBootstrapPath = workflowAppsApiPath('/drama-ad/bootstrap');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url === appsRoot && method === 'GET') {
          return Response.json({ apps: BUILTIN_WORKFLOW_APPS });
        }
        if (url === dramaBootstrapPath && method === 'GET') {
          return Response.json({
            bootstrap: {
              workspaceId: 'ws-1',
              userId: 'user-1',
              role: 'owner',
              concurrencyLimit: 3,
              activeRuns: 0,
              todayCompleted: 0,
              modelPresets: DRAMA_AD_MODEL_PRESETS,
            },
          });
        }
        if (url.startsWith(`${dramaRunsPath}?`) && method === 'GET') {
          return Response.json({ runs: [] });
        }
        if (url.includes('/models/capabilities') || url.includes('/models/status')) {
          return Response.json({
            providers: [
              {
                id: 'opendesign',
                label: 'OpenDesign',
                enabled: true,
                configured: true,
                available: true,
                credentialSource: 'environment',
                verification: 'verified',
                reason: 'Ready',
                plan: 'pro',
                mediaEntitlement: 'included',
              },
            ],
            agents: [],
            routes: {},
            capabilities: [],
          });
        }
        if ((url.includes('/models/catalog') || /\/models(?:\?|$)/.test(url)) && method === 'GET') {
          return Response.json({
            mode: 'opendesign',
            models: [
              {
                id: 'opendesign:seedream-5.0-flash',
                provider: 'opendesign',
                modelId: 'seedream-5.0-flash',
                label: 'Seedream 5.0 Flash',
                modality: 'image',
                source: 'live',
                mode: 'text-to-image',
              },
              {
                id: 'opendesign:magi-2',
                provider: 'opendesign',
                modelId: 'magi-2',
                label: 'Magi 2',
                modality: 'video',
                source: 'live',
                mode: 'text-to-video',
              },
            ],
          });
        }
        if (url === dramaRunsPath && method === 'POST') {
          postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({ batchId: 'batch_picker_01', runs: [createdRun] }, { status: 201 });
        }
        return Response.json({}, { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkflowAppPage slug="drama-ad" />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.textContent).toContain('Turnaround image model');
    expect(container.textContent).toContain('Seedream 5.0 Flash');
    expect(container.textContent).toContain('Magi 2');

    const submitButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generate turnarounds & queue'),
    );
    expect(submitButton).toBeTruthy();

    await act(async () => {
      submitButton!.click();
    });

    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0].imageModel).toBe('seedream-5.0-flash');
    expect(postedBodies[0].videoModel).toBe('magi-2');
  });
});
