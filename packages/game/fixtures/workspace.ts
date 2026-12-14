// Probe the actual lazy entry without exposing the workspace from App.
export async function loadWorkspace() {
  const { SuperAgentWorkspace } = await import("../../../studio/src/super-agent/SuperAgentWorkspace");
  return SuperAgentWorkspace;
}
