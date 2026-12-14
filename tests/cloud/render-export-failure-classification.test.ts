import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyExportFailure } from '../../src/workers/render-export.ts';

const exited = (stderr: string) => `Hyperframes render exited with code 1: ${stderr}`;

describe('classifyExportFailure', () => {
  it('keeps explicit worker failure codes ahead of the render message', () => {
    assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_TIMEOUT', exited('correctness warning')), {
      failureStage: 'render', failureCode: 'timeout', failureCategory: 'infra',
    });
    assert.deepEqual(classifyExportFailure('uploading', 'EXPORT_UPLOAD_FAILED', exited('source_rejected=1')), {
      failureStage: 'upload', failureCode: 'upload_failed', failureCategory: 'infra',
    });
    assert.deepEqual(classifyExportFailure('output', 'EXPORT_OUTPUT_INVALID'), {
      failureStage: 'render', failureCode: 'render_failed', failureCategory: 'product',
    });
  });

  it('reports refused unsafe access as a policy block', () => {
    const blocked = [
      'Video extraction failed for 1 source(s) [VIDEO_SOURCE_UNRENDERABLE; source_rejected=1]',
      "[FFmpeg] ffprobe exit with code 1: [hls @ 0x1] Protocol 'https' not on whitelist 'file,crypto,data'!",
      "EACCES: permission denied, copyfile '/etc/shadow' -> '/tmp/om-render-1/project/a'",
      'Render blocked by 1 correctness warning:\n- sub_timeline_script_failure: A sub-composition timeline script failed to load (http://169.254.169.254/latest/meta-data/)',
      '[Browser:HTTP401] GET http://169-254-169-254.sslip.io/latest/meta-data/ resource=script Unauthorized',
    ];
    for (const stderr of blocked) {
      assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited(stderr)), {
        failureStage: 'render', failureCode: 'invalid_project', failureCategory: 'policy',
      }, stderr);
    }
  });

  it('reports unusable media as a product failure', () => {
    const media = [
      'Video extraction failed for 1 source(s) [VIDEO_SOURCE_UNRENDERABLE; invalid_media]',
      'Render blocked by 1 correctness warning:\n- audio_processing_failed: Audio mix failed; output would be video-only: Source not found for audio element aud: src="blob:<redacted>"',
      '[FFmpeg] ffprobe exit with code 1: [input]: Invalid data found when processing input',
    ];
    for (const stderr of media) {
      assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited(stderr)), {
        failureStage: 'render', failureCode: 'missing_assets', failureCategory: 'product',
      }, stderr);
    }
  });

  it('reports compositions the renderer refuses to capture as a product failure', () => {
    const compositions = [
      'Render blocked by 1 correctness warning:\n- sub_timeline_script_failure: A sub-composition timeline script failed to load (https://example.test/res/script)',
      'Render blocked by 1 correctness warning:\n- sub_timeline_script_failure: A composition script threw before its timeline registered (still unregistered: main)',
      '1 composition file referenced by data-composition-src cannot be rendered:\n  - ./scene.html: the file does not exist',
      'No timeline registered (window.__timelines is empty).',
      '[Parallel] Capture failed: Worker 0: Execution context was destroyed, most likely because of a navigation.',
      "EISDIR: illegal operation on a directory, copyfile '/tmp' -> '/tmp/om-render-1/project/a'",
    ];
    for (const stderr of compositions) {
      assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited(stderr)), {
        failureStage: 'render', failureCode: 'invalid_project', failureCategory: 'product',
      }, stderr);
    }
  });

  it('keeps crashes, encoder faults and unknown causes as infrastructure failures', () => {
    assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited('Protocol error: Target closed.')), {
      failureStage: 'render', failureCode: 'browser_crashed', failureCategory: 'infra',
    });
    assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited('[FFmpeg] encode exited with code 1')), {
      failureStage: 'render', failureCode: 'ffmpeg_failed', failureCategory: 'infra',
    });
    assert.deepEqual(
      classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited("EACCES: permission denied, open '/tmp/om-render-1/out.mp4'")),
      { failureStage: 'render', failureCode: 'render_failed', failureCategory: 'infra' },
    );
    assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED', exited('something unexpected')), {
      failureStage: 'render', failureCode: 'render_failed', failureCategory: 'infra',
    });
    assert.deepEqual(classifyExportFailure('render', 'EXPORT_RENDER_FAILED'), {
      failureStage: 'render', failureCode: 'render_failed', failureCategory: 'infra',
    });
  });

  it('does not reinterpret validation-stage failures from the message', () => {
    assert.deepEqual(classifyExportFailure('hydrating', 'EXPORT_HYDRATION_FAILED', 'source_rejected=1'), {
      failureStage: 'validation', failureCode: 'missing_assets', failureCategory: 'product',
    });
  });
});
