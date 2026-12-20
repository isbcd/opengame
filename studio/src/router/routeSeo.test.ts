import { describe, expect, it } from 'vitest';
import { readWorkspacePage } from '../motion/workspacePageRouting';
import { resolveRouteMetadata } from './routeSeo';

const OSS_TERMS = /open[ -]source|开源|オープンソース|오픈소스|Открытая|Açık kaynaklı/i;

describe('resolveRouteMetadata', () => {
  it.each([
    ['/explore', 'en', false, 'OpenDesign — Open-Source Full-Stack AI-Native Creative Suite'],
    ['/explore', 'en', true, 'OpenDesign — The Full-Stack AI-Native Creative Suite'],
    ['/agent', 'en', false, 'Super Agent — OpenDesign | Open. by design'],
    ['/odi', 'en', false, 'Odi · Personal AI Creative Agent — OpenDesign'],
    ['/odi', 'zh-CN', false, 'Odi · 个人 AI 创意智能体 — OpenDesign'],
    ['/channels', 'en', false, 'Channels · Feishu, WeChat, Discord & Slack Bots — OpenDesign'],
    ['/channels', 'zh-CN', false, '渠道 · 飞书、微信、Discord 与 Slack 机器人 — OpenDesign'],
    ['/design', 'en', false, 'Design Studio — OpenDesign | Open. by design'],
    ['/studios/game', 'en', false, 'Game Studio — OpenDesign | Open. by design'],
    ['/motion', 'en', false, 'Motion Studio — OpenDesign | Open. by design'],
    ['/mcp-setup', 'en', false, 'MCP · Connect Any AI Agent — OpenDesign'],
  ] as const)('resolves %s (%s, cloud=%s)', (pathname, locale, cloudDiskless, expectedTitle) => {
    const page = readWorkspacePage('', '', pathname);
    const meta = resolveRouteMetadata(page, locale, cloudDiskless);
    expect(meta.title).toBe(expectedTitle);
    expect(meta.description.length).toBeGreaterThan(20);
    expect(meta.keywords.length).toBeGreaterThan(10);
    expect(meta.ogDescription).toBe(meta.description);
    expect(meta.twitterDescription).toBe(meta.description);
  });

  it('never leaks open-source phrasing in cloud mode across routes', () => {
    const routes = ['/explore', '/agent', '/odi', '/channels', '/design', '/studios/game', '/motion', '/mcp-setup', '/assets', '/skills', '/settings/general'];
    for (const locale of ['en', 'zh-CN', 'ja'] as const) {
      for (const pathname of routes) {
        const page = readWorkspacePage('', '', pathname);
        const meta = resolveRouteMetadata(page, locale, true);
        expect(meta.title, `${pathname} ${locale}`).not.toMatch(OSS_TERMS);
        expect(meta.description, `${pathname} ${locale}`).not.toMatch(OSS_TERMS);
        expect(meta.keywords, `${pathname} ${locale}`).not.toMatch(OSS_TERMS);
      }
    }
  });
});
