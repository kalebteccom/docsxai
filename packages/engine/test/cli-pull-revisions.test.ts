// Which revision `pull` takes, what it says about local flows the revision lacks, and the ids `push`
// saves on a first push. Against a real backend stub.

import { createBackendStub } from "@docsxai/backend";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendClient, type Revision } from "../src/backend-client.js";
import { main } from "../src/cli.js";
import { MAX_REVISIONS_WALKED, resolvePullRevision } from "../src/revision-download.js";

const TOKEN = "pull-revisions-token";
let base = "";
let stub: ReturnType<typeof createBackendStub>;
let client: BackendClient;
let out = "";
let err = "";
let tmp = "";

beforeAll(async () => {
  stub = createBackendStub({ token: TOKEN });
  base = await stub.listen(0);
  process.env.DOCSX_TOKEN = TOKEN;
  client = new BackendClient({ baseUrl: base, token: TOKEN });
});
afterAll(async () => {
  await stub.close();
  delete process.env.DOCSX_TOKEN;
});
beforeEach(async () => {
  out = "";
  err = "";
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-pull-revisions-"));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

interface Binding {
  backend_workspace_id: string;
  backend_project_id: string;
}
const configOf = async (ws: string) =>
  JSON.parse(await fs.readFile(path.join(ws, ".docsxai.json"), "utf8")) as Partial<Binding>;

async function workspace(name: string, binding: Partial<Binding> = {}): Promise<string> {
  const ws = path.join(tmp, name);
  await fs.mkdir(path.join(ws, "flows"), { recursive: true });
  const config = { schema: "docsxai/workspace@1", backend_url: base, created_at: "now" };
  await fs.writeFile(path.join(ws, ".docsxai.json"), JSON.stringify({ ...config, ...binding }));
  return ws;
}
const addFlow = (ws: string, name: string) =>
  fs.writeFile(
    path.join(ws, "flows", `${name}.flow.yaml`),
    `name: ${name}\nsteps:\n  - id: s\n    action: wait\n`,
  );

async function newProject(): Promise<Binding> {
  const ws = await client.createWorkspace("w");
  const project = await client.createProject(ws.id, "p");
  return { backend_workspace_id: ws.id, backend_project_id: project.id };
}
const openRevision = (b: Binding) =>
  client.createRevision(b.backend_workspace_id, b.backend_project_id, {
    kind: "run",
    author: "a",
  });

describe("pull and revisions that are not finalized", () => {
  it("takes the newest finalized revision and names it", async () => {
    const src = await workspace("src");
    await addFlow(src, "f");
    expect(await main(["push", src])).toBe(0);
    const binding = (await configOf(src)) as Binding;
    const pushed = /push: revision (\S+)/.exec(out)![1]!;
    await openRevision(binding);
    const head = await openRevision(binding);

    const dst = await workspace("dst", binding);
    out = "";
    expect(await main(["pull", dst])).toBe(0);
    expect(err).toContain(`head revision ${head.id} is not finalized yet, using ${pushed}`);
    expect(out).toContain(`pull: revision ${pushed} `);
    await fs.access(path.join(dst, "flows", "f.flow.yaml"));
  });

  it("says nothing about the revision when head is finalized", async () => {
    const src = await workspace("src");
    await addFlow(src, "f");
    expect(await main(["push", src])).toBe(0);
    expect(await main(["pull", src])).toBe(0);
    expect(err).toBe("");
  });

  it("exits 1 and writes nothing when no revision is finalized", async () => {
    const binding = await newProject();
    await openRevision(binding);
    const dst = await workspace("dst", binding);
    expect(await main(["pull", dst])).toBe(1);
    expect(err).toContain("no finalized revision yet");
    expect(err).toContain("next: ");
    expect(await fs.readdir(path.join(dst, "flows"))).toEqual([]);
  });

  it("refuses a --rev that is not finalized", async () => {
    const binding = await newProject();
    const open = await openRevision(binding);
    const dst = await workspace("dst", binding);
    expect(await main(["pull", dst, "--rev", open.id])).toBe(1);
    expect(err).toContain(`revision ${open.id} is not finalized`);
    expect(err).toContain(`next: docsxai pull ${dst}`);
  });

  it("stops walking back after a fixed number of revisions", async () => {
    let calls = 0;
    const endless = {
      getRevision: (_ws: string, _project: string, rev: string) => {
        calls++;
        return Promise.resolve({
          id: rev,
          parent_revision_id: `${rev}x`,
          finalized: false,
        } as Revision);
      },
    };
    await expect(resolvePullRevision(endless, "w", "p")).rejects.toThrow(
      `none of the newest ${MAX_REVISIONS_WALKED} revisions is finalized`,
    );
    expect(calls).toBe(MAX_REVISIONS_WALKED);
  });
});

describe("pull and local flows the revision does not have", () => {
  it("lists them, keeps them, and cuts a long list", async () => {
    const src = await workspace("src");
    await addFlow(src, "shared");
    expect(await main(["push", src])).toBe(0);
    const names = Array.from({ length: 12 }, (_, i) => `local-${String(i).padStart(2, "0")}`);
    for (const name of names) await addFlow(src, name);

    expect(await main(["pull", src])).toBe(0);
    expect(err).toContain("12 local flows are not in this revision");
    expect(err).toContain("local-00, local-01");
    expect(err).toContain("local-09, and 2 more");
    expect(err).not.toContain("local-10");
    expect(err).not.toContain("shared");
    expect(await fs.readdir(path.join(src, "flows"))).toHaveLength(13);
  });
});

describe("first push and the ids in .docsxai.json", () => {
  it("keeps the workspace id when creating the project fails, and reuses it", async () => {
    const src = await workspace("src");
    await addFlow(src, "f");
    const create = vi.spyOn(BackendClient.prototype, "createWorkspace");
    vi.spyOn(BackendClient.prototype, "createProject").mockRejectedValueOnce(
      new TypeError("fetch failed"),
    );
    expect(await main(["push", src])).toBe(1);
    const first = await configOf(src);
    expect(first.backend_workspace_id).toBeTruthy();
    expect(first.backend_project_id).toBeUndefined();

    expect(await main(["push", src])).toBe(0);
    const second = await configOf(src);
    expect(second.backend_workspace_id).toBe(first.backend_workspace_id);
    expect(second.backend_project_id).toBeTruthy();
    expect(second).toMatchObject({ schema: "docsxai/workspace@1", backend_url: base });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
