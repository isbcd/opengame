# Step 6b · Legacy page rollout

Keep the control at **0** until the [Test rehearsal](apps-page-test.md) passes, step 6 makes every destination available to ordinary visitors, and the owner and company approve the specific production action. Each production read, write, verification and rollback needs authorization. Never change the gateway weight to control this rollout. Leave preview traffic alone.

## Routing contract

Game handles both legacy paths after dedicated handlers and static file selection. The separate Super Agent alias uses the same decision. The only source is the direct apps host on the configured HTTPS origin. The destination is fixed to the public Studio origin and prefix in [legacy-page-navigation.ts](../../src/entrypoints/legacy-page-navigation.ts). Require OIDC, trusted passthrough, working handoff and canonical routes from #1418. A forwarded host or user header cannot enable this route. Missing or conflicting navigation metadata, protocols, desktop signals, billing returns, credentials, ambiguous paths and non-pages stay local.

For eligible GETs the server reads the existing session once. The [decision](../../src/entrypoints/legacy-page-rollout.ts) uses the verified user ID across sessions. A guest first receives a random seven-day host-only cookie on the old page. An unconfirmed guest stays there during partial rollout. At 100% no bucket or guest cookie is required. Session errors still stay local. Signing in or switching accounts can move a browser once. Changing paths, replicas, time or revision does not affect membership. Percentages describe identities, so the request mix can differ.

## Controlled operation

Use the existing command Redis **primary** and a single isolated key per environment, `om:rollout:apps-pages:v1`. Verify isolation, primary routing, capacity, persistence, failover consistency and a scoped change identity with audit logging beforehand. No public control route exists. The application only reads this key. It uses a 75 ms read deadline and never reuses a previous decision. A missing, malformed or unavailable value keeps traffic local. Do not expire, delete, restore an older snapshot of, or manually edit this key.

1. Record the approved environment, operator, verifier, image digest, Git revision, previous value, expected revision, requested percentage, justification and rollback authorization. Check both delivery paths and the actual rule weights independently.
2. Read the single key from the primary. Supply its exact value, or `absent` for first initialization, as the first argument to [the atomic Lua operation](apps-page-rollout.lua). Supply the desired decimal percentage as the second. The script takes exactly one key. Run through the approved internal Redis change tool. Grant only the required single-key operation. Never put connection details in shell history or evidence.
3. Initialization only permits zero. Every successful change increments the revision, including a downgrade. For example, `absent` and `0` produce `v1:1:0`. That value and `5` produce `v1:2:5`. Reusing `v1:1:0` must fail. On a race or uncertain acknowledgement, reconcile against the primary and audit trail before taking any further action.
4. Read back the value, record UTC acknowledgement time, and run approved probes against each replica over B and C. Compare the last observed revision with the readback after fresh probes. Start observation only after agreement. Record concurrent changes to code, routing, cache and actual weights.

| Cumulative percent | Minimum observation | Focus |
| --- | --- | --- |
| 0 | 30 min baseline | Both sides reachable, telemetry and rollback ready |
| 5 | 15 min | Repeat navigation, B/C parity, holdouts |
| 20 | 20 min | Handoff, guest, switch, logout and desktop |
| 50 | 30 min | Deep links, attribution, streams, uploads and billing |
| 100 | 30 min | All eligible journeys and protocol negatives |

## Readback and rollback

Use the restricted metrics scrape. Group five-minute counter increases by instance, image and page family. Keep revision and rule weights on the change timeline. Never record IDs, tokens, bucket inputs, cookie values, raw URLs or queries.

- `opengame_apps_navigation_total{decision="redirect"}` counts migration decisions. Compare by `percent` and `page`. Alert on `control_error`, `session_error`, unexpected `unset`, read failures in `opengame_apps_navigation_read_errors_total` and disagreement in `opengame_apps_rollout_revision`. Zero revision means no confirmed value. An idle replica needs a fresh probe.
- `opengame_rollout_documents_total` counts legacy holdout responses and trusted Studio document responses by site, page family and status. Separate 200, 304, native redirects, 4xx and 5xx. This covers responses built by the document handler. OD must supply edge, gateway, B/C attribution, upstream failures, cache, latency, loop and real arrival evidence. The Studio counts include direct visits. Use approved linked synthetic journeys where attribution is unavailable.
- Compare page error rates against matching baselines, excluding known invalid traffic and expected denials. Suggested limits are increases below 1 percentage point for 4xx and 0.5 for 5xx, with at least 200 pages per active group per step. Require the account team to reconcile at least 20 matured issuance samples, including timeouts after 60 seconds, same-account success at least 99% and a drop of at most one point. Check payment and protocol journeys independently. Missing samples, attribution gaps or a single bad window warrant holding the current step.
- For two consecutive bad windows or failed handoff criteria, use the authorized operation to return to the last passing step. For a loop, account mix-up, payment failure, protocol redirect, broken desktop or critical alarm, invoke the approved rollback to **0** immediately. Verify the new revision and old responses across replicas and regions. If writes fail while reads remain positive, escalate for the separately approved default-off deployment. Preserve Studio, callbacks and in-flight payments and sign-ins. Never redirect Studio back to apps.
