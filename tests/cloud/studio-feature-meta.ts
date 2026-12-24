import assert from 'node:assert/strict';
import type { createApiFixture } from './api-integration.test.ts';

export async function assertStudioFeatureMeta(spaHtml: string, fixture: typeof createApiFixture) {
  assert.doesNotMatch(spaHtml, /cloud-features|data-game-shell/);
  assert.doesNotMatch(spaHtml, /data-html-community-disabled/);
  const withoutCommunity = fixture({ config: { HTML_COMMUNITY_ENABLED: 'false' } });
  const withoutCommunityHtml = await (await withoutCommunity.app.request('/editor/client-route')).text();
  assert.match(withoutCommunityHtml, /<meta name="openmotion-runtime" [^>]*data-html-community-disabled="1"/);
  const withGames = fixture({ config: { APP_DATA_DIR: '/tmp/workspace-data', APP_GAME_SHELL_ENABLED: 'true' } });
  const withGamesHtml = await (await withGames.app.request('/editor/client-route')).text();
  assert.match(withGamesHtml, /<meta name="cloud-features" content="gameStudio">/);
  assert.match(withGamesHtml, /<meta name="openmotion-runtime" [^>]*data-game-shell="1">/);
}
