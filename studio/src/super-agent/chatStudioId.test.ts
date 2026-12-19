import { expect, it } from 'vitest';
import { resolvePickerStudioId } from './chatStudioId';

it.each([
  ['super_agent', null, 'chat'],
  ['game', 'game', 'game'],
  ['motion', 'motion', 'video'],
  ['design', 'design', 'design'],
] as const)('attributes new and restored conversations to %s', (studioId, mode, intent) => {
  expect(resolvePickerStudioId(mode)).toBe(studioId);
  expect(resolvePickerStudioId(null, { intent })).toBe(studioId);
});
