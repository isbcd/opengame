# Mounted Game HTTP contract

OpenGame ba45f713c plus the signed upload change, with separately marked F (744335a3e), C and D additions. Static inventory of the npm product, including conditional actions and historical artifact readers. No Test traffic was used. Gateway snapshot from od-platform e930e8e (same Game rules at 9b80843), apps/gateway/src/game-oidc-routes.ts (23–47, 119–134), game-oidc.ts (17–21, 52–69, 96–163) and game-mount.ts (48–94). A route match alone does not establish upstream availability.

- Add **/api/game** to each path. Each parameter occupies one encoded segment except *file. Preserve queries, including revision, template pins and repeated community item IDs (up to 30). C means forward to **/cloud-api**, M means the Game backend registers **/motion-api** instead (see src/entrypoints/api.ts). Do not route M to the Motion service.
- OIDC **public** allows anonymous GET without either session. **owner** matches the route but requires matching Game and Motion account and workspace. **owner+** matches through the generic game ID rule, but needs anonymous access too. **missing** needs a method/path rule for the feature. **signed** identifies a current binary or raw reader requiring Game-issued, short-lived, single-resource HTTPS URLs. Never enable a general binary proxy. **local** is unreachable in diskless mode or depends on a local capability. **legacy** is only an adapter or historical path. **new** marks a requested contract outside the baseline.
- The separate anonymous game-mount reader accepts only GET. Its **yes** rows retain only limit, offset, cursor, locale, category, sort. **pin** covers one registered template, card without query or preview with kind=template, the registered templatePublicationId and optional warm=1. All other rows are **no**. Health and OIDC session routes are shell operations.
- Default request has no body (–). A query lists keys, some optional. All other named payloads and all unmarked responses are JSON. Header **J** means Content-Type application/json, **A** means Accept application/json, **E** means browser EventSource Accept text/event-stream and Last-Event-ID on native resume, **R** means optional Range for direct media playback. **G** requires trusted edge cf-ipcountry or x-vercel-ip-country (in that order), strip caller values. **–** needs no extra header. Browser same-origin cookies, Origin on writes and Sec-Fetch-Site apply to product calls. SDK fetch can add X-OD-Release for shell version checks. Do not forward shell credentials to storage.
- SSE appears only on events. **UP** identifies upload steps and **BIN** raw reads. Keep JSON error status and bodies, including 401/403, stale revisions (409), size limits (413) and throttling (429). Keep SSE incremental, preserve named chat and chat-patch events and disconnect on cancellation. No required WebSocket.

| Method | Relative path | Request | Response | Headers | Upstream | OIDC | Anonymous mount |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GET | /games/runtime-config | – | {publishMarket:cn/global,previewOrigin:string/null} (F, anonymous) | G | C | owner+ | no |
| GET | /games | ?locale | GameCatalog | – | C | public | yes |
| GET | /games/external-feed | – | External playable feed | A | C | public | yes |
| GET | /games/external-cover/:id | – | BIN image | – | C | signed | no |
| GET | /games/market-trends | – | Market trends or 204 | A | C | owner+ | no |
| GET | /games/trend-board | – | Trend board | A | C | owner+ | no |
| GET | /games/community-feed | ?limit,offset,locale,id | CommunityFeedResponse + CommunityPage (C, repeatable id) | A | C | owner+ | no |
| PUT | /games/community-feed/:id/like | {liked} | Like totals | JA | C | missing | no |
| PUT | /games/community-feed/:id/reactions | {reaction,on} | Reaction totals | JA | C | missing | no |
| PUT | /games/community-follows | {communities,topics} | Follows | JA | C | missing | no |
| GET | /games/search | ?q,scope,limit | GameSearchResponse | – | C | owner+ | no |
| GET | /games/interactions | ?ids | {items:Record<id,GameInteractionSummary>} | – | C | owner+ | no |
| POST | /games/random-trial | GameTrialRequest | SelectRandomGameFeedResult | J | C | missing | no |
| GET | /games/:id | – | Game metadata | – | C | owner | no |
| POST | /games | GameBrief + referral | GameCreated | J | C | owner | no |
| DELETE | /games/:id | – | {deleted,id} | – | C | owner | no |
| GET | /games/:id/catalog-cover/:pin | – | BIN WebP (when no public CDN URL) | – | C | signed | no |
| GET | /games/:id/card | ?templatePublicationId,details | GameCard | – | C | owner+ | pin |
| GET | /games/:id/preview-url | ?kind,rev,revision,templatePublicationId,warm | {url,expiresAt?,revision?} | – | C | owner+ | pin |
| GET | /games/:id/load-status | – | GameLoadStatus | – | C | owner | no |
| POST | /games/:id/load-reset | – | Status only | – | C | owner | no |
| POST | /games/:id/remix | GameRemixOptions + referral | GameCreated | J | C | owner | no |
| GET | /games/:id/remix-state | – | GameCard | – | C | owner | no |
| POST | /games/:id/remix-state | {customization,expectedRevision?} | GameCard | J | C | owner | no |
| POST | /games/:id/play | {source?} | GameCard or GameInteractionSummary | J | C | owner | no |
| POST | /games/:id/reaction | {value,source?} | GameCard or GameInteractionSummary | J | C | owner | no |
| POST | /games/:id/favorite | {favorite,source?} | GameCard or GameInteractionSummary | J | C | owner | no |
| GET | /games/:id/tuning | – | GameTuningState | – | C | owner | no |
| PUT | /games/:id/tuning/draft | {patch,source?} | GameTuningState | J | C | owner | no |
| POST | /games/:id/tuning/commit | {patch?,expectedRevision?} | GameTuningState | J | C | owner | no |
| POST | /games/:id/tuning/reset | – | GameTuningState | – | C | owner | no |
| GET | /games/:id/mechanic | – | MechanicAvailability<MechanicMetadata> | – | C | owner | no |
| POST | /games/:id/mechanic-verify | {params,simulateBroken} | MechanicAvailability<MechanicReport> | J | C | missing | no |
| GET | /games/:id/handoff | – | GameHandoff | – | C | owner | no |
| GET | /games/:id/trailer | – | GameTrailer | – | C | owner | no |
| POST | /games/:id/trailer | {} | GameTrailer | J | C | missing | no |
| GET | /games/:id/trailer/video | – | BIN video | R | C | signed | no |
| GET | /games/:id/trailer/clips/:clip | – | BIN clip | R | C | signed | no |
| GET | /games/:id/files | ?revision | {files:[{path,bytes}],revision?} | – | C | owner | no |
| GET | /games/:id/playtests/:file | – | BIN playtest screenshot | – | C | signed | no |
| GET | /games/:id/play/*file | ?r,rev,revision,templatePublicationId | BIN source, HTML or media | R | C | signed | no |
| GET | /games/:id/compliance-audit | ?revision,chinaStore,refresh | GameComplianceAuditSummary | – | C | missing | no |
| GET | /games/:id/export | ?report=1,revision,format,orientation,network,ios,android | {fileName,bytes,checks,downloadUrl} | – | C | missing | no |
| GET | /games/:id/export | ?revision,target,bundle,format,orientation,network,ios,android | BIN ZIP | – | C | signed | no |
| POST | /games/model-preview-ticket | {path} | {frameUrl,downloadUrl} or 204/404 (D) | J | C | new | no |
| GET | /agent-runtimes | – | AgentRuntimeDirectory | – | C | public | yes |
| GET | /settings/agents | – | AgentDirectory | – | C | owner | no |
| POST | /settings/agents/check | {} | Agent check result | J | C | local | no |
| POST | /settings/agents/:id/inspect | {} | LocalAgent | J | C | local | no |
| POST | /agent-runtimes/bridge/:bridge/inspect/:id | {} | LocalAgent | J | C | missing | no |
| GET | /launch-host | ?context | {hostAgent?} | – | M | local | no |
| GET | /super-agent/resources | ?kind,query,limit,locale,modality,offset | SuperAgentResourceCatalog | – | C | missing | no |
| GET | /super-agent/preferences | – | {preferences:SuperAgentPreferences} | – | C | missing | no |
| PATCH | /super-agent/preferences | Partial<SuperAgentPreferences> | {preferences} | J | C | missing | no |
| GET | /super-agent/chats | ?gameId | {conversations:SuperAgentChatSummary[],externalTasks?} | – | C | owner | no |
| POST | /super-agent/chats | createSuperAgentChat input incl. requestId?,turn? | {conversation:SuperAgentChat,turnStarted?} | J | C | owner | no |
| GET | /super-agent/chats/:id | – | {conversation:SuperAgentChat} | – | C | owner | no |
| PATCH | /super-agent/chats/:id | {title?,pinned?,activeArtifactId?,permissionMode?,addArtifact?,removeArtifactId?} | {conversation} | J | C | missing | no |
| DELETE | /super-agent/chats/:id | – | {deleted} | – | C | missing | no |
| GET | /super-agent/chats/:id/events | – | SSE text/event-stream | E | C | owner | no |
| POST | /super-agent/chats/:id/turn | SuperAgentTurnInput | {conversation} | J | C | owner | no |
| POST | /super-agent/chats/:id/stop | {} | {conversation} | J | C | owner | no |
| POST | /super-agent/chats/:id/approve | {approvalId,accepted,alwaysAllow?} | {conversation} | J | C | missing | no |
| POST | /super-agent/chats/:id/compact | {} | {conversation,compactedCount,summary} | J | C | missing | no |
| POST | /super-agent/chats/:id/model | {model,requestId?} | {conversation} | J | C | missing | no |
| POST | /super-agent/chats/:id/queue | SuperAgentTurnInput | {conversation} | J | C | missing | no |
| PATCH | /super-agent/chats/:id/queue/:item | Partial<SuperAgentTurnInput> | {conversation} | J | C | missing | no |
| DELETE | /super-agent/chats/:id/queue/:item | – | {conversation} | – | C | missing | no |
| POST | /super-agent/chats/:id/queue/:item/send | {} | {conversation} | J | C | missing | no |
| GET | /super-agent/chats/:id/export | – | BIN ZIP | – | C | signed | no |
| POST | /super-agent/chats/:id/annotations | UP {dataUrl} | {id,screenshotUrl,screenshotPath} | J | C | missing | no |
| GET | /super-agent/chats/:id/annotations/:png | – | BIN PNG | – | C | signed | no |
| POST | /super-agent/preview-annotations/:session | UP {dataUrl} | {id,screenshotUrl,screenshotPath} | J | C | missing | no |
| GET | /super-agent/preview-annotations/:session/:png | – | BIN PNG | – | C | signed | no |
| POST | /super-agent/chats/:id/preview-snapshot | {path,width?,height?} | BrowserScreenshotResult | J | C | missing | no |
| DELETE | /super-agent/chats/:id/browser/:tab | – | Status only | – | C | local | no |
| DELETE | /super-agent/browser/:session/:tab | – | Status only | – | C | local | no |
| POST | /super-agent/external-tasks/:studio/:project/dismiss | – | {dismissed} | – | C | missing | no |
| POST | /super-agent/feedback | submitSuperAgentFeedback input | {id,createdAt,filePath,turnFeedback?} | J | C | missing | no |
| POST | /super-agent/uploads/tickets | UP {name,relativePath,chatId?,mimeType,sizeBytes} | 201 {uploadId,uploadUrl} | J | C | missing | no |
| POST | /super-agent/uploads/:id/confirm | – | {attachment:SuperAgentResourceAttachment} | – | C | missing | no |
| GET | /super-agent/uploads/:id | ?format=json | FileContentResponse | – | C | missing | no |
| GET | /super-agent/uploads/:id | ?download | BIN attachment | – | C | signed | no |
| HEAD | /super-agent/uploads/:id | – | File metadata | – | C | signed | no |
| GET | /super-agent/files | ?chatId,workingDir,query,limit | {items:SuperAgentResourceAttachment[]} | – | C | missing | no |
| GET | /super-agent/file-content | ?chatId,rootId,rootKey,path | FileContentResponse | – | C | missing | no |
| GET | /super-agent/file-content | ?raw=1,chatId,rootKey,path | BIN file | – | C | signed | no |
| POST | /super-agent/file-roots | {workingDir} | RegisteredFileRootEntry | J | C | local | no |
| GET | /models/status | ?refresh | GatewayStatus | – | M | missing | no |
| GET | /models/catalog | ?refresh | {models?:Model[],mode?} | – | M | missing | no |
| GET | /models | ?offset,limit,refresh | {models:Model[],nextOffset?} | – | M | missing | no |
| GET | /model-catalog/search | ?q,dimension,cursor,locale | {models:CatalogModel[],nextCursor?} | – | C | missing | no |
| GET | /model-catalog/kit-preview/:category/:name | – | BIN PNG | – | C | signed | no |
| POST | /model-catalog/open | {conversationId,query?} | {artifact} | J | C | missing | no |
| POST | /model-catalog/acquire | {conversationId,id} | {artifact} | J | C | missing | no |
| POST | /model-catalog/import | {gameId,catalogId,palette} | Import result | J | C | missing | no |
| GET | /template-catalog | ?category,covered,limit,offset,locale,query | TemplatePage | – | M | missing | no |
| POST | /phase1/call | {name:openmotion_assets_use,arguments,channel:gui} | AssetListResult or {asset} or {job} | J | M | missing | no |
| GET | /assets/:id/versions/:version/file | ?download,title | BIN asset | R | M | signed | no |
| HEAD | /assets/:id/versions/:version/file | – | File metadata | – | M | signed | no |
| GET | /assets/:id/versions/:version/media | – | BIN historical asset reference | R | M | legacy | no |
| GET | /assets/:id/versions/:version/thumbnail | ?spec | BIN thumbnail | – | M | signed | no |
| GET | /brand-kits/catalog | – | Brand kit catalog | – | M | missing | no |
| GET | /brand-kits/catalog/:id/:asset | – | BIN catalog artwork | – | M | signed | no |
| GET | /brand-kits/:id | – | Saved kit or 501 | – | M | missing | no |
| GET | /brand-kits/:id/files/:name | – | BIN package.zip, poster.png or preview.mp4 (deferred) | R | M | signed | no |
| GET | /exports/:job/view | – | BIN media stream | R | M | signed | no |
| GET | /exports/:job/download | – | BIN attachment | – | M | signed | no |
| GET | /exports/:job/file | – | BIN historical export | – | M | legacy | no |
| GET | /web-publish | – | WebPublishListResponse | – | M | legacy | no |
| GET | /web-publish/game/:id | ?filePath,refresh,sourcePath,embedUrl,title,revision | WebPublishStatusResponse | – | M | missing | no |
| POST | /web-publish/game/:id | {filePath?,workspaceId?,deployMode?,revision?,pinRevision?,name?,sourcePath?,embedUrl?} | {publication,deployment,url,updated} | J | M | missing | no |
| DELETE | /web-publish/game/:id | {filePath?,sourcePath?,embedUrl?} | {publication,deployment} | J | M | missing | no |
| GET | /web-publish/motion/:id | ?filePath,refresh,sourcePath,embedUrl,title,revision | WebPublishStatusResponse | – | C | missing | no |
| POST | /web-publish/motion/:id | {filePath?,workspaceId?,deployMode?,revision?,pinRevision?,name?,sourcePath?,embedUrl?} | {publication,deployment,url,updated} | J | C | missing | no |
| DELETE | /web-publish/motion/:id | {filePath?,sourcePath?,embedUrl?} | {publication,deployment} | J | C | missing | no |
| GET | /web-publish/design/:id | ?filePath,refresh,sourcePath,embedUrl,title,revision | WebPublishStatusResponse | – | C | missing | no |
| POST | /web-publish/design/:id | {filePath?,workspaceId?,deployMode?,revision?,pinRevision?,name?,sourcePath?,embedUrl?} | {publication,deployment,url,updated} | J | C | missing | no |
| DELETE | /web-publish/design/:id | {filePath?,sourcePath?,embedUrl?} | {publication,deployment} | J | C | missing | no |
| GET | /publish/wechat/state/:id | – | WechatPublishStatus | – | C | missing | no |
| POST | /publish/wechat/state/:id/appid | {appid} | WechatPublishStatus | J | C | missing | no |
| POST | /publish/wechat/state/:id/confirm | {step} | WechatPublishStatus | J | C | missing | no |
| POST | /publish/wechat/state/:id/confirm-upload | {present} | WechatPublishStatus | J | C | missing | no |
| POST | /publish/wechat/state/:id/ip-check | {} | WechatPublishStatus | J | C | missing | no |
| POST | /publish/wechat/state/:id/preview | WechatAdUnitsInput | WechatPublishStatus | J | C | missing | no |
| POST | /publish/wechat/state/:id/upload | {version,desc,confirmMissing?,...adUnits} | WechatPublishStatus | J | C | missing | no |
| GET | /publish/wechat/credentials | – | {saved:[{appid,savedAt}]} | – | C | missing | no |
| PUT | /publish/wechat/credentials | {appid,privateKey} | {appid,hasKey,savedAt} | J | C | missing | no |

## Handoff notes

1. Start with anonymous runtime config, discovery, chat editing, generation, attachments and isolated preview. The gateway must treat runtime-config as public even though it currently matches the owner-only generic single-ID rule. The ID matcher accepts only ASCII word characters, tilde and hyphen. For anonymous trials allow only public templates and pins, never arbitrary owner drafts. Keep preview-url origin, path and revision checks. Game also permits guest play counts via POST /games/:id/play. Guest random-trial uses POST with a bounded JSON body. Current publicReads and the GET-only anonymous reader both exclude it.
2. Upload bytes via **PUT uploadUrl** (cross-origin HTTPS, Content-Type application/octet-stream, browser Content-Length equal to sizeBytes, no cookies, no redirects, 2xx empty). The backend consumes a user/workspace-bound single-use Redis ticket within 600 seconds and stores the verified bytes through the existing conversation store. Require storage CORS for PUT, CSP connect-src and lifecycle expiry for abandoned or replayed staging objects under game-chat-staging/ (one day, verify bucket initialization). The old POST /super-agent/uploads sent a file body, Content-Type, percent-encoded X-File-Name and X-File-Path and optional X-Super-Agent-Chat-Id. The gateway drops these three headers. Do not open that proxy for mounted uploads. PNG annotation JSON is separate.
3. BIN rows document current consumers, not requests to proxy bytes. Game must migrate readers to signed downloads including ZIP, media elements and historical artifacts. Gate JSON and raw variants separately (format=json, report=1, raw=1). D uses a per-file ticket with a fixed independent HTTPS /model-preview/v1/index.html frame and a CORS-enabled download URL. No redirects. A missing D ticket disables preview. No general-purpose URL relay.
4. Restrict phase1 to the Game asset actions list/get/generate/status/retry_save/cancel with normal Game checks. Confirm anonymous model/catalog reads separately. Mixed historical chats can offer Motion or Design sharing through the same popover. Verify that feature before enabling those conditional endpoints. Review sensitive WeChat operations separately before enabling, omit request bodies from logs. A missing rule is not blanket approval. Saved brand kits are deferred by Game. Local file roots, launch-host, account operations, project management and a browser WebSocket are not gateway prerequisites.
5. Main call sites under studio/src are motion/game/gameCatalogRuntime.ts, gameCommunityServer.ts, gameTrendBoard.ts, externalPlayableGames.ts, heroDrawing.ts, super-agent/superAgentClient.ts, gameTuningStore.ts, GameReplayGuard.tsx, ArtifactBrowserPane.tsx, ArtifactDeliverableCard.tsx, ModelCatalogView.tsx and gamePublish/{gamePackage.ts,GamePublishPanel.tsx,wechatClient.ts}. Mounted replacements live in packages/game/src/host/api/{paths,index,agents,client,publish,upload}.ts. Account settings use the shell bridge. The diskless guard is in host/account/session.ts and super-agent/launchHost.ts. Game routes are in src/entrypoints/api.ts, src/routes/games, server.ts and gateway/cloud-bridge.ts.
