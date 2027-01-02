// run_flows with stopAfter or startFrom keeps the annotations of the steps outside the range. The
// browser session and the flow runtime are stubbed, so no browser starts.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const record = (step: string, copy: string) => ({ step, selector: `#${step}`, copy });

vi.mock("@docsxai/engine", async (orig) => ({
  ...(await orig<typeof import("@docsxai/engine")>()),
  launchPlaywrightSession: () => Promise.resolve({ driver: {}, close: () => Promise.resolve() }),
  runFlow: () =>
    Promise.resolve({
      flow: "f",
      steps: [{ id: "b", action: "hover" }],
      annotations: {
        schema: "docsxai/annotations@1",
        flow: "f",
        annotations: [{ step: "b", selector: "#b", copy: "new b" }],
      },
    }),
}));
const { TOOL_DEFINITIONS } = await import("../src/index.js");

let ws = "";
beforeEach(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-mcp-partial-"));
  await fs.mkdir(path.join(ws, "flows"));
  await fs.mkdir(path.join(ws, "docs", "f"), { recursive: true });
  await fs.writeFile(path.join(ws, ".docsxai.json"), '{"schema":"docsxai/workspace@1"}');
  const steps = ["a", "b", "c"].map((id) => `  - { id: ${id}, action: hover, target: "#${id}" }\n`);
  await fs.writeFile(path.join(ws, "flows", "f.flow.yaml"), `name: f\nsteps:\n${steps.join("")}`);
});
afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true });
});

const annotationsFile = () => path.join(ws, "docs", "f", "annotations.json");
async function runFlows(args: Record<string, unknown>) {
  const def = TOOL_DEFINITIONS.find((d) => d.name === "run_flows")!;
  const result = (await def.handler({ workspace: ws, flow: "f", ...args }, {})) as unknown as {
    flows: Array<Record<string, unknown>>;
  };
  return result.flows[0]!;
}

describe("run_flows over part of a flow", () => {
  it.each([
    [{ stopAfter: "b" }, ["new b", "old c"]],
    [{ startFrom: "b" }, ["old a", "new b"]],
    [{ startFrom: "b", stopAfter: "b" }, ["old a", "new b", "old c"]],
  ])("keeps the records outside %j, in flow order", async (range, want) => {
    const annotations = ["a", "b", "c"].map((s) => record(s, `old ${s}`));
    await fs.writeFile(
      annotationsFile(),
      JSON.stringify({ schema: "docsxai/annotations@1", flow: "f", annotations }),
    );
    const flow = await runFlows(range);
    expect(flow).toMatchObject({ ok: true, annotationCount: want.length });
    expect(flow).not.toHaveProperty("warnings");
    const written = JSON.parse(await fs.readFile(annotationsFile(), "utf8")) as {
      annotations: Array<{ copy: string }>;
    };
    expect(written.annotations.map((a) => a.copy)).toEqual(want);
  });

  it("says why the other steps are gone when the file on disk is unusable", async () => {
    await fs.writeFile(annotationsFile(), "{ not json");
    const flow = await runFlows({ stopAfter: "b" });
    expect(flow).toMatchObject({ ok: true, annotationCount: 1 });
    expect(String(flow.warnings)).toContain("the other steps are dropped");
  });
});
