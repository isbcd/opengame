import type { AgentPreviewModel } from '../../../shared/agent-runtimes';
import type { LocalAgent } from '../../../shared/local-agents';

/** Guests see the full public list. Only a signed-in directory establishes a grant. */
export function chatModelPreviews(agent: (LocalAgent & { previewModels?: AgentPreviewModel[] }) | undefined, guest: boolean) {
  const seen = new Set(guest ? [] : agent?.models.map(model => model.id));
  return (agent?.previewModels ?? []).flatMap(model => {
    const id = `${model.provider}/${model.id}`;
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ ...model, id }];
  });
}
