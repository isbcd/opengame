import { warmModule } from '../utils/chunkLoadRecovery';
import { lazyWithChunkReload } from '../utils/chunkReload';

type Editor = typeof import('../App').StudioApp;
let loadedEditor: Editor | undefined;

const loadEditor = () => import('../App').then(({ StudioApp }) => {
  loadedEditor = StudioApp;
  return { default: StudioApp };
});
let preloaded: Promise<void> | undefined;

export function preloadMotionProjectEditor() {
  return preloaded ??= warmModule(loadEditor).then(() => {
    if (!loadedEditor) preloaded = undefined;
  });
}

const LazyEditor = lazyWithChunkReload(async () => {
  await preloaded;
  return loadedEditor ? { default: loadedEditor } : loadEditor();
});

// A finished preload can mount immediately, without a new Suspense fallback.
export const getMotionProjectEditor = () => loadedEditor ?? LazyEditor;
