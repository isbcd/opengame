/**
 * `@opendesignai/media-sdk/browser` — Framework-agnostic frontend SDK paired with
 * `@opendesignai/media-sdk/server`.
 *
 * Works in React, Vue, Svelte, Solid, Vanilla JS, and Electron Renderer with ZERO `node:*`
 * imports and ZERO React dependency.
 */

export * from '../protocol/index.ts';
export {
  createMediaFrontendClient,
  isMediaFrontendClientError,
  MediaFrontendClientError,
  type MediaFrontendClient,
  type MediaFrontendClientOptions,
} from './client.ts';
export {
  createMediaFormController,
  type MediaFormAutoAdjustment,
  type MediaFormController,
  type MediaFormControllerOptions,
  type MediaFormReference,
  type MediaFormReferenceConstraints,
  type MediaFormState,
} from './form-controller.ts';
export {
  createMediaTaskController,
  type MediaTaskCancelOptions,
  type MediaTaskController,
  type MediaTaskControllerOptions,
  type MediaTaskEntry,
  type MediaTaskPhase,
  type MediaTaskState,
  type MediaTaskStorage,
  type MediaTaskSubmitInput,
  type MediaTaskUploadProgress,
  type PersistedMediaTask,
} from './task-controller.ts';
