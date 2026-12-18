import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeGuestPrompt, readGuestPrompt, subscribeGuestPrompt } from './guestPrompt.ts';
import { offersPopupSignIn } from './popup.ts';
import { requestInteractionSignIn } from './prompt.ts';
import { openEntitlementModal } from '../billing/upgrade.ts';
import { mount, ok, settle, signedIn } from './fixture.mjs';

const failure = code => ({ ok: false, error: { code, message: code } });

// Mounting the dialog layer subscribes to prompts. Return a handle to "click" through it.
function dialog(host) {
  const off = subscribeGuestPrompt(host, () => {});
  return {
    off,
    current: () => readGuestPrompt(host),
    accept() {
      const prompt = readGuestPrompt(host);
      assert.ok(prompt, 'the dialog is open');
      const seen = [];
      const outcome = prompt.start({ signal: new AbortController().signal, redirecting: () => seen.push('redirecting') });
      return { outcome, seen, prompt };
    },
    dismiss() {
      const prompt = readGuestPrompt(host);
      prompt.cancel();
      closeGuestPrompt(host, prompt.id);
    },
  };
}

test('only chrome@1 1.1 or a later 1.x minor offers window sign-in', () => {
  const chrome = (version, status = 'available') => [{ name: 'chrome', version, status }];
  assert.equal(offersPopupSignIn(chrome('1.0.0')), false);
  assert.equal(offersPopupSignIn(chrome('1.1.0')), true);
  assert.equal(offersPopupSignIn(chrome('1.12.3')), true);
  assert.equal(offersPopupSignIn(chrome('2.1.0')), false);
  assert.equal(offersPopupSignIn(chrome('1.1.0', 'unavailable')), false);
  assert.equal(offersPopupSignIn([{ name: 'session', version: '1.1.0', status: 'available' }]), false);
});

test('a guest send asks first and captures the draft only when the guest signs in', async t => {
  const { host, state } = await mount(t);
  const view = dialog(host);
  const seen = [];
  openEntitlementModal({
    mode: 'guest', hookId: 'studio_generate', entryId: 'entry', attribution: { studioId: 'game' },
    onBeforeAuthRedirect: () => seen.push('save'), onAuthCancel: () => seen.push('cancel'),
  });
  await settle();
  assert.deepEqual(state.calls, []);
  assert.deepEqual(seen, []);
  const prompt = view.current();
  assert.equal(prompt.hookId, 'studio_generate');
  assert.equal(prompt.entryId, 'entry');
  const click = view.accept();
  assert.deepEqual(click.seen, ['redirecting']);
  assert.equal(await click.outcome, 'redirect');
  assert.deepEqual(seen, ['save']);
  assert.deepEqual(state.calls.map(([method, params]) => [method, params.hookId, params.entryId, params.mode]),
    [['login', 'studio_generate', 'entry', 'guest']]);
  view.off();
});

test('dismissing the dialog cancels the guest request without signing in', async t => {
  const { host, state } = await mount(t);
  const view = dialog(host);
  const seen = [];
  openEntitlementModal({ mode: 'guest', hookId: 'studio_generate', onAuthCancel: () => seen.push('cancel') });
  view.dismiss();
  assert.equal(view.current(), null);
  requestInteractionSignIn({ action: 'game_reaction', gameId: 'g', reactionValue: 1, onAuthSuccess: () => assert.fail(), onAuthCancel: () => seen.push('like') });
  // A newer request replaces the open dialog and cancels it, as production does.
  openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' });
  await settle();
  assert.deepEqual(seen, ['cancel', 'like']);
  assert.deepEqual(state.calls, []);
  view.off();
});

test('an older shell signs a like in through the full page with the saved intent', async t => {
  const { host, state } = await mount(t);
  const view = dialog(host);
  assert.ok(requestInteractionSignIn({ action: 'game_reaction', gameId: 'abc', reactionValue: 1, gameSource: 'community', onAuthSuccess: () => {} }));
  await settle();
  assert.deepEqual(state.calls, []);
  assert.equal(view.current().hookId, 'community_signin');
  const click = view.accept();
  assert.deepEqual(click.seen, ['redirecting']);
  assert.equal(await click.outcome, 'redirect');
  assert.equal(state.calls[0][1].hookId, 'community_signin');
  assert.equal(state.intent.action, 'game_reaction');
  assert.equal(state.intent.data.reactionValue, 1);
  view.off();
});

test('window sign-in replays the in-memory like once after the new owner is published', async t => {
  const requests = [];
  let respond;
  const popupSignIn = (request, signal) => {
    requests.push({ request, signal });
    return new Promise(resolve => { respond = resolve; });
  };
  const { host, state, account } = await mount(t, { state: 'signed-out' }, { popupSignIn });
  const view = dialog(host);
  const replays = [];
  requestInteractionSignIn({
    action: 'game_reaction', gameId: 'abc', reactionValue: -1,
    onAuthSuccess: () => replays.push(account.owner()),
  });
  const click = view.accept();
  // The request runs synchronously from the click to keep the user gesture.
  assert.equal(requests.length, 1);
  assert.deepEqual(click.seen, []);
  assert.equal(requests[0].request.hookId, 'community_signin');
  assert.equal(requests[0].request.returnTo, '/studios/game/play?game=a#details');
  state.account = signedIn();
  respond(ok({ started: true }));
  assert.equal(await click.outcome, 'success');
  assert.deepEqual(replays, [account.owner()]);
  assert.ok(account.owner());
  // The shell replays nothing and Game saves no intent for the window flow.
  assert.equal(state.intent, null);
  assert.deepEqual(state.calls, []);
  view.off();
});

test('window sign-in failures keep the dialog, fall back when blocked and never replay', async t => {
  for (const [code, expected] of [
    ['USER_DENIED', 'retry'], ['ABORTED', 'retry'], ['BUSY', 'retry'],
    ['TIMEOUT', 'failed'], ['VERIFICATION_FAILED', 'failed'],
    ['POLICY_DENIED', 'redirect'], ['UNSUPPORTED', 'redirect'],
  ]) {
    const { host, state, abort } = await mount(t, { state: 'signed-out' }, { popupSignIn: async () => failure(code) });
    const view = dialog(host);
    requestInteractionSignIn({ action: 'game_reaction', gameId: 'abc', reactionValue: 1, onAuthSuccess: () => assert.fail(code) });
    const click = view.accept();
    assert.equal(await click.outcome, expected, code);
    if (expected === 'redirect') {
      // Production falls back to the full-page sign-in when the window cannot open.
      assert.deepEqual(click.seen, ['redirecting']);
      assert.equal(state.calls[0][0], 'login');
      assert.equal(state.intent.action, 'game_reaction');
    } else {
      assert.deepEqual(state.calls, [], code);
      assert.equal(state.intent, null, code);
    }
    view.off();
    abort();
  }
});

test('without the dialog layer, guests sign in directly as before', async t => {
  const { state } = await mount(t);
  openEntitlementModal({ mode: 'guest', hookId: 'studio_generate' });
  requestInteractionSignIn({ action: 'game_reaction', gameId: 'abc', reactionValue: 1, onAuthSuccess: () => {} });
  await settle();
  assert.deepEqual(state.calls.map(([method, params]) => [method, params.hookId]), [['login', 'studio_generate']]);
});
