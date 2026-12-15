# Game cold start and mount diagnostics

## Measured baseline

The combined Game candidate takes **909,587 gzip bytes** to reach a visible composer. It needs to shed 712,979 bytes to fit the temporary allowance and 807,187 bytes to reach the normal limit. The entry dynamically imports the whole workspace before rendering any route. That import and its CSS account for most of the gap between the static check and a usable first screen.

| Measurement | Gzip bytes | Limit | Result |
| --- | ---: | ---: | --- |
| Entry, preloads, static imports and CSS | 37,949 | 102,400 | Pass |
| Cold mount through visible input | 909,587 | 196,608 | Over budget |
| Entire dist excluding maps | 1,385,123 | 2,000,000 | Pass |

This is a local integration measurement of A #1131 at `7942bc4d5`, B #1123 at `fff046aee`, C #1127 at `8bef3c88e`, D #1129 at `b1076b4fa`, E #1132 at `b881aa2a3` and F #1128 at `83f5e6f10`. The integration used C's deduplicated on-demand briefs in both remix paths, F's lifecycle and bridge, B's media plugins, C's locale plugin, D's separate preview and E's split styles. The [individual packaging candidate](opendesign-game-checks.md) has different sizes.

### Reproduce the measurements

Use Node 26.11.1, installed release dependencies and Playwright Chromium. Start at the repository root with the six changes combined. Set `OD_PLATFORM` to a prepared platform checkout at `cf3a316d24fdb367b0d5d92a2d9174512107ea0b` with dev-runtime dependencies and shell metadata. This source revision supplies the split-budget checker. The installed dev-runtime 0.1.0-alpha.1 still fails the old CSS check. The Game package version 0.1.0-alpha.2 is independent of the checker version.

~~~sh
npm run build:game
candidate=$(mktemp -d "$TMPDIR/game-cold.XXXXXX")
npm pack ./packages/game/out/npm --pack-destination "$candidate" --json
tar -xzf "$candidate"/*.tgz -C "$candidate"
ln -s "$PWD/packages/game/node_modules" "$candidate/node_modules"
for run in 1 2 3; do
  node packages/game/fixtures/cold-mount.mjs "$candidate/package"
done
node --input-type=module - "$candidate/package" "$OD_PLATFORM" <<'JS'
import { resolve } from "node:path";
const [root, platform] = process.argv.slice(2);
const { inspectApp } = await import(resolve(platform, "packages/dev-runtime/src/cli/check.ts"));
const { artifact } = await inspectApp(resolve(root, "open-design.json"), "L2", 102400);
console.log(artifact.gzipBytes, artifact.totalGzipBytes);
JS
~~~

The [cold mount probe](../packages/game/fixtures/cold-mount.mjs) ran three fresh Chromium 159.0.8154.6 launches at the default viewport without throttling. Each run requested the same 11 files. The local HTTP server uses gzip level 9 and the fake host supplies shared peers. The probe blocks outside requests and service workers. It counts requested Game distribution bodies through the first visible editable field in the Super Agent surface plus two animation frames. Shell code, HTTP headers, external services and signed-in data are outside this local measurement. Recheck on the composed release before acceptance.

## Ten largest cold requests

| File | Gzip bytes | Main contributors |
| --- | ---: | --- |
| GameWorkspace-xL0QK50D.js | 790,479 | Super Agent, Lexical, controls, game catalog and metadata, tracking and icons |
| GameWorkspace.css | 80,874 | Super Agent rules, game and gallery styles, Tailwind utilities and theme |
| provider-BbzzjNdv.js | 23,968 | Locale startup messages, reverse index, versions, manifest, pack loader and provider |
| App.js | 7,277 | Mount, disposal, storage, session, API and billing summary |
| i18n-MU6DP6Zl.js | 4,782 | SHA-256, routes, storage keys and cache, tracking and portal context |
| signIn-DNGgqNqo.js | 1,034 | Sign-in and return route |
| binding-DvMMK2c6.js | 289 | Bind, look up and release the Game host |
| rolldown-runtime-Bd3HiQQQ.js | 285 | Module interoperability |
| App.css | 225 | Product root, viewport and theme variables |
| context-CSvE9oaP.js | 204 | Game host React context and hook |

The remaining 170 bytes are account-plan classification. The separate GameCommunityFeed, ArtifactBrowserPane, SimpleMarkdown and ExecutionTimeline chunks were already absent from the cold trace.

### Inside the workspace

The following shares use Rolldown module `renderedLength` grouped by source path and normalized within GameWorkspace. They describe relative module size before final compression. The analysis used a second in-memory Vite build with hidden source maps and verified matching emitted JavaScript against the corresponding release. This breakdown predates the candidate version bump, which changed the workspace by one gzip byte.

| Group | Share | Largest contributors |
| --- | ---: | --- |
| UI dependencies and other libraries | 17.3% | Base UI, cn, Floating UI and ODUI |
| Super Agent core | 17.2% | SuperAgentWorkspace, ConversationStream, client, publishing and sidebar |
| Shared logic and data | 16.0% | Campaign references, tags, tools and generation options |
| Composer controls and discovery | 11.8% | ModeComposerControls, ModeResourceShowcase, mentions, models and starters |
| Studio and game surfaces | 10.8% | Trend board, leaderboards, catalog, trial play and templates |
| Lexical | 7.8% | Editor core, React bindings, history and clipboard |
| Repository media index | 6.5% | 810 paths, hashes and release URLs |
| Design system | 4.9% | Remix paths, provider marks and loading assets |
| Tracking | 4.4% | Events, tool fields and v2 contracts |
| Other | 3.3% | GameWorkspace, bridge adapters and UI helpers |

The repository media index contributes about 50,957 gzip bytes in an offline recompression comparison with the literal replaced by an empty object. Inline data URLs account for only about 215 raw JS bytes and 362 raw CSS bytes. Of 686,643 raw workspace CSS bytes, roughly 467 KB match Super Agent selectors, 122 KB match game, gallery, remix or trend selectors and 30 KB belong to utilities. These are approximate groups by first matching top-level rule. The virtual locale catalog alone compresses to about 19,909 bytes.

## Proposed split

These are working estimates for successive steps. Shared dependencies and compression change when moving a module. Measure each step from the actual package and count each dependency once.

| Step | Estimated net saving | Estimated remaining | Implementation and overlap |
| --- | ---: | ---: | --- |
| Route the home composer separately | 300,000 B | 609,587 B | In `packages/game/src/App.tsx` and `GameWorkspace.tsx`, load the full workspace for deep links, submissions and history. Reuse a draft and input within `studio/src/super-agent/`. Move heavy actions in `SuperAgentWorkspace.tsx`, `ConversationStream.tsx` and `ModeComposerControls.tsx` behind demand. Coordinate lifecycle with F, session and return flow with G, preview with D. |
| Defer discovery and preview indexes | 210,000 B | 399,587 B | Split `ModeResourceShowcase.tsx`, `studioPromptStarters.ts`, `motion/game/gameCatalog.ts`, `gameCatalogRuntime.ts`, `gamePreviewUrl.ts` and `motion/model-hubs/fableCollection.ts`. Remove eager references to the same catalog. B owns media, C community and locale data, F remix. |
| Defer advanced controls and metadata | 155,000 B | 244,587 B | Load `AgentModelPicker.tsx`, `ComposerMentionMenu.tsx`, extended tool definitions and full icon tables when opened. Keep first-screen events on the bridge with unchanged fields and deduplication. Coordinate B, F, G and H on icons, capabilities and `tracking/events.ts`. |
| Split workspace styles | 65,000 B | 179,587 B | E owns `packages/game/src/game.css`, `studio/src/super-agent/superAgent.css` and `studio/src/motion/game/gameStudio.css`. Keep input, focus, feedback and geometry immediately available. Load the other styles with their consumers. |

The temporary target leaves roughly 126 KB of extra JS and 16 KB of CSS above the entry. To approach the normal target, a shared plain-text input with on-demand rich editing could save another 75–82 KB. C could move noncurrent locale metadata and reverse lookup data out of `src/locales/plugin.ts` for a further 10–15 KB. The resulting estimate is 82,587–94,587 bytes. Changes to visible controls or input behavior require design and product review.

Verify real typing, paste, IME composition, selection, undo, mentions, submission, sign-in return and retained drafts. Defer idle work until the input is usable. A split probe should verify user actions and the absence of premature heavy requests in place of requiring an initial GameWorkspace transfer. Test direct editor and player links independently.

## Reproduce the mount failure

Use the individual A package for the failing case and the combined package for the control. After packing and extracting as above, run the route worker directly so that unrelated static failures do not mask lifecycle checks.

~~~sh
node --input-type=module - "$candidate/package" "$OD_PLATFORM" <<'JS'
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
const [root, platform] = process.argv.slice(2);
const read = name => JSON.parse(readFileSync(resolve(root, name), "utf8"));
const manifest = read("open-design.json");
const entry = resolve(root, "dist/App.js");
for (const route of read("product.json").smoke.routes) {
  const worker = new Worker(resolve(platform, "packages/dev-runtime/src/cli/mount-route.ts"),
    { workerData: { manifest, entry, route }, execArgv: [] });
  try {
    const [report] = await once(worker, "message");
    console.log(route, report.checks.filter(c => c.id === "mount.handle" || c.status === "fail"));
  } catch (error) {
    console.log(route, error.message);
  } finally {
    await worker.terminate();
  }
}
JS
~~~

The A package fails `mount.handle` on home, explore, editor and play. In `contracts/src/testing/check-product.ts`, both a rejected mount and a missing `unmount()` method lead to this check. Logging the original rejection before the worker drops the message shows the following stack.

~~~
mount failed: Unsupported Game resource
  at Object.request (dist/App.js:471:134)
  at M (dist/briefs-UAc_p3eV.js:286:22)
  at N (dist/briefs-UAc_p3eV.js:297:15)
  at Module.U (dist/App.js:597:30)
~~~

The worker imports the entry through a file URL. In A, [App.tsx](../packages/game/src/App.tsx) awaits [community briefs](../packages/game/src/host/chrome/briefs.ts) before importing the workspace. Resolving the JSON relative to the module creates a file URL. The [resource client](../packages/game/src/host/api/index.ts) rejects that protocol before a handle can be returned. Keep that restriction. With the same fake bridge, starting [serveRelease](../packages/game/fixtures/release.mjs) on the extracted dist before loading the entry gives the modules HTTP URLs and serves the JSON. All four calls return a handle with `unmount()`. C and F delay this read until remix, so the original file worker also receives a valid handle.

### Remaining lifecycle checks

- **F, late lookup.** Open `/studios/game/editor/catch-goose-3d` or `/studios/game/play/catch-goose-3d` and unmount before lookup settles. In `studio/src/super-agent/SuperAgentWorkspace.tsx`, the effect calling `gameApi.lookup` evaluates `fallback()` before `open()` checks cancellation. The fallback reads cloud diskless mode from a released host and throws `Game host is not mounted`. Guard both promise paths before evaluating the fallback. Test late empty fulfillment and late rejection.
- **Lexical, platform checker fix pending.** The first composer registers one window capture listener for `textInput` in Lexical 0.53.0 `initTextEntryListener`. The five-mount test in `packages/game/package.test.mjs` verifies reuse. Leave this singleton attached. Removing it can break input method composition because Lexical retains module-level initialization state. OD will warn only for a single window capture listener added during the first mount cycle. Additional listeners on subsequent cycles will still fail.
- **Network timers, platform checker fix pending.** Home and explore leave a 499 ms timeout from Node Undici `setupConnectTimeout` and `FastTimer.refresh`. Returning an immediate local 503 from the worker fetch fixture removes the timer finding and the late lookup race, leaving the Lexical finding on all four routes. OD will supply immediate deterministic responses for both fetch and XHR and record requests as diagnostics. Product timers left after unmount will still fail. Game needs separate coverage for cancellation during a delayed response.

OD plans to ship both checker changes in the next dev-runtime prerelease. Repeat the checks against that version before acceptance.
