# Local Pricing A/A control contract and stop procedure

**Preparation only — do not enroll or publish an enabled configuration.**
The owner approved a dedicated read-only config URL and signing key, not
an A/A launch. The existing Pricing/CLI/console, checkout, payment and
entitlement decisions are unchanged by either label or a stop.

## Config and publication boundary

Fixed URL: `https://releases.open-design.ai/open-game/pricing-experiment/v1/config.json`.
This is separate from source-update manifest/bundle paths. There is no
runtime URL or verification-key override. Only the built-in Ed25519 public
key can verify config. The dedicated company GitHub Actions repository
secret in `nexu-io/opengame` is
`OPENGAME_PRICING_CONFIG_ED25519_PRIVATE_KEY`. The public key is pinned
in `shared/pricing-rollout.ts`; its SPKI SHA-256 fingerprint is
`10d303d418ae390365ad409d3cdc04cfd18c2ab18189ef723882e21a0f3463cc`.
Never print, download, embed or pass private material through workflow
inputs, URLs, command-line arguments or repository content.

The existing release workflow (`publish-source-update.yml`) publishes to
R2 using its existing repository R2 credentials and endpoint/bucket
variables. Its main push and six-hour schedule **must not** write this
config or refresh an AA lease. After the consumer is merged, the separate
manual **Verify Pricing config signing (no publication)** workflow on
trusted main can use the dedicated secret to sign an inert off fixture
in memory and verify the consumer pin. It cannot upload a document or
enable enrollment. A real publication requires separately authorized
owner-controlled publishing, with reviewed access to the signer and
existing release storage. If additional permissions or infrastructure
are needed, use a separate authorized publication PR. Do not publish
even the first off document without the owner's release confirmation.

The exact JSON envelope is `{"payload":"<base64url>","signature":"<base64url>"}`.
Sign the exact UTF-8 bytes of the compact JSON payload with Ed25519; both
strings use canonical unpadded base64url. No extra or duplicate keys,
unknown phases, device/account/fingerprint data, scripts, commands,
URLs or arm fields. The response body is bounded to 8 KiB.

Example initial **off** payload (illustrative dates, not scheduled
enrollment or an already published document):

```json
{
  "experiment_id": "opengame_pricing_first_v1",
  "phase": "off",
  "allowed_commits": [],
  "enrollment_start_at": "2027-01-01T16:00:00.000Z",
  "enrollment_end_at": "2027-01-08T16:00:00.000Z",
  "observation_end_at": "2027-01-15T16:15:00.000Z",
  "rollout_basis_points": 0,
  "generation": 1,
  "revision": 1,
  "issued_at": "2027-01-01T15:55:00.000Z",
  "expires_at": "2027-01-01T16:00:00.000Z"
}
```

- Timestamps must be exact UTC ISO milliseconds. Start cannot precede
  the main campaign's exclusive end; end > start; observation end
  >= enrollment end + 7 days + 15 minutes. Issued < expires.
- Generation and revision are positive integers <= 86,400,000 (the
  tracking integer contract). First AA after initial off and each
  restarted run uses a new generation and greater revision.
- AA needs 1–32 unique full lowercase Git commit hashes for approved
  running builds, rollout basis points 0–10,000 and signed lease length
  <= 5 minutes. A/A uses the existing device arm hash unchanged; rollout
  selection has the distinct namespace
  `opengame_pricing_first_v1 + NUL + rollout + NUL + device_id`.
  No device identity is sent in the config request.
- Within a generation, freeze the commit set, percentage and start.
  Only a greater signed revision can extend end/observation monotonically.
  A repeated revision with different payload is rejected. During
  observation, continued AA labels support repeated entry joins; the
  primary cohort uses first eligible entry < enrollment end. At
  observation end no new AA labels are emitted.

## Consumer and diagnostics

The consented local OpenGame server starts independent refresh at startup;
a later authoritative guest read from an explicit permanent surface can
start refresh after opt-in. Refresh may run during the campaign to observe
default off, but P8's inactive/post-campaign eligibility still gates every
assignment. The local server's startup, existing account response and
navigation never wait on the config. First click
without a verified lease is baseline; an asynchronous later success
cannot retroactively enroll it. No extra external billing fields.

Refresh uses the fixed HTTPS URL, no redirects, credentials, referrer
or identity parameters, a five-second timeout and roughly 55-second
nonoverlapping poll. Verify signature and schema, HTTPS Date (Age if
present; otherwise zero), clock skew <= 60 seconds, issue time no later
than corrected server time and expiry later than the conservative maximum
of local and corrected server time. A process monotonic deadline and
absolute expiry both bound the lease. A one-second heartbeat detects
backwards wall time, drift or a lapse over five seconds (including process
suspension), clears the lease and revalidates. Repeated revisions cannot
extend their previous monotonic deadline. A sub-heartbeat suspension with
both clocks advancing identically cannot be distinguished from ordinary
execution but does not extend absolute or monotonic expiry.

Each validated advancing revision/stop is recorded atomically under the
existing local process lock in application data, not project files
(`tracking/pricing-rollout-state.json`). It contains no device or user data.
A restart never restores a lease from disk; require fresh authentication
and fail closed on malformed or unavailable state. Do not reset this file
during update, restart or telemetry opt-out. Previously accepted payload
and stopped generation prevent old signed on from overriding a durable
stop. Hostile deletion/editing of a local state file is not a remote
security boundary.

For permanent opportunities, consented entry events include:

| Field | Meaning |
| --- | --- |
| `pricing_device_known` | Platform pseudonymous identity available, independent of config state. |
| `pricing_rollout_state` | `config_unavailable`, `remote_off`, `local_off`, `entry_ineligible`, `before_window`, `after_window`, `version_unknown`, `version_excluded`, `device_unknown`, `out_of_rollout`, `assigned`. Only assigned post-campaign entries receive AA labels. |
| `pricing_rollout_generation`, `pricing_rollout_revision` | Verified config identifiers when available; not a device identifier. |

Unknown identity is baseline, not enrolled; unavailable config is baseline.
Compare opportunities by target build, surface, consent, generation,
window and state, including unknown device and unavailable config.
Existing `app_commit` telemetry is a seven-character prefix; verify
unique mapping to approved full build hashes. Do not infer coverage of
all installations from observed clicks or count old clients as eligible.

## Stop procedure and launch gates

1. Check the actual deployed main campaign has ended (including preview,
   landing and checkout), and the approved consumer build is installed
   on the intended source/npm/desktop populations. Never claim old
   clients can be stopped remotely. Confirm the owner, access and
   separate authorization before enabling.
2. Before any AA, prove the dry-run signing pin, initial **off**
   publication and client-observed revision in an authorized staging
   or baseline release. Test both arms with mocked clocks/config and
   real installed supported channels, unknown identity/version, DNT,
   reload/restart, signed invalid/reordered docs, skew/sleep, offline
   expiry and original auth/entitlement behavior. Verify online stop
   within two minutes and lease lapse within five minutes, including
   actual CDN edge Date/Age and cache policy. Serve config with
   `Cache-Control: no-store, max-age=0` and bypass edge caching; prohibit
   stale-if-error. Verify that a nonzero Age measures elapsed time since
   the response Date, not time added to a newly generated edge Date.
   These are acceptance
   targets, not a claim of current production propagation.
3. A legitimate enabled run needs an independently controlled signer
   refreshing issued/expiry and increasing revision comfortably before
   five-minute expiry (for example every two minutes). Ordinary release
   jobs cannot meet or override that control. Do not launch until the
   authorized signer, cache propagation and on-call stop access are
   proven. Do not set an environment variable to bypass the remote lease.
4. Emergency stop: halt the enabled signer first, publish authenticated
   **off** at current/new generation with revision >= high-water,
   confirm latest edge revision and client diagnostics, and verify no
   new AA records. A valid signed off clears admission immediately even
   if clock/expiry is unsuitable for on. Same/new generation and
   revision lock the generation durably; older signed off clears the
   current lease but only a newly fetched current valid AA may recover.
   Bad signature, fetch error or expiry also fail closed. This changes
   telemetry labels only, never interrupts active sign-in or checkout.
5. Invalidate the stopped cohort, preserve historical events, investigate
   failures and coverage. A resumed run requires separately approved
   generation/revision and UTC window; no automatic re-enable. For key
   rotation, stop under the existing key, release a consumer with the
   new pinned key, rotate the owner-controlled secret using approved
   access and verify the pin. Old clients fail closed on new signatures.
   Never reset stop watermarks or run active AA during rotation.

No enabled config, release, payment simulation or PostHog setting change
is part of this implementation. Actual staging/off publication,
installed version adoption, CDN stop exercise and final experiment
authorization remain explicit go/no-go prerequisites.
