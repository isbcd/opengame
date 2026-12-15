# Game locale and community data delivery

The npm and hosted builds write a separate `packages/game/locale-assets/manifest.json`.
Each entry in `assets` gives the file name relative to the manifest, its public URL,
SHA-256 and byte count. The `versions` table maps each non-English locale to its
core JSON digest. Core JSON lists the feature digests and the hashed message keys
that select them. The [compiler](src/locales/plugin.ts) applies the Studio manifest
in declaration order. Translation and interpolation use full keys.

For an authorized release, upload only the files listed in the manifest to their
listed URLs before promoting the product. Serve JSON over HTTPS with anonymous
CORS reads, immutable caching and no redirects. Keep previous digests available
while earlier product versions can be mounted or rolled back. The Game dev server
serves the same generated data locally at `/game-locales/`. The product verifies
each digest before applying it. Offline, entry labels remain localized and other
messages use the source text. Reconnection retries the active locale.

The mounted community tab reads `GET /api/game/games/community-feed` through
the Game client. Forward `locale`, `limit` (1–30), `offset` and repeated `id`
parameters. The first page includes the ordered filter index, both leaderboard
windows, recorded counts and the viewer's marks. The renderer requests missing
IDs in batches of ten as readers scroll, filter or open a post. Only requested
posts and board leads include translations. English and Simplified Chinese live
on each post. Reads use the existing optional session and private no-store
response policy. Writes still require sign-in. Unpaged requests retain the
standalone Studio contract.

A failed first read keeps three offline posts or the previous public snapshot.
Retry reloads the snapshot. External game remix briefs are a separate packaged
JSON asset read at send time. If unavailable, the prompt uses the credited card
and the next send retries.
