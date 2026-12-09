// Reports for the Explore Year-End arcade hero and the Hot Games rail under it.
//
// main ships only the v1 transport (`ui_click` / `surface_view`). Each call below is one v2 `element_clicked` /
// `element_viewed` (OpenDesign Tracking v2, tracking/v2 on cloud/main), and the v1 -> v2 mapping lives next to it so the
// cloud side can add the v2 call without guessing:
//   v1 page_name -> v2 page, v1 area campaign_banner -> v2 area hero, v1 area explore_spotlight -> v2 area explore_spotlight,
//   v1 hook_id explore_bf_hero -> v2 hook_id campaign_cta, entry_id / position kept as is.
// Prompts typed by the user never leave the browser; starter ideas and channels are sent as their catalogue ids.
import { BLACK_FRIDAY_CAMPAIGN } from './campaignAttribution';
import { send, slugField, type Fields } from './reporting';

type Click = Fields<'ui_click'>;
type InteractionMethod = NonNullable<Click['interaction_method']>;

/** Hero attribution shared with the existing claim_offer report, so every hero action joins the same entry. */
const heroAttribution = (entryId: string) => ({
  hook_id: 'explore_bf_hero' as const,
  campaign_id: BLACK_FRIDAY_CAMPAIGN as NonNullable<Click['campaign_id']>,
  ...(entryId ? { entry_id: entryId } : {}),
});

function heroClick(element: Click['element'], entryId: string, extra: Partial<Click> = {}) {
  send('ui_click', { page_name: 'explore', area: 'campaign_banner', element, ...heroAttribution(entryId), ...extra });
}

/** v2: element_clicked { page: explore, area: hero, element: section_select, position } — user switched the CRT perk channel. */
export function reportYearEndChannelSelect(channelId: string, position: number, entryId: string, method: InteractionMethod) {
  heroClick('slide_select', entryId, { ...slugField('slide_id', channelId), position, interaction_method: method });
}

/** v2: element_clicked { area: hero, element: play } — the Neon Chomp easter egg was opened (joystick or arrow keys); once per opening, restarts inside it are not counted. */
export function reportYearEndEasterEggStart(entryId: string, method: InteractionMethod) {
  heroClick('play', entryId, { ...slugField('slide_id', 'neon-chomp'), interaction_method: method });
}

/** v2: element_clicked { area: hero, element: dismiss } — the player left the easter egg. */
export function reportYearEndEasterEggExit(entryId: string) {
  heroClick('close_modal', entryId, slugField('slide_id', 'neon-chomp'));
}

/** v2: element_clicked { area: hero, element: remix } — "Remix this game" from the easter egg; opens Game Super Agent. */
export function reportYearEndEasterEggRemix(entryId: string) {
  heroClick('remix_game', entryId, slugField('slide_id', 'neon-chomp'));
}

/** v2: element_clicked { area: hero, element: create } — a typed prompt was sent to Game Super Agent. The prompt itself is not sent. */
export function reportYearEndPromptSubmit(entryId: string) {
  heroClick('submit_game', entryId);
}

/** v2: element_viewed { area: hero, element: prompt } — an empty submit opened the starter-idea strip. */
export function reportYearEndStarterIdeasView(entryId: string) {
  send('surface_view', { page_name: 'explore', area: 'campaign_banner', element: 'guide', ...heroAttribution(entryId) });
}

/** v2: element_clicked { area: hero, element: try_prompt, position } — a starter idea chip; slide_id is the idea id. */
export function reportYearEndStarterIdea(ideaId: string, position: number, entryId: string) {
  heroClick('try_prompt', entryId, { ...slugField('slide_id', ideaId), position });
}

/** v2: element_clicked { area: hero, element: surprise_me } — the random idea chip. */
export function reportYearEndSurpriseIdea(entryId: string) {
  heroClick('surprise_me', entryId);
}

/** v2: element_clicked { area: hero, element: nav_item, nav_target: studio } — the "Game Studio →" link in the idea strip. */
export function reportYearEndOpenGameStudio(entryId: string) {
  heroClick('open_game_studio', entryId);
}

/** v2: element_viewed { page: explore, area: explore_spotlight, element: banner } — the Hot Games rail became half visible. */
export function reportHotGamesRailView() {
  send('surface_view', { page_name: 'explore', area: 'explore_spotlight', element: 'banner' });
}

/** v2: element_clicked { area: explore_spotlight, element: section_select } — the rail's previous / next arrow. */
export function reportHotGamesRailBrowse(direction: 'previous' | 'next') {
  send('ui_click', { page_name: 'explore', area: 'explore_spotlight', element: 'slide_select', browse_method: 'arrow', direction });
}
