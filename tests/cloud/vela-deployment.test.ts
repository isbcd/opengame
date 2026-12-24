import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function manifest(name: string): string {
  return readFileSync(new URL(`../../deploy/${name}`, import.meta.url), 'utf8');
}

test('API preflight and media submission share the digest-pinned SDK layer', () => {
  const dockerfile = manifest('Dockerfile.services');
  const layer = dockerfile.split(/^FROM prod-base AS media-gateway$/m)[1]?.split(/^FROM /m)[0];
  assert.ok(layer);
  assert.match(layer, /--mount=type=secret,id=vela_sdk/);
  assert.match(layer, /sh \/install-vela-sdk\.sh \/run\/secrets\/vela_sdk "\$VELA_SDK_INTEGRITY"/);
  assert.match(layer, /^ARG OPENDESIGN_VELA_SDK_ENABLED=false$/m);
  assert.match(layer, /^ENV OPENDESIGN_VELA_SDK_ENABLED=\$\{OPENDESIGN_VELA_SDK_ENABLED\}$/m);
  assert.deepEqual([...dockerfile.matchAll(/^FROM media-gateway AS (\S+)$/gm)].map(m => m[1]).sort(), ['api', 'worker-media']);
  assert.match(dockerfile, /^FROM prod-base AS worker-render$/m);
  assert.match(dockerfile, /^FROM prod-base AS catalog-sync$/m);
});

test('Compose and Kubernetes keep API and media worker on the same opt-in flag', () => {
  const compose = manifest('docker-compose.services.yml');
  assert.match(manifest('services.env.example'), /^OPENDESIGN_VELA_SDK_ENABLED=false$/m);
  assert.match(manifest('k8s/configmap.yaml'), /^  OPENDESIGN_VELA_SDK_ENABLED: "false"$/m);
  for (const role of ['api', 'worker-media']) {
    const service = compose.split(`\n  ${role}:\n`)[1]?.split(/^  \S/m)[0];
    assert.ok(service);
    assert.ok(service.includes(`target: ${role}\n`));
    assert.match(service, /^      OPENDESIGN_VELA_SDK_ENABLED: \$\{OPENDESIGN_VELA_SDK_ENABLED:-false\}$/m);
    assert.match(manifest(`k8s/${role}-deployment.yaml`),
      /- name: OPENDESIGN_VELA_SDK_ENABLED\s+valueFrom:\s+configMapKeyRef:\s+name: openmotion-config\s+key: OPENDESIGN_VELA_SDK_ENABLED\b/);
  }
  assert.equal(compose.match(/^      OPENDESIGN_VELA_SDK_ENABLED:/gm)?.length, 2);
  assert.doesNotMatch(manifest('k8s/worker-render-deployment.yaml'), /OPENDESIGN_VELA_SDK_ENABLED/);
});
