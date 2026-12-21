import type { AgentPreviewModel } from '../../../shared/agent-runtimes.ts';

/**
 * Server-owned promotions for the chat picker. Verify text-only input and
 * output before adding a row. Pilot hints can veto but cannot qualify a model.
 * Example: { provider: 'example', id: 'chat', minPlan: 'plus' }
 */
export const pilotPreviewModels: Omit<AgentPreviewModel, 'label'>[] = [
  { provider: 'deepseek', id: 'deepseek-v4-flash', minPlan: 'go' },
  { provider: 'deepseek', id: 'deepseek-v4-pro', minPlan: 'go' },
  { provider: 'openai', id: 'hy4-preview', minPlan: 'go' },
];
