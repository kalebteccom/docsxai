// The link between a workspace and its project on a backend: the ids in `.docsxai.json`. Shared by
// `docsxai push` and the MCP `push_pack` tool.

import { writeFileAtomic } from "./atomic-write.js";
import { type BackendClient } from "./backend-client.js";
import { resolveWorkspacePath, WORKSPACE_CONFIG_FILE } from "./workspace.js";

/**
 * Make sure the workspace has a backend workspace and project to push to, creating the missing
 * ones. Each id is written to `.docsxai.json` (the other keys of `config` kept) as soon as it
 * exists, so a run that stops between the two picks up the workspace already created.
 */
export async function ensureBackendBinding(
  client: Pick<BackendClient, "createWorkspace" | "createProject">,
  workspaceDir: string,
  config: { backend_workspace_id?: string; backend_project_id?: string },
  name: string,
): Promise<{ wsId: string; projectId: string; createdAny: boolean }> {
  let bound = { ...config };
  const save = async (ids: typeof config): Promise<void> => {
    bound = { ...bound, ...ids };
    const file = resolveWorkspacePath(workspaceDir, WORKSPACE_CONFIG_FILE);
    await writeFileAtomic(file, JSON.stringify(bound, null, 2) + "\n", "utf8");
  };
  let wsId = config.backend_workspace_id;
  let projectId = config.backend_project_id;
  const createdAny = !wsId || !projectId;
  if (!wsId) {
    wsId = (await client.createWorkspace(name)).id;
    await save({ backend_workspace_id: wsId });
  }
  if (!projectId) {
    projectId = (await client.createProject(wsId, name)).id;
    await save({ backend_project_id: projectId });
  }
  return { wsId, projectId, createdAny };
}
