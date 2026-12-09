import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createMediaRegistry,
  DEFAULT_AMR_REGISTRY_DATA,
  defaultAmrRegistry,
  loadRemoteMediaRegistry,
  parseMediaRegistryPatch,
} from '../src/registry/index.ts';
import {
  AMR_SPATIAL_FALLBACKS,
  AMR_VERIFIED_SPEECH_VOICES,
  getAmrImageReferenceCap,
  getAmrVideoAudioFallback,
  isAmrFirstFrameRatioModel,
} from '../../../shared/amr-media-contract.ts';

test('default AMR registry is deeply frozen and stays 1:1 aligned with OpenGame amr-media-contract', () => {
  assert.equal(Object.isFrozen(DEFAULT_AMR_REGISTRY_DATA), true);
  assert.equal(Object.isFrozen(DEFAULT_AMR_REGISTRY_DATA.speechVoices), true);
  assert.equal(Object.isFrozen(DEFAULT_AMR_REGISTRY_DATA.speechVoices['byteplus-tts-2']), true);
  assert.equal(Object.isFrozen(DEFAULT_AMR_REGISTRY_DATA.spatialFallbacks['hy-3d-3.6'].operations), true);

  // Returned copies cannot mutate registry
  const voices = defaultAmrRegistry.getSpeechVoices('byteplus-tts-2')!;
  voices.push({ value: 'hack', label: 'Hack' });
  assert.equal(defaultAmrRegistry.getSpeechVoices('byteplus-tts-2')?.length, AMR_VERIFIED_SPEECH_VOICES['byteplus-tts-2'].length);
  assert.equal(defaultAmrRegistry.getSpeechVoices('elevenlabs-v3')?.length, AMR_VERIFIED_SPEECH_VOICES['elevenlabs-v3'].length);

  // Parity checks with OpenGame's shared/amr-media-contract.ts
  for (const modelId of ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'seedream-5.0-flash', 'seedream-5.5']) {
    assert.equal(defaultAmrRegistry.getImageReferenceCap(modelId), getAmrImageReferenceCap(modelId));
  }
  for (const modelId of ['wan-2.7', 'magi-2', 'doubao-seedance-2-5-260628', 'doubao-seedance-2-5-flash-261115', 'happywan']) {
    assert.equal(defaultAmrRegistry.getVideoAudioFallback(modelId), getAmrVideoAudioFallback(modelId));
    assert.equal(defaultAmrRegistry.isFirstFrameRatioModel(modelId), isAmrFirstFrameRatioModel(modelId));
  }
  for (const modelId of ['tripo-3.0', 'hy-3d-3.6', 'worldlabs-atlas']) {
    assert.deepEqual(
      defaultAmrRegistry.getSpatialFallback(modelId)?.operations,
      [...AMR_SPATIAL_FALLBACKS[modelId].operations],
    );
  }
});

test('patchCatalogModel enforces strict server-wins semantics', () => {
  // Explicit empty server operations [] must NEVER be overwritten by fallback
  const emptyOps = defaultAmrRegistry.patchCatalogModel({
    model: 'hy-3d-3.6',
    kind: '3d_generations',
    operations: [],
    capabilities: {},
  });
  assert.deepEqual(emptyOps.operations, []);

  // Higher server max_prompt_length must NOT be downgraded to 1024
  const generous = defaultAmrRegistry.patchCatalogModel({
    model: 'hy-3d-3.6',
    kind: '3d_generations',
    display_name: 'Custom Server Name',
    limits: { max_prompt_length: 2048 },
    capabilities: {},
  });
  assert.equal(generous.display_name, 'Custom Server Name');
  assert.equal(generous.limits?.max_prompt_length, 2048);
  assert.equal(generous.limits?.motion_max_prompt_length, 128);
  assert.ok(generous.operations?.includes('retopology'));

  // Explicit server max_input_images=0 must NEVER be overridden by fallback cap
  const zeroCap = defaultAmrRegistry.patchCatalogModel({
    model: 'seedream-5.5',
    kind: 'image',
    capabilities: { edits: true, max_input_images: 0 },
  });
  assert.equal(zeroCap.capabilities.max_input_images, 0);
});

test('hot-patch overrides and loadRemoteMediaRegistry onboard new 3D models and voices without SDK upgrades', async t => {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        speechVoices: {
          'minimax-tts-2': [{ value: 'zh_hero', label: 'Hero Voice' }],
        },
        spatialFallbacks: {
          'meshy-5': {
            kind: '3d_generations',
            displayName: 'Meshy 5 Pro',
            operations: ['text_to_model', 'image_to_model', 'retopology'],
            limits: { max_prompt_length: 800 },
          },
          // Malformed entry should be safely ignored
          'broken-model': { kind: 'invalid_kind', displayName: 'Bad', operations: [] },
        },
      }),
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;

  const remoteRegistry = await loadRemoteMediaRegistry(`http://127.0.0.1:${port}/registry.json`);
  assert.equal(remoteRegistry.getSpeechVoices('minimax-tts-2')?.[0].value, 'zh_hero');
  assert.equal(remoteRegistry.getSpeechVoices('byteplus-tts-2')?.length, 10, 'preserves built-in defaults');
  assert.deepEqual(remoteRegistry.getSpatialFallback('meshy-5')?.operations, ['text_to_model', 'image_to_model', 'retopology']);
  assert.equal(remoteRegistry.getSpatialFallback('broken-model'), undefined);

  const patched = remoteRegistry.patchCatalogModel({
    model: 'meshy-5',
    kind: '3d_generations',
    capabilities: {},
  });
  assert.equal(patched.display_name, 'Meshy 5 Pro');
  assert.deepEqual(patched.operations, ['text_to_model', 'image_to_model', 'retopology']);
  assert.equal(patched.limits?.max_prompt_length, 800);

  // Sanity check invalid JSON patch rejection
  assert.throws(() => parseMediaRegistryPatch('not-an-object'), /must be a JSON object/);
  const localOverride = createMediaRegistry({ overrides: { imageReferenceCaps: { 'future-img': 8 } } });
  assert.equal(localOverride.getImageReferenceCap('future-img'), 8);
});
