import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const src = fileURLToPath(new URL('../web/src/', import.meta.url));
let browser, script;

before(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: src, loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ReactFlowProvider } from '@xyflow/react';
        import { NodeFrame } from './components/canvas/nodes/NodeFrame';
        import { initializeStore, useAppStore as store } from './store/useAppStore';
        import { switchWorkspace } from './api/cloud';
        import { workflowJob } from './api/cloudJobs';
        import { api } from './api/client';
        switchWorkspace('workspace');
        const mount = initializeStore({ get: () => null, set() {} });
        mount.setLocale('en-US');
        store.setState({
          activeProjectId: 'p', activeCanvasId: 'a', route: 'workspace',
          loadAgentTasks: async () => {}, loadSessions: async () => {},
          openProjectIds: ['cached', 'p'], projects: [{ id: 'cached', activeCanvasId: 'a' }],
        });
        const row = { id: 'j', nodeId: 'n', runId: 'r', projectId: 'p', canvasId: 'a',
          status: 'failed', runCreatedAt: new Date().toISOString() };
        const send = props => store.getState().handleAppEvent({
          type: 'job:progress', payload: { job: workflowJob({ ...row, ...props }) },
        });
        api.getCanvas = async () => { throw Error('offline'); };
        api.listJobs = async projectId => [workflowJob({ ...row, projectId })];
        Object.assign(window, { store, send, mount });
        createRoot(document.querySelector('#root')).render(
          <ReactFlowProvider><NodeFrame id="n" nodeType="image" selected={false}
            data={{status:'completed',label:'Previous image'}}>
            <img alt="Previous result" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="/>
          </NodeFrame></ReactFlowProvider>);
      `,
    },
    tsconfig: src + '../tsconfig.json', bundle: true, write: false, format: 'esm',
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'empty', '.svg': 'empty' },
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => browser?.close());

async function fixture(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ type: 'module', content: script });
  await page.locator('img[alt="Previous result"]').waitFor({ state: 'attached' });
  return page;
}

async function feedback(page) {
  // Allow the 200 ms run aggregation window to expire before asserting absence.
  await page.waitForTimeout(350);
  return page.evaluate(() => ({
    messages: window.store.getState().toasts.map(item => item.message),
    strip: document.querySelector('.otv-node-error-strip')?.textContent ?? '',
  }));
}

for (const [locale, expected] of [['en-US', 'Generation failed. Please try again.'], ['zh-CN', '生成失败，请重试']]) {
  test('provider diagnostics never reach the toast or node in ' + locale, async t => {
    const page = await fixture(t);
    await page.evaluate(locale => {
      window.mount.setLocale(locale);
      window.send({ errorCode: 'PRIVATE_CODE', errorMessage: '内部记录 incident-123 invalid API key FFmpeg' });
    }, locale);
    assert.deepEqual(await feedback(page), { messages: [expected], strip: expected });
  });
}

test('defer a failure until its canvas is visible and clear the toast when leaving', async t => {
  const page = await fixture(t);
  await page.evaluate(() => window.send({ canvasId: 'b', errorCode: 'QUOTE_INVALID' }));
  assert.deepEqual(await feedback(page), { messages: [], strip: '' });
  await page.evaluate(() => window.store.setState({ activeCanvasId: 'b' }));
  const result = await feedback(page);
  assert.match(result.strip, /quote/i);
  assert.deepEqual(result.messages, [result.strip]);
  await page.evaluate(() => window.store.setState({ activeCanvasId: 'a' }));
  assert.deepEqual(await feedback(page), { messages: [], strip: '' });
  await page.evaluate(() => window.store.setState({ activeCanvasId: 'b' }));
  assert.deepEqual(await feedback(page), { messages: [], strip: result.strip });
});

test('skipping downstream work preserves the completed image without a failure marker', async t => {
  const page = await fixture(t);
  await page.evaluate(() => window.send({ status: 'skipped_upstream_failed', errorCode: 'UPSTREAM' }));
  assert.deepEqual(await feedback(page), { messages: [], strip: '' });
  assert.equal(await page.locator('img[alt="Previous result"]').count(), 1);
});

test('a late failure cannot cover a newer successful media job', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.send({ id: 'new', runId: 'new', status: 'succeeded' });
    window.send({ runCreatedAt: new Date(0).toISOString() });
  });
  assert.deepEqual(await feedback(page), { messages: [], strip: '' });
});

test('closing the active tab reads jobs for the cached project', async t => {
  const page = await fixture(t);
  await page.evaluate(() => window.store.getState().closeProjectTab('p'));
  const result = await feedback(page);
  assert.match(result.strip, /Generation failed/);
  assert.deepEqual(result.messages, [result.strip]);
});

test('preserve structured recovery actions and distinguish input from output policy', async t => {
  const page = await fixture(t);
  for (const [code, selector] of [
    ['INSUFFICIENT_BALANCE', 'node-error-cta-insufficient_balance'],
    ['SESSION_EXPIRED', 'node-error-cta-auth_expired'],
    ['INPUT_POLICY_REJECTED', 'node-edit-rejected-input'],
    ['OUTPUT_POLICY_REJECTED', null],
  ]) {
    await page.evaluate(code => {
      window.store.getState().clearToasts();
      window.send({ id: code, runId: code, errorCode: code, runCreatedAt: new Date().toISOString() });
    }, code);
    const result = await feedback(page);
    assert.equal(result.messages.length, 1);
    if (selector) assert.equal(await page.getByTestId(selector).count(), 1);
    else {
      assert.equal(await page.getByTestId('node-edit-rejected-input').count(), 0);
      assert.match(result.strip, /generated content did not pass/);
      assert.equal(result.strip, result.messages[0]);
    }
  }
});
