import type { AgentPreviewModel } from '../../../shared/agent-runtimes.ts';

/**
 * Server-owned promotions for the chat picker. Manually verify text-only
 * output and the minimum plan before listing a model. Pilot reports input
 * capabilities (including image and file reading), not guaranteed output
 * modalities. Output hints can veto a listing but cannot qualify a model.
 * Example: { provider: 'example', id: 'chat', minPlan: 'plus' }
 */
export const pilotPreviewModels: Omit<AgentPreviewModel, 'label'>[] = [
  { provider: 'deepseek', id: 'deepseek-v4-flash', minPlan: 'go' },
  { provider: 'deepseek', id: 'deepseek-v4-pro', minPlan: 'go' },
  { provider: 'openai', id: 'hy4-preview', minPlan: 'go' },
];
