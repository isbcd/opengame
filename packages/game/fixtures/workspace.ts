// Exercise the mounted workspace without fetching optional remix data.
export async function loadWorkspace() {
  const { SuperAgentWorkspace } = await import("../../../studio/src/super-agent/SuperAgentWorkspace");
  return SuperAgentWorkspace;
}
