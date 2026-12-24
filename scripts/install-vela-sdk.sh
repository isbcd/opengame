#!/bin/sh
# Run only in the authenticated cloud image build. The integrity argument also
# invalidates BuildKit's cache when the mounted secret changes.
set -eu
archive=${1:-/run/secrets/vela_sdk}
integrity=${2:-}
if [ -z "$integrity" ] && [ ! -f "$archive" ]; then exit 0; fi
node - "$archive" "$integrity" <<'JS'
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const [file, expected] = process.argv.slice(2);
const actual = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
if (actual !== expected) throw new Error('Vela SDK archive integrity mismatch');
JS
# Only an approved, digest-pinned, self-contained npm pack may be used.
destination=node_modules/@powerformer/vela-sdk
mkdir -p node_modules/@powerformer
mkdir "$destination"
tar -xzf "$archive" --strip-components=1 -C "$destination" package/package.json package/dist
node - <<'JS'
const pkg = require('./node_modules/@powerformer/vela-sdk/package.json');
if (pkg.name !== '@powerformer/vela-sdk' || Object.keys(pkg.dependencies || {}).length) {
  throw new Error('Expected a self-contained Vela SDK');
}
const { createMediaClient } = require('@powerformer/vela-sdk');
const probe = createMediaClient({auth: 'build-check', baseUrl: 'https://example.invalid'});
if (typeof probe.prepare !== 'function' || typeof probe.submitPrepared !== 'function') {
  throw new Error('Vela SDK does not support prepared submissions');
}
JS
