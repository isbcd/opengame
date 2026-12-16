// @vitest-environment happy-dom
import { installMotionLane } from './motionLaneTestUtils';
import { LEGACY_API_PREFIX } from '../../../shared/api-paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { motionLaneTarget, newMotionTarget } from './motionLane';

const lane = 'https://game-ogsd.example.test';
function resolve(path: string, current = '/explore?tab=a#start', origin = lane) {
  const source = new URL(current, origin);
  vi.stubGlobal('location', source);
  return motionLaneTarget(new URL(path, source), source);
}
beforeEach(installMotionLane);
afterEach(() => { vi.unstubAllGlobals(); });

it.each(['https://app.example', lane + '.example', lane.replace('://', '://sub.'), lane + '.'])(
  'leaves existing Motion navigation unchanged on %s', origin => {
    for (const path of ['/motion', '/agent?mode=motion', '/?page=motion', '/motion/editor/a']) {
      expect(resolve(path, '/explore', origin)).toBeNull();
      expect(newMotionTarget()).toBeNull();
    }
  },
);

it.each(['/agent?mode=motion', '/agent?mode=motion&chat=', '/agent?mode=motion&chat=%20', '/?page=motion', '/motion', '/?page=agent&mode=motion'])(
  'hands off %s with query, fragment and return address', path => {
    const href = resolve(path + (path.includes('?') ? '&' : '?') + 'x=1&x=2#demo');
    const url = new URL(href!, lane);
    expect(url.pathname).toBe('/motion');
    expect(url.searchParams.getAll('x')).toEqual(['1', '2']);
    expect(url.hash).toBe('#demo');
    expect(url.searchParams.get('returnTo')).toBe('/explore?tab=a#start');
  },
);

it.each([LEGACY_API_PREFIX, '/motionless', '/agent/chat1?mode=motion', '/agent?mode=motion&chat=old',
  '/editor/old', '/editor?session=old', '/#project/old', '/?project=old', '/create/video', '/agent?mode=media',
  'https://other.example/motion'])('leaves %s alone', path => {
  expect(resolve(path)).toBeNull();
});

it('keeps old project identifiers in the return path only', () => {
  expect(resolve('/agent?mode=motion&project=p&session=s#project/p', '/editor/p?session=s#project/p'))
    .toBe('/motion?mode=motion&returnTo=%2Feditor%2Fp%3Fsession%3Ds%23project%2Fp');
  expect(resolve('/motion/editor/new#demo')).toBe('/motion/editor/new?returnTo=%2Fexplore%3Ftab%3Da%23start#demo');
});

it.each(['/assets\u007f', '//evil.example', 'https://evil.example', '/\\evil.example', '/..//evil.example', '/agent?mode=motion', '/motion'])(
  'rejects invalid or recursive bookmark return paths %s', back => {
    const path = '/?page=motion&returnTo=' + encodeURIComponent(back);
    expect(resolve(path, path)).toBe('/motion?returnTo=%2Fexplore');
  },
);

it('leaves a matching hostname alone when the cloud shell did not opt in', () => {
  document.head.querySelector('meta[data-motion-lane]')?.remove();
  expect(resolve('/motion')).toBeNull();
});
