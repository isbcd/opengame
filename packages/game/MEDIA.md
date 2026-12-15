# Mounted Game media

The npm and hosted builds use content-addressed WebP and SVG URLs under
`https://releases.open-design.ai/open-game/media/sha256/`. The development
shell uses the original files. The [media lock](media.lock.json) records each
source path, content hash, size, type, dimensions, rights reference and URL.
Both releases retain the lock and the design-system notices under `notices/`.

To change assets, update the original files and provenance first. From the
repository root, run `node packages/game/build/prepare-media.mjs`, review
the lock diff and run `npm run test:game`. The test stages the objects and
intercepts requests locally. Retired community covers have no card
in the catalog. The generator excludes covers without a current credit.
Audio attachments use the waveform helpers without importing sample tracks.

For an approved release, run
`node packages/game/build/prepare-media.mjs "$TMPDIR/game-media"` with a
fresh directory. It checks the lock before writing the upload tree and
`manifest.json`. The URL pathname without the leading slash is the object
key relative to that directory. Identical objects can have multiple sources
with the same attribution.

Review rights before upload. A creator attribution or a brand reference
alone grants no redistribution rights. Serve each approved object with its
recorded Content-Type. Game uses the CDN for ordinary images and backgrounds.
CSS masks and the loading wordmark stay inline, including in the dynamic icon
lookup. This keeps the loading canvas readable for WebGL texture uploads.
No cross-origin read permission or specific Cache-Control header is required.
Allow the media origin in the shell's image policy. Verify object availability
before rolling out the matching product and keep old hashes for rollback.
