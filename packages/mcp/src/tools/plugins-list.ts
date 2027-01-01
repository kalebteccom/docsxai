// plugins_list: report the workspace's configured plugins and each one's status. Over stdio it
// resolves and loads plugins; over HTTP (ctx.workspaceRoot set) it stops after the engine's
// planning half, which reads manifests and never imports plugin code.

import {
  planPlugins,
  readPluginsLock,
  readWorkspacePluginsConfig,
  resolvePlugins,
  resolveWorkspacePathReal,
  WorkspacePathEscapeError,
  type PluginRecord,
  type PluginSourceSpec,
  type PluginStatus,
  type ResolvePluginsOptions,
} from "@docsxai/engine";
import { defineTool, ok, requireWorkspace, WORKSPACE_ARG } from "../shared.js";

/** An npm package name, with or without a scope: never a path. */
const PACKAGE_NAME = /^(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*$/i;

type ListedPlugin = Pick<
  PluginRecord,
  "name" | "version" | "namespace" | "source" | "trust" | "statusReason" | "artifacts"
> & { status: PluginStatus | "not-loaded" };

/** The fields a caller sees; the record's manifest and register path stay out. */
function listed(
  r: Omit<PluginRecord, "status" | "manifest" | "registerPath">,
  status: ListedPlugin["status"],
  statusReason = r.statusReason,
): ListedPlugin {
  return {
    name: r.name,
    version: r.version,
    namespace: r.namespace,
    source: r.source,
    trust: r.trust,
    status,
    ...(statusReason ? { statusReason } : {}),
    artifacts: r.artifacts,
  };
}

/** Status of each configured plugin without running any: `not-loaded` is the best a plugin gets. */
async function listPluginsStatic(opts: ResolvePluginsOptions): Promise<ListedPlugin[]> {
  const out: ListedPlugin[] = [];
  const sources: PluginSourceSpec[] = [];
  const refuse = (name: string, source: string, statusReason: string) =>
    out.push({
      name,
      version: "0.0.0",
      namespace: "",
      source,
      trust: "local",
      status: "load-error",
      statusReason,
      artifacts: [],
    });
  for (const spec of opts.sources) {
    if ("package" in spec) {
      if (PACKAGE_NAME.test(spec.package)) sources.push(spec);
      else refuse(spec.package, `package:${spec.package}`, "not an npm package name");
      continue;
    }
    try {
      await resolveWorkspacePathReal(opts.workspaceDir, spec.path);
      sources.push(spec);
    } catch (e) {
      if (!(e instanceof WorkspacePathEscapeError)) throw e;
      refuse(spec.path, `path:${spec.path}`, "plugin path escapes the workspace root");
    }
  }

  const plan = await planPlugins({ ...opts, sources });
  for (const r of plan.disabled) out.push(listed(r, r.status));
  const enabled = new Set(opts.enabledCapabilities ?? []);
  for (const c of plan.live.values()) {
    const record = {
      ...c,
      namespace: c.manifest.namespace,
      trust: c.manifest.trust,
      artifacts: [],
    };
    const missing = c.manifest.capabilities.filter((cap) => !enabled.has(cap));
    out.push(
      missing.length > 0
        ? listed(
            record,
            "disabled-by-capability-mismatch",
            `requires unenabled capabilities: ${missing.join(", ")}`,
          )
        : listed(record, "not-loaded", "plugin code is not loaded over the HTTP transport"),
    );
  }
  return out.sort((a, b) => (a.namespace || a.name).localeCompare(b.namespace || b.name));
}

export const pluginsListTool = defineTool({
  name: "plugins_list",
  title: "List workspace plugins",
  description:
    "Show which plugins the workspace configures and whether each one loaded. Use it when a " +
    "publisher, renderer or lint rule you expect is missing. Reads .docsxai.json `plugins` and " +
    "`plugin_capabilities`, resolves them (without executing plugin code over HTTP) and returns " +
    "{ configured, loaded, plugins }: per plugin the name, version, source, trust, status (with " +
    "statusReason when it did not load) and the artifacts it registered. `configured` is 0 for " +
    "a workspace with no plugins.",
  inputSchema: {
    workspace: WORKSPACE_ARG,
  },
  async handler(args, ctx) {
    const ws = await requireWorkspace(args.workspace, ctx);
    const cfg = await readWorkspacePluginsConfig(ws);
    const lock = await readPluginsLock(ws);
    if (ctx.workspaceRoot) {
      const plugins = await listPluginsStatic({
        workspaceDir: ws,
        sources: cfg.sources,
        enabledCapabilities: cfg.capabilities,
        lock,
      });
      return ok({
        workspace: ws,
        configured: plugins.length,
        loaded: 0,
        plugins,
      });
    }
    const registry = await resolvePlugins({
      workspaceDir: ws,
      sources: cfg.sources,
      enabledCapabilities: cfg.capabilities,
      lock,
    });
    const records = registry.listPlugins();
    return ok({
      workspace: ws,
      configured: records.length,
      loaded: records.filter((r) => r.status === "loaded").length,
      plugins: records.map((r) => ({
        name: r.name,
        version: r.version,
        namespace: r.namespace,
        source: r.source,
        trust: r.trust,
        status: r.status,
        ...(r.statusReason ? { statusReason: r.statusReason } : {}),
        artifacts: r.artifacts,
      })),
    });
  },
});
