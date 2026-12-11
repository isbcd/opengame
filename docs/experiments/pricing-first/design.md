# Local visitor Pricing-first experiment (preparation only)

**Status: NOT running.** This change records attribution and prepares an A/A
assignment. It does not ship a Pricing-first route or activate enrollment.
Every visitor continues to use the existing route, even during a future
authorized A/A run. Do not publish an enabled configuration, change
PostHog settings, or merge/deploy as part of preparing this experiment.

## Decision and scope

OpenGame #347 changed commercial browsing from a public Pricing link to
local CLI sign-in followed by console plans. In the December 2–8, 2026
audit (cutoff 14:00 UTC December 8), 397 terminal commercial-entry
authorization attempts on local OpenGame included 133 successes (33.5%),
46 cancellations and 161 expirations (40.6%). Only 11/190 (5.8%) of explicit
feature-gate attempts expired. These are *terminal attempts*, not all
clicks or unique people. The 24-hour matured known-guest click cohorts
before/after #347 recorded 4/1,061 (0.38%) and 1/663 (0.15%) positive
same-entry subscription payments. The cohorts are not randomized, include
mixed versions, and have very few payments. No causal conversion claim follows.

| Arm | Planned behavior |
| --- | --- |
| Control | Current path: authoritative local account check, CLI authorization for a guest, then console plans; current error/fallback and retry behavior. |
| Treatment (future change) | Authoritative local guest check, open the existing public Pricing URL first. Sign in on the web when purchasing; connect the local account only upon an explicit Studio sign-in or feature requiring it. Do not automatically start CLI on payment return. |
| Both in A/A | Control behavior, regardless of assigned label. |

Use only OpenGame standalone/local with a known signed-out account and the
five canonical browse hooks: `header_pricing`, `bf_banner`,
`explore_bf_hero`, `explore_bf_grid`, `model_hub_bf_pill`. Exclude
authorizing, signed-in, reauthentication, unavailable/unknown accounts,
feature gates, explicit sign-in, campaign modal image/discount, OpenMotion
and hosted/cloud. After the campaign, both the neutral header Pricing
entry (`PricingEntry`, including its header layout in the sidebar) and
the persistent sidebar upgrade card (`SidebarUpgradeCard`) remain.
Both currently use the canonical `header_pricing` hook, which does not
distinguish them from each other or from other callers of that hook.
Post-campaign measurement must distinguish these two permanent surfaces
without changing the hook or randomizing devices separately.
No changes to pricing, offers, entitlements, account intent security, copy,
or feature-gate behavior. Do not reuse web sign-in as local authorization.

## Assignment and attribution

The earlier Black Friday modal trial (#248, commit `49a5ef0619`) used
sticky random 50/50 browser-profile localStorage labels and joined
payments through the claim's entry ID. #306 ended that trial;
`magi2LaunchModalConfig.ts` now serves the winning arm with a QA preview
URL override. Do not reuse a browser-profile assignment or preview URL
for device-level pricing enrollment. Local OpenGame consumes a dedicated
signed, short-lived configuration from the fixed first-party release
origin (see [rollout and emergency-off contract](rollout.md)). A valid
remote lease, approved running build, selected rollout bucket and
permanent post-campaign entry are all required for A/A. Missing, invalid,
expired or unavailable configuration means baseline. The former
`OPENGAME_PRICING_AA_ENABLED=1` opt-in cannot bypass the remote lease;
an explicit false or unrecognized value can only suppress enrollment.
The landing site's flags and cloud environment do not control local
installations. Do not publish an enabled configuration here.

Randomization unit: the existing pseudonymous platform `device_id` from
`tracking/device.ts`; not `distinct_id` (installation identity), IP, user
account or browser cookie. SHA-256 of
`opengame_pricing_first_v1 + NUL + device_id`, first unsigned big-endian
32 bits, below half = control, otherwise treatment. This keeps a device
in one arm across workspaces, hooks and sessions. No fallback for an
unavailable device identity. Respect the existing telemetry preference,
environment lock, and browser DNT. Only telemetry-enabled devices with
available identity are eligible for assignment. Require the existing
`deploymentMode() === 'local'` predicate (exclude hybrid and cloud). A/A and future A/B are
separate analysis phases; do not pool their results. Reuse the label hash
for the later treatment only after the A/A acceptance and new release
are authorized. Prevent overlapping phases and wait for the previous
cohort's full 7-day follow-up before a new phase starts.

The existing authoritative `GET settings/account` on the guest route
now receives the raw per-click entry UUID and canonical hook for the five
browse hooks. The local server records `pricing_entry_attribution` only
for a signed-out OpenGame account, independently of CLI or payment success.
No second account lookup or new wait precedes existing navigation.
Fields:

- `experiment_id=opengame_pricing_first_v1`, `experiment_phase=baseline|aa`,
  `experiment_arm=control|treatment|unassigned`. Baseline is always
  control and is not experimental data; unknown device remains baseline.
  The unassigned arm is retained for historical event compatibility.
- Optional `pricing_surface=header|sidebar|other|unknown` and
  `pricing_campaign_state=inactive|active|preview|unknown` distinguish
  the two permanent callers of `header_pricing` without changing the
  billing hook. Header refers to the PricingEntry component, including
  its sidebar layout; sidebar refers to SidebarUpgradeCard, including
  its collapsed layout. Other callers retain baseline measurement. The
  authoritative local account read accepts only closed values; missing,
  invalid or ambiguous parameters and historical events without surface
  metadata are unknown, never inferred from hook or URL. Only explicit
  header/sidebar entries with inactive campaign state and server time
  on or after the main campaign end can receive A/A labels. Preview,
  active and unknown campaign states remain baseline. Surface is a
  descriptive slice, not a second randomization: enroll once per device,
  stratify by first entry, include later qualifying entries from either
  surface and report cross-surface exposure separately.
- For explicit permanent surface opportunities, optional
  `pricing_rollout_state`, `pricing_device_known`, and verified
  `pricing_rollout_generation` / `pricing_rollout_revision` diagnose
  availability, the exact version gate, and rollout selection. Include
  unknown device and unavailable config opportunities in coverage, not
  just assigned entries. A device ID or arm is never sent to the
  configuration service. See [state contract](rollout.md#consumer-and-diagnostics).
- `hook_id`, `entry_id` (raw UUID), `entry_occurred_at` (authoritative
  read time). The existing tracking sender adds product, environment,
  installation, hashed platform device, version and platform fields.
- A browser `ui_click` is still the route result, not the enrollment.
  Original sign-in attempt/result and billing handoff retain their entry
  IDs. Concurrent clicks/retries can produce several entries; an
  authorizing click is not a new eligible exposure. Deduplicate by entry
  and enroll a device only on its first eligible entry. Exclude and
  investigate conflicting assignments, don't silently reassign them.

The first-party Pricing and console links already carry `od_entry_source`,
`od_entry_id=opengame-UUID`, `od_origin=opengame`, `od_entry_at`, and
placement/context. Preserve them through web auth, checkout and the
server payment receipt. Both arms use the same per-click UUID; every
qualifying entry in the device's follow-up window can join a receipt.
For 420348, derive payment arm and device by joining the receipt's entry
ID to the entry event, not by treating AMR's account-scoped distinct ID
as the originating device. Exact UUID join; strip only the OpenGame
prefix (accept a raw UUID only on an OpenGame-attributed receipt).
Audit a prefix/source conflict separately.

**Cross-service launch blockers — not implemented by this OpenGame-only
patch:**

- The audited AMR source (`1e2e7dc1` and inspected `origin/main`) accepts
  `od_device_id` in the URL only for `open_design`, not OpenGame:
  `apps/web/src/lib/open-design-attribution.ts` and
  `services/api/src/billing/workspace-commerce/attribution.ts`.
  It also has no supported experiment-arm field on the billing
  attribution contract. Sending new URL parameters now would silently
  lose or improperly broaden them. This patch intentionally keeps the
  existing no-device-data-in-URL boundary. The receipt join provides
  derived device/arm attribution for matches; it does **not** claim
  direct device/arm metadata on the authoritative receipt.
- Landing previously overwrote the source with `open_design` in
  `app/_lib/posthog-analytics.ts` (old checkout `68e50e2f`). Its inspected
  `origin/main` at `b6244282` now uses `app/_lib/campaign-handoff.ts`,
  preserving a validated complete inbound entry tuple and `od_origin`
  such as `opengame`. Verify that the deployed site includes this fix,
  then test Pricing → web sign-in → checkout → receipt attribution.
  Source inspection is not a live checkout test.
- With billing/measurement owners, prefer server-side entry correlation
  to enrich receipts rather than sending a persistent device identifier
  via external URLs. If direct receipt metadata is required, extend
  the consented cross-service attribution contract and test the web,
  CLI, console intent, checkout, webhook and mirror paths; don't
  repurpose another product's origin or encode an arm in a UUID.
- Add/verify actual public Pricing render and plans render keyed by entry,
  checkout creation, reliable auth-start (and terminal) events, refund
  and paid-capability success. Opening a browser is not evidence of render.
  In the audit window, project 420348's semantic pricing page views had
  no entry ID, and its 112 plan exposure events were attributed to
  OpenDesign, not OpenGame. These cannot establish an OpenGame render
  funnel. Reconcile project 420348's workspace-payment mirror with authoritative
  billing receipts (including personal/other payment paths); missing
  attribution is not evidence of nonpayment. Resolve these before
  live A/A acceptance and before A/B. No production payment simulations.

## Metrics, denominator and timing

Primary business decision metric: D7 positive initial subscription or
upgrade payment per randomized eligible device from its first Pricing
intent (intention to treat), counted once, irrespective of actual route,
authentication or checkout. Include receipts associated with repeated
eligible entries within the device's D7, deduplicate by authoritative
receipt/operation ID and device. Analyze both arms on the same denominator.
Report D7 payment / actual rendered Pricing or plans separately as a
descriptive conditional funnel metric, not the causal primary (actual
arrival is affected by treatment). Separate initial from upgrade payments;
exclude zero-dollar, renewal, recharge and seat-increase payments.
No cross-device attribution by IP/account guesses; account bridge only
where consented and verified. Unmatched receipts/entries remain visible
as coverage and sensitivity bounds, not silently excluded from denominator.

Secondary: actual Pricing/plans render by D1, time to first render,
checkout success, authorization completion / all deduplicated terminal
attempts (including cancellation), expiry / all terminal attempts, and
CLI starts/success/expiry per 100 eligible devices (includes those never
starting CLI). Report conditional auth rates as mechanism only. Obtain
auth starts to estimate unreported terminals; don't assume an expired
attempt means intentional abandonment.

Guardrails: overall local auth success including explicit functional
gates, auth error/expiry and browser/resolve errors (429/5xx), pricing
availability and repeated browser opens; D7 paid-to-connected/local
entitlement and first successful use, account mismatch; D30 refund rate
by paid receipt (plus refund amount and net revenue per eligible device).
Monitor unrelated explicit gates in the same local version and compare
assigned devices separately from overall local traffic. Reconcile refund
facts with billing, not client checkout return. Keep campaign,
version, platform and locale cuts descriptive; no retrospective
arm exclusions based on outcomes.

### Power and duration

Assume equal split, two-sided alpha=.05, 80% power, two-proportion normal
approximation. Per-arm sample:
`ceil((1.96*sqrt(2*pbar*(1-pbar)) + 0.8416*sqrt(p0*(1-p0)+p1*(1-p1)))^2/(p1-p0)^2)`.
For rare outcomes use an exact/binomial simulation at preregistration.
These D7 baselines are **scenarios, not observations**: the audit had
only five same-entry payments in the two matured D1 guest-click cohorts.
Audit daily 66/48/78/53/59 distinct terminal identities, header Pricing
32/11/32/24/22; neither is a first-eligible device count. Use 20–60
first-eligible devices/day after the promotion as a planning range only.
Re-estimate using the baseline/A/A mature device cohort. Do not pool
other products or intentional feature gates to manufacture sample.

| Scenario | Devices per arm | Days at 60/day incl. 7d maturation | Days at 20/day incl. 7d maturation |
| --- | ---: | ---: | ---: |
| D7 paid 1% → 2% | 2,319 | 85 | 239 |
| D7 paid 0.5% → 1% | 4,673 | 163 | 475 |
| D7 paid 0.4% → 0.6% | 19,524 | 658 | 1,960 |
| D7 paid noninferiority 0.5% baseline, -0.25pp margin | ~12,496 | 424 | 1,257 |
| D1 render 40% → 50%, secondary | 388 | 20 | 46 |

The noninferiority example uses one-sided alpha=.025 and the normal
approximation at equal rates; the margin would allow a 50% relative
loss, already too wide for many business decisions. Lock an acceptable
commercial margin with the owner after A/A, before any A/B. The table
excludes A/A, technical canary and D30 refund follow-up; inflate by
1/(1-loss fraction) for genuinely missing observation (never drop
observed nonconverters). Earliest meaningful A/B read is at least two
full enrollment weeks plus 7 days; approximately 20–46 days for the
example secondary UX signal; even doubling payment may need months.
A short run can establish UX improvement, not business noninferiority.

## A/A protocol (future authorization required)

1. Confirm the campaign has actually ended. The Year-End campaign
   window in `studio/src/motion/campaignAttribution.ts`
   (`BLACK_FRIDAY_STARTS_AT` / `BLACK_FRIDAY_ENDS_AT`) is
   December 10, 2026 17:00 to January 2, 2027 00:00 Beijing time
   (December 10 09:00 UTC to January 1 16:00 UTC), start inclusive
   and end exclusive. `YEAR_END_HERO_ENDS_AT` is January 1, 2027
   00:00 Beijing time (December 31, 2026 16:00 UTC): only the hero
   ends a day earlier. Check the actual deployed campaign across
   Studio, landing and checkout, including extensions and residual
   query/local-storage preview overrides for the campaign and hero.
   A/A enrollment cannot begin before January 2, 2027 Beijing
   time, and that date is a lower bound, not a scheduled launch.
   Finish cross-service prerequisites, test in an isolated/test telemetry
   environment and obtain explicit authorization from the owner for the release,
   eligible population and run boundaries before enabling enrollment. Exercise at least 20
   end-to-end cases across arms: guest, already signed in, in-progress
   auth, explicit gates, cloud, cancellation, expiry, offline, retries,
   repeated clicks, browser/desktop/iframe, middle/keyboard click,
   telemetry off, identity unavailable, checkout and return. Check
   the actual receipt and local paid capability in the test environment.
2. After the separate launch approval, publish the signed A/A
   configuration only for approved installed builds and rollout population.
   Keep both routes control. Record UTC start, enrollment end, observation
   end, generation, revision, builds and rollout coverage. Run at least 7
   full enrollment days and at least 200 assigned devices (extend at
   least to 14 days if needed; if still below 200, replan, not pass).
   Keep fresh leases for the same generation, frozen rollout and build
   list through another 7 days plus 15 minutes for matured D7 and a
   clock-skew sensitivity check. The primary cohort excludes devices
   first labeled after enrollment end; labels through observation allow
   repeat-entry joins. Emergency off invalidates the run.
   Examine the whole cohort, not just the devices that signed in.
3. In [PostHog project 420348](https://us.posthog.com/project/420348),
   run the aggregate SQL below. Replace the historical example
   boundaries with the recorded UTC dates; keep the enrollment end and
   observation end distinct. The example dates are not a launch plan.
   No settings or existing insights change is needed.
   - [aa-quality.sql](aa-quality.sql): SRM on unique first-enrolled
     devices, not events, including crossover checks in the follow-up.
     Require zero crossovers/conflicting entry IDs, no known-device
     unassigned arm; unknown device coverage <=5% of entries (otherwise
     investigate platform/version). Pearson chi-square
     `(n_control-n_treatment)^2/(n_control+n_treatment)` >6.635
     (p<.01) fails. Check version/platform/entry mix, daily counts,
     stable assignment after restart and whether eligibility/enrollment
     were lost before capture. Small strata are descriptive.
   - [aa-attribution.sql](aa-attribution.sql): each event should join to
     the same Studio click and device/source, and both arms must show
     the same route distribution. Require zero known conflicting join
     keys, >=95% matching click per arm and <=5pp absolute difference
     in coverage, pending a verified reason for any missing report.
     Terminal matches are *not* expected on every click; investigate
     gaps using start/terminal data and comparison to ordinary click logs.
   - [aa-reverse-coverage.sql](aa-reverse-coverage.sql): independently
     match same-version local commercial terminal entries to Studio clicks
     and the new entry event. Restrict to approved rollout versions;
     unobserved eligibility, DNT and existing authorization mean
     unmatched terminals are diagnostic, not automatically failures.
   - [aa-auth-guardrail.sql](aa-auth-guardrail.sql): terminal attempt success,
     cancellation and expiry by assigned device and commercial, explicit
     functional sign-in, paid-feature gate or other hook; use the
     assigned-device denominator even for devices with no attempts. Compare both functional-gate and overall local
     success with a separate same-version all-local baseline.
   - [aa-funnel.sql](aa-funnel.sql): D7 ITT observed receipts and
     authorization outcomes per arm, splitting initial and upgrade.
     Allow up to 15 minutes of clock skew for exact entry-receipt joins;
     audit negative-time matches and near-D7-boundary sensitivity.
     The entry/eligibility event uses device time, not authoritative billing
     time; investigate out-of-bound skew rather than silently discard
     payments. Compare D1 actual render, D7
     terminal completion/expiry, checkout, payment and refund using
     audited receipt/render data as it becomes available. Use exact
     binomial intervals at low counts and report differences with
     confidence intervals. More than 5pp difference in route/terminal
     measures or materially different coverage warrants investigation
     before acceptance, not an automatic declaration of bias. Zero
     payments or nonsignificance cannot establish payment equivalence.
     Require test-path receipt joins in both arms, independent comparison
     with authoritative billing totals, no ambiguous/mismatched source
     and comparable coverage before counting commercial results.
4. A/A passes only on data correctness and identical routing verified
   by test and production observations; sparse purchase/refund rates
   remain inconclusive even in a passing A/A. If any prerequisite
   fails, disable enrollment, fix, and start a fresh recorded A/A
   cohort. Do not silently change assignment or rewrite past events.

## A/B launch, stops and rollback

The preparation patch has no user-visible treatment branch, by design.
A later, separately approved change must add the route at the
authoritative guest branch in `studio/src/motion/upgradeRouting.ts`,
use the same eligibility/hash and a distinct explicit A/B phase flag
(default off), preserve the attributed Pricing URL and existing
signed-in/feature-gate paths, and retain the same device assignment.
Verify the signed remote off control and actual installed-version
coverage before launch (and separately for any future A/B); an environment flag alone
is not an instant fleet-wide rollback. Verify routing and payment
attribution on the actual released version. Confirm final campaign
end, flag rollout, A/A readiness, primary metric margin, target N,
enrollment dates and stop rules with the coordinator before activating.

After successful A/A and mature follow-up, use a separate versioned hash
namespace for selecting a 10% technical canary (independent of arm)
with 1:1 labels, minimum 48 hours and full end-to-end verification.
Exclude the canary cohort from the confirmatory A/B analysis; then
enroll newly eligible devices 50/50, maintain persistent assignment.
Freeze design, campaign and major concurrent changes. Pre-register a
fixed enrollment N or fixed maximum duration based on A/A; finish D7
before testing the primary and D30 before refund acceptance.

- Immediate pause/rollback: confirmed incorrect charge, wrong-account
  association, broken plan rendering/checkout, or paid capability
  blocked by the new flow. Pause on SRM p<.01, conflicting device/entry
  arms, lost receipt attribution, or material differential coverage.
  Investigate greater than 3pp absolute decline in overall explicit
  local-gate login success or sustained elevated auth/resolve errors;
  halt expansion while investigating. Review stability daily; do not
  peek at payment p-values to stop for a win.
- At the preregistered read: compare D7 payment difference and
  confidence interval to the locked margin; look at D30 refund and
  net revenue (any confirmed attributable severe harm stops expansion).
  If paid conversion declines materially, reject treatment. If UX
  improves but power/coverage or the lower confidence bound cannot
  establish commercial protection, report "UX improved; commercial
  effect uncertain"; retain control or end trial, not automatic
  all-device rollout. Do not interpret a reduced count of CLI attempts
  as a conversion improvement.
- Rollback A/A: halt the enabling signer and publish signed off using the
  [approved stop procedure](rollout.md#stop-procedure-and-launch-gates);
  labels return to baseline while routing is unchanged. Explicit local
  `OPENGAME_PRICING_AA_ENABLED=0` can also suppress enrollment on that
  installation; unsetting it does not stop a valid remote lease.
  Rollback future A/B: switch treatment routing
  off to current control using the approved kill switch or verified
  version rollback. Keep old cohort labels, timestamp stop, track
  in-flight payments for the full D7/D30; do not erase attribution.
  Never launch the experiment or merge/publish this preparation solely
  because its tests pass.
