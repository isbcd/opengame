import { cachedImport as cachedPageImport } from '../utils/cachedImport';

export { cachedPageImport };

export const loadExplorePage = cachedPageImport(() =>
  import('../motion/ExploreStudios').then(module => ({ default: module.ExploreStudios })),
);

export const loadSuperAgentPage = cachedPageImport(() =>
  import('../super-agent/SuperAgentWorkspace').then(module => ({ default: module.SuperAgentWorkspace })),
);
