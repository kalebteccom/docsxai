// Backend / sync commands, everything that talks to `@docsxai/backend` over HTTP, plus the plugins
// subcommand delegation:
//   login: validate a bearer token (or run the OAuth 2.1 + PKCE flow with --oauth)
//   push: serialise the doc pack and POST it as a new revision (binds the workspace on first push)
//   pull: fetch a revision's artifacts back into the workspace files
//   plugins: forwards to plugins-cli (list | info | sync over the plugin runtime; no plugin code runs)

import * as path from "node:path";
import {
  BackendClient,
  createBackendClient,
  oauthLogin,
  saveBackendTokenFile,
} from "./backend-client.js";
import {
  type DocPackPayloads,
  readDocPack,
  UnsafePackNameError,
  uploadScreenshotBlobs,
  writeDocPack,
} from "./doc-pack-io.js";
import { ensureBackendBinding } from "./backend-binding.js";
import {
  downloadRevision,
  flowsNotInPack,
  RevisionNotFinalizedError,
} from "./revision-download.js";
import { pluginsCli } from "./plugins-cli.js";
import { loadWorkspaceConfig } from "./workspace.js";
import { bareValueFlagExit, isHttpUrl, workspaceDirProblem } from "./cli-shared.js";
import { parseCommandFlags } from "./cli-flags.js";
import { configProblem, explainBackendFailure } from "./cli-backend-errors.js";
import {
  describeFsError,
  redactUrl,
  sanitizeForTerminal,
  shellQuote,
  usageError,
  withNext,
} from "./cli-messages.js";

export async function cmdLogin(args: string[]): Promise<number> {
  const parsed = parseCommandFlags("login", args);
  if (typeof parsed === "number") return parsed;
  const { positionals, flags } = parsed;
  const backendUrl =
    typeof flags.get("backend-url") === "string" ? (flags.get("backend-url") as string) : undefined;
  if (!backendUrl) {
    return usageError("login", "--backend-url <url> required");
  }
  if (!isHttpUrl(backendUrl)) {
    return usageError("login", "--backend-url must be an http:// or https:// URL");
  }
  const oauthFlag = flags.get("oauth");
  if (oauthFlag !== undefined) {
    // OAuth 2.1 authorization-code + PKCE against the backend's authorization server. Tokens land
    // at <workspace>/.auth/backend-token.json (mode 0600); push/pull/run pick them up from there.
    // The flag parser hands `--oauth <dir>` the dir as the flag value; bare `--oauth` reads it
    // from the positional.
    const workspaceDir = typeof oauthFlag === "string" ? oauthFlag : positionals[0];
    if (!workspaceDir) {
      return usageError(
        "login",
        "--oauth requires a <workspace-dir> (tokens are stored at <workspace>/.auth/backend-token.json)",
      );
    }
    try {
      const tokens = await oauthLogin({
        backendUrl,
        onAuthorizeUrl: (u) => {
          process.stdout.write(`login: open this URL in your browser to authorize:\n  ${u}\n`);
        },
      });
      const storedAt = await saveBackendTokenFile(workspaceDir, tokens);
      process.stdout.write(
        `login: ok. tokens stored at ${storedAt} (access token expires ${new Date(tokens.expires_at).toISOString()})\n`,
      );
      return 0;
    } catch (e) {
      const text =
        explainBackendFailure(e, backendUrl) ?? sanitizeForTerminal((e as Error).message);
      process.stderr.write(`login: ${text}\n`);
      return 1;
    }
  }
  if (!process.env.DOCSX_TOKEN) {
    const next = `DOCSX_TOKEN=<token> docsxai login --backend-url ${shellQuote(redactUrl(backendUrl))}  (or add --oauth <workspace-dir> to sign in as a person)`;
    process.stderr.write(`login: ${withNext("DOCSX_TOKEN env var not set", next)}\n`);
    return 2;
  }
  let client: BackendClient;
  try {
    client = new BackendClient({ baseUrl: backendUrl });
  } catch (e) {
    process.stderr.write(`login: ${sanitizeForTerminal((e as Error).message)}\n`);
    return 1;
  }
  try {
    const h = await client.health();
    if (!h.ok) {
      const note = withNext(
        `backend health-check at ${redactUrl(backendUrl)} returned ok=false`,
        "try again, then contact whoever runs the backend",
      );
      process.stderr.write(`login: ${note}\n`);
      return 1;
    }
    const wss = await client.listWorkspaces();
    process.stdout.write(
      `login: ok. ${wss.length} workspace${wss.length !== 1 ? "s" : ""} visible at ${redactUrl(backendUrl)}\n`,
    );
    return 0;
  } catch (e) {
    const text = explainBackendFailure(e, backendUrl);
    if (text === undefined) throw e;
    process.stderr.write(`login: ${text}\n`);
    return 1;
  }
}

export async function cmdPush(args: string[]): Promise<number> {
  const parsed = parseCommandFlags("push", args);
  if (typeof parsed === "number") return parsed;
  const { positionals, flags } = parsed;
  if (!positionals[0]) return usageError("push", "missing <workspace-dir>");
  const projectDir = positionals[0];
  const barePush = bareValueFlagExit("push", flags, ["kind", "author"]);
  if (barePush !== undefined) return barePush;
  const problem = await workspaceDirProblem(projectDir);
  if (problem) {
    process.stderr.write(`push: ${problem}\n`);
    return 1;
  }
  const wsCfg = await loadWorkspaceConfig(projectDir);
  if (!wsCfg?.backend_url) {
    const file = path.join(projectDir, ".docsxai.json");
    const why = wsCfg ? "" : ` (${await configProblem(projectDir)})`;
    const next = 'add "backend_url": "<url>" to it, then docsxai login --backend-url <url>';
    process.stderr.write(`push: ${withNext(`no backend_url in ${file}${why}`, next)}\n`);
    return 2;
  }
  const kindArg =
    typeof flags.get("kind") === "string" ? (flags.get("kind") as string) : "calibrate";
  if (kindArg !== "calibrate" && kindArg !== "run" && kindArg !== "edit") {
    return usageError("push", `--kind must be calibrate | run | edit (got "${kindArg}")`);
  }
  const author =
    (typeof flags.get("author") === "string" ? (flags.get("author") as string) : null) ??
    process.env.USER ??
    "unknown";

  let client: BackendClient;
  try {
    client = await createBackendClient({ baseUrl: wsCfg.backend_url, workspaceDir: projectDir });
  } catch (e) {
    const text =
      explainBackendFailure(e, wsCfg.backend_url, projectDir) ??
      sanitizeForTerminal((e as Error).message);
    process.stderr.write(`push: ${text}\n`);
    return 1;
  }

  // Read the pack first: a file that cannot be read stops the push before the backend gets a
  // workspace, a project or an unfinalized revision.
  let payloads: DocPackPayloads;
  try {
    payloads = await readDocPack(projectDir);
  } catch (e) {
    const next = `fix the file, then docsxai push ${shellQuote(projectDir)}`;
    process.stderr.write(
      `push: ${describeFsError(e) ?? withNext(sanitizeForTerminal((e as Error).message), next)}\n`,
    );
    return 1;
  }

  try {
    const binding = await ensureBackendBinding(
      client,
      projectDir,
      wsCfg,
      path.basename(path.resolve(projectDir)),
    );
    const rev = await client.createRevision(binding.wsId, binding.projectId, {
      kind: kindArg,
      author,
    });
    if (payloads.screenshots) {
      // Screenshot bytes go up as content-addressed blobs (HEAD-probed, so unchanged PNGs are
      // skipped); the artifact slot carries only the sha256 manifest.
      const { uploaded, skipped } = await uploadScreenshotBlobs(
        projectDir,
        payloads.screenshots,
        client,
      );
      process.stdout.write(
        `push: screenshots, ${uploaded} blob(s) uploaded, ${skipped} already on the backend\n`,
      );
    }
    let pushed = 0;
    for (const [key, p] of Object.entries(payloads) as Array<
      [keyof DocPackPayloads, DocPackPayloads[keyof DocPackPayloads]]
    >) {
      if (p === null) continue;
      await client.putArtifact(binding.wsId, binding.projectId, rev.id, key, p);
      pushed++;
    }
    await client.finalizeRevision(binding.wsId, binding.projectId, rev.id);
    process.stdout.write(
      `push: revision ${sanitizeForTerminal(rev.id)} (${kindArg}, ${sanitizeForTerminal(author)}) on ${redactUrl(wsCfg.backend_url)}, ${pushed} artifact slot${pushed !== 1 ? "s" : ""} uploaded, finalized\n`,
    );
    return 0;
  } catch (e) {
    const text = explainBackendFailure(e, wsCfg.backend_url, projectDir);
    if (text === undefined) throw e;
    process.stderr.write(`push: ${text}\n`);
    return 1;
  }
}

/** Flow names shown in a warning before the rest become a count. */
const MAX_NAMES_SHOWN = 10;

/** The warning for local flows that the pulled revision does not have, or `undefined` for none. */
function localOnlyWarning(names: string[]): string | undefined {
  if (names.length === 0) return undefined;
  const shown = names
    .slice(0, MAX_NAMES_SHOWN)
    .map((name) => sanitizeForTerminal(name))
    .join(", ");
  const more = names.length > MAX_NAMES_SHOWN ? `, and ${names.length - MAX_NAMES_SHOWN} more` : "";
  return withNext(
    `warning: ${names.length} local flow${names.length === 1 ? " is" : "s are"} not in this revision and stayed in flows/: ${shown}${more}`,
    "delete flows/<name>.flow.yaml for each one you don't want, the next push uploads the rest",
  );
}

/** What to do when there is no finalized revision to pull. */
function notFinalizedNext(e: RevisionNotFinalizedError, projectDir: string): string {
  const pull = `docsxai pull ${shellQuote(projectDir)}`;
  return e.requested === undefined
    ? `wait for the push to finish, then ${pull}, or push again from the workspace that has the files`
    : `${pull}  (takes the newest finalized revision)`;
}

export async function cmdPull(args: string[]): Promise<number> {
  const parsed = parseCommandFlags("pull", args);
  if (typeof parsed === "number") return parsed;
  const { positionals, flags } = parsed;
  if (!positionals[0]) return usageError("pull", "missing <workspace-dir>");
  const projectDir = positionals[0];
  const barePull = bareValueFlagExit("pull", flags, ["rev"]);
  if (barePull !== undefined) return barePull;
  const problem = await workspaceDirProblem(projectDir);
  if (problem) {
    process.stderr.write(`pull: ${problem}\n`);
    return 1;
  }
  const wsCfg = await loadWorkspaceConfig(projectDir);
  if (!wsCfg?.backend_url || !wsCfg.backend_workspace_id || !wsCfg.backend_project_id) {
    const gap = wsCfg
      ? "backend_url, backend_workspace_id and backend_project_id are all needed"
      : await configProblem(projectDir);
    const next = `docsxai push ${shellQuote(projectDir)}  (binds it on the first push), or set the three keys in .docsxai.json`;
    process.stderr.write(
      `pull: ${withNext(`workspace isn't bound to a backend yet (${gap})`, next)}\n`,
    );
    return 2;
  }
  const revArg = typeof flags.get("rev") === "string" ? (flags.get("rev") as string) : "head";

  let client: BackendClient;
  try {
    client = await createBackendClient({ baseUrl: wsCfg.backend_url, workspaceDir: projectDir });
  } catch (e) {
    const text =
      explainBackendFailure(e, wsCfg.backend_url, projectDir) ??
      sanitizeForTerminal((e as Error).message);
    process.stderr.write(`pull: ${text}\n`);
    return 1;
  }

  try {
    const pulled = await downloadRevision(
      client,
      wsCfg.backend_workspace_id,
      wsCfg.backend_project_id,
      revArg,
    );
    const { revision: rev, payloads, screenshotBytes } = pulled;
    for (const artifact of pulled.skippedArtifacts) {
      process.stderr.write(
        `pull: warning: revision lists the artifact ${JSON.stringify(sanitizeForTerminal(artifact))}, which this docsxai does not know; skipped\n`,
      );
    }
    if (pulled.skippedHead !== undefined) {
      process.stderr.write(
        `pull: the head revision ${sanitizeForTerminal(pulled.skippedHead)} is not finalized yet, using ${sanitizeForTerminal(rev.id)}, the newest finalized one\n`,
      );
    }
    const extra = localOnlyWarning(await flowsNotInPack(projectDir, payloads));
    const r = await writeDocPack(projectDir, payloads, screenshotBytes ? { screenshotBytes } : {});
    if (extra) process.stderr.write(`pull: ${extra}\n`);
    process.stdout.write(
      `pull: revision ${sanitizeForTerminal(rev.id)} (${sanitizeForTerminal(rev.kind)}, ${sanitizeForTerminal(rev.author)}), wrote ${r.filesWritten} file(s) to ${sanitizeForTerminal(projectDir)}\n`,
    );
    return 0;
  } catch (e) {
    const text =
      e instanceof UnsafePackNameError
        ? withNext(
            `${sanitizeForTerminal(e.message)}\n  why: the revision names a file a workspace would not produce; nothing was written`,
            `docsxai pull ${shellQuote(projectDir)} --rev <older-revision-id>`,
          )
        : e instanceof RevisionNotFinalizedError
          ? withNext(sanitizeForTerminal(e.message), notFinalizedNext(e, projectDir))
          : explainBackendFailure(e, wsCfg.backend_url, projectDir);
    if (text === undefined) throw e;
    process.stderr.write(`pull: ${text}\n`);
    return 1;
  }
}

/** `docsxai plugins …`: forwards to the plugin-runtime CLI verbatim. */
export async function cmdPlugins(args: string[]): Promise<number> {
  return pluginsCli(args);
}
