import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DESIGN_XML_PREVIEW_CSP,
  designIsolatedSnapshotCsp,
  designMimeFor,
  designPreviewHeaders,
  isSandboxedXmlPreviewMime,
} from '../shared/design-catalog-http.ts';

test('designPreviewHeaders enforces strict CSP sandbox on SVG and XML media types', () => {
  for (const mime of [
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'IMAGE/SVG+XML; charset=utf-8',
    'application/xml',
    'application/xml; charset=utf-8',
    'text/xml',
    'text/xml; charset=utf-8',
    'application/xhtml+xml',
    'application/xhtml+xml; charset=utf-8',
  ]) {
    assert.equal(isSandboxedXmlPreviewMime(mime), true, `Expected XML/SVG sandbox classification for ${mime}`);
    const headers = designPreviewHeaders(mime, 'no-store');
    assert.equal(headers['Content-Security-Policy'], DESIGN_XML_PREVIEW_CSP, `Expected strict CSP sandbox for ${mime}`);
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['Access-Control-Allow-Origin'], '*');
  }

  for (const file of ['diagram.svg', 'feed.xml']) {
    const headers = designPreviewHeaders(designMimeFor(file), 'no-store');
    assert.equal(headers['Content-Security-Policy'], DESIGN_XML_PREVIEW_CSP, `Expected strict CSP sandbox for ${file}`);
  }
});

test('designPreviewHeaders keeps HTML sandboxed without allow-same-origin and leaves static sub-resources un-sandboxed', () => {
  const htmlHeaders = designPreviewHeaders('text/html; charset=utf-8', 'no-store');
  const csp = htmlHeaders['Content-Security-Policy'] ?? '';
  assert.match(csp, /^sandbox /);
  assert.equal(csp.includes('allow-same-origin'), false);

  for (const mime of ['text/css; charset=utf-8', 'application/json; charset=utf-8', 'image/png', 'application/octet-stream']) {
    assert.equal(isSandboxedXmlPreviewMime(mime), false);
    assert.equal(designPreviewHeaders(mime, 'no-store')['Content-Security-Policy'], undefined);
  }
});

test('designIsolatedSnapshotCsp sandboxes HTML and SVG/XML snapshot responses', () => {
  const origin = 'http://127.0.0.1:4321';
  const htmlCsp = designIsolatedSnapshotCsp('text/html; charset=utf-8', origin, true) ?? '';
  assert.match(htmlCsp, /^sandbox allow-scripts;/);
  assert.equal(htmlCsp.includes(`frame-src ${origin}`), true);

  for (const mime of ['image/svg+xml', 'application/xml; charset=utf-8', 'text/xml', 'application/xhtml+xml']) {
    assert.equal(designIsolatedSnapshotCsp(mime, origin), DESIGN_XML_PREVIEW_CSP);
  }

  assert.equal(designIsolatedSnapshotCsp('text/css; charset=utf-8', origin), undefined);
});
