import { describe, expect, it } from 'vitest';
import { readSuperAgentPromptLink, withoutSuperAgentPromptLink } from './superAgentPromptLink';

describe('Super Agent prompt link', () => {
  it('reads a prefilled new-chat handoff that is never auto-sent', () => {
    expect(readSuperAgentPromptLink('?prompt=Remix%20this&mode=game')).toEqual({
      prompt: 'Remix this', mode: 'game', newChat: true, autoSend: false,
    });
  });
  it('ignores empty prompts and unknown modes', () => {
    expect(readSuperAgentPromptLink('?prompt=%20%20')).toBeNull();
    expect(readSuperAgentPromptLink('')).toBeNull();
    expect(readSuperAgentPromptLink('?prompt=x&mode=shell')).toEqual({ prompt: 'x', newChat: true, autoSend: false });
  });
  it('caps the prompt length', () => {
    expect(readSuperAgentPromptLink(`?prompt=${'a'.repeat(9000)}`)?.prompt).toHaveLength(8000);
  });
  it('strips only the one-shot parameters', () => {
    expect(withoutSuperAgentPromptLink('http://127.0.0.1:5/agent?prompt=x&mode=game&lang=zh#a')).toBe('/agent?lang=zh#a');
  });
});

it.each(['/agent', '/studio/agent'])('cleans all landing hints on %s without authorizing a send', path => {
  const query = '?new_session=1&auto_send=1&source=landing_home&mode=website&model=p%2Fchat&prompt=Hello&lang=en';
  expect(readSuperAgentPromptLink(query)).toEqual({
    prompt: 'Hello', mode: 'website', model: 'p/chat', source: 'landing_home', newChat: true, autoSend: false,
  });
  expect(withoutSuperAgentPromptLink('https://example.org' + path + query + '#part')).toBe(path + '?lang=en#part');
  expect(readSuperAgentPromptLink('?new_session=1&auto_send=1&model=x')).toBeNull();
  expect(readSuperAgentPromptLink('?prompt=x&source=admin&image_model=a&duration=30')).toEqual({
    prompt: 'x', newChat: true, autoSend: false,
  });
});
