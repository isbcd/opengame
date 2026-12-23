import { createRoot } from 'react-dom/client';
import { EmbeddedAuthForm } from '../../src/motion/EmbeddedAuthForm';
import { flushMotionTracking, initializeTracking, trackMotion } from '../../src/motion/tracking';
import {
  addObservabilityBreadcrumb, captureBrowserException, flushBrowserObservability, initBrowserObservability, waitForBrowserObservabilityReady,
} from '../../../packages/observability/browser';

const root = createRoot(document.getElementById('root')!);

async function submit(path: string, input: object) {
  const response = await fetch('/api/auth/' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  if (!response.ok) throw { status: response.status, code: 'INVALID_EMAIL_OR_PASSWORD' };
  return response.json();
}

async function mount() {
  const trackingFirst = location.search === '?register';
  if (trackingFirst) {
    await initializeTracking();
    await flushMotionTracking();
  }
  initBrowserObservability({ config: {
    dsn: `http://publickey@${document.body.dataset.sink}/42`, environment: 'test', tracesSampleRate: 1,
    tracePropagationTargets: [location.origin],
  } });
  if (!await waitForBrowserObservabilityReady()) throw new Error('Monitoring unavailable');
  await initializeTracking();
  await flushMotionTracking();
  root.render(<EmbeddedAuthForm locale="en" theme="light" compact={false}
    providers={{ providers: ['email'], turnstile: { enabled: false } }}
    onProvider={() => {}} onRestart={() => {}} onHostedRecovery={() => {}}
    termsUrl="/terms" privacyUrl="/privacy"
    onAuthenticated={async () => { await fetch('/auth/session'); }}
    transport={{
      start: input => submit('email-flow/start', input),
      verify: input => submit('email-flow/verify', input),
      complete: input => submit('email-flow/complete', input),
      password: input => submit('sign-in/email', input),
    }} />);
  return async () => {
    await fetch(new Request(location.origin + '/api/auth/get-session'));
    addObservabilityBreadcrumb({ category: 'fixture', message: 'privateBreadcrumb' });
    captureBrowserException(new Error('privateError'));
    root.unmount();
    document.getElementById('outside')!.click();
    await fetch('/api/catalog');
    await trackMotion('ui_click', { page_name: 'home', area: 'workspace', element: 'new_creation' });
    captureBrowserException(new Error('outside-form-check'));
    await Promise.all([flushMotionTracking(), flushBrowserObservability()]);
  };
}

Object.assign(window, { finishCaptureTest: mount() });
