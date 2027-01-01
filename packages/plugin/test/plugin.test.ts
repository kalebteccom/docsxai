import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  listCommands,
  listSkills,
  pluginDir,
  readManifest,
  validateManifest,
  validatePluginBundle,
  type ValidationIssue,
} from "../src/index.js";

// Keep this list aligned with the engine's CLI dispatch (packages/engine/src/cli.ts).
// If the engine grows a new command, add the matching commands/<name>.md and update this list.
const KNOWN_CLI_COMMANDS = [
  "init",
  "add-flow",
  "inspect",
  "run",
  "render",
  "capture-auth",
  "lint",
  "flow-tree",
  "diagnose",
  "doctor",
  "style",
  "zip",
  "login",
  "push",
  "pull",
  "plugins",
  "export",
  "burn",
  "pack",
  "baseline",
  "diff",
];

describe("plugin scaffold, basics", () => {
  it("has a well-formed manifest", async () => {
    const m = await readManifest();
    expect(m.name).toBe("docsxai");
    expect(m.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(m.description.length).toBeGreaterThan(20);
  });

  it("manifest version matches package.json and registers no MCP server", async () => {
    const m = (await readManifest()) as unknown as Record<string, unknown>;
    const pkg = JSON.parse(await fs.readFile(path.join(pluginDir, "package.json"), "utf8")) as {
      version: string;
      description: string;
    };
    expect(m.version).toBe(pkg.version);
    expect(m).not.toHaveProperty("mcpServers");
    expect(pkg.description).not.toMatch(/mcp registration/i);
  });

  it("repo-root marketplace.json lists this plugin and its source exists", async () => {
    const repoRoot = path.resolve(pluginDir, "..", "..");
    const mkt = JSON.parse(
      await fs.readFile(path.join(repoRoot, ".claude-plugin", "marketplace.json"), "utf8"),
    ) as { name: string; owner: { name: string }; plugins: { name: string; source: string }[] };
    const m = await readManifest();
    expect(mkt.name).toBe("docsxai");
    expect(mkt.owner.name).toBeTruthy();
    const entry = mkt.plugins.find((p) => p.name === m.name);
    expect(entry).toBeDefined();
    expect(entry?.source.startsWith("./")).toBe(true);
    const sourceDir = path.resolve(repoRoot, entry?.source ?? "");
    expect(sourceDir).toBe(pluginDir);
    await expect(
      fs.access(path.join(sourceDir, ".claude-plugin", "plugin.json")),
    ).resolves.toBeUndefined();
  });

  it("lists the plugin tree in package.json `files`, so the npm tarball carries it", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(pluginDir, "package.json"), "utf8")) as {
      files: string[];
    };
    expect(pkg.files).toEqual(
      expect.arrayContaining(["dist", ".claude-plugin", "commands", "skills"]),
    );
  });

  it("ships the deterministic commands", async () => {
    const cmds = await listCommands();
    expect(cmds).toEqual(expect.arrayContaining(["login", "render", "run", "push", "pull"]));
  });

  it("ships the skills add-flow and diagnose, and calibrate as the old name of add-flow", async () => {
    expect(await listSkills()).toEqual(["add-flow", "calibrate", "diagnose"]);
  });

  it("keeps the calibrate skill as a short pointer to add-flow", async () => {
    const alias = await fs.readFile(
      path.join(pluginDir, "skills", "calibrate", "SKILL.md"),
      "utf8",
    );
    expect(alias).toMatch(/^---\nname: calibrate\ndescription: .*add-flow/);
    expect(alias).toContain("/docsxai:add-flow");
    expect(alias).toContain("skills/add-flow/SKILL.md");
    expect(alias.split("\n").length).toBeLessThan(15);
    const skill = await fs.readFile(path.join(pluginDir, "skills", "add-flow", "SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: add-flow\n/);
    expect(skill).toContain("formerly `/docsxai:calibrate`");
    expect(skill).not.toMatch(/docsxai calibrate /);
  });
});

describe("validateManifest", () => {
  it("returns no issues for a clean manifest", () => {
    expect(
      validateManifest({
        name: "docsxai",
        version: "0.1.0",
        description: "A reasonable description with enough characters.",
        homepage: "https://example.com",
      }),
    ).toEqual([]);
  });

  it("flags missing name as an error", () => {
    const issues = validateManifest({ version: "1.0.0", description: "ok ok ok ok ok ok ok ok" });
    expect(issues.find((i) => i.message.match(/name/))?.severity).toBe("error");
  });

  it("flags non-semver version as an error", () => {
    const issues = validateManifest({
      name: "x",
      version: "rc1",
      description: "ok ok ok ok ok ok ok ok",
    });
    expect(issues.find((i) => i.message.match(/version/))?.severity).toBe("error");
  });

  it("warns on non-URL homepage", () => {
    const issues = validateManifest({
      name: "x",
      version: "0.1.0",
      description: "ok ok ok ok ok ok ok ok ok ok",
      homepage: "not-a-url",
    });
    expect(issues.find((i) => i.message.match(/homepage/))?.severity).toBe("warning");
  });

  it("warns on credentialed homepage URL and ignores inherited prototype properties", () => {
    const credentialedHomepage = new URL("https://example.com");
    credentialedHomepage.username = "user";
    credentialedHomepage.password = "pass";
    const credIssues = validateManifest({
      name: "x",
      version: "0.1.0",
      description: "ok ok ok ok ok ok ok ok ok ok",
      homepage: credentialedHomepage.href.replace(/\/$/, ""),
    });
    expect(credIssues.find((i) => i.message.match(/homepage/))?.severity).toBe("warning");

    const inherited = Object.create({
      name: "inherited",
      version: "1.0.0",
      description: "ok ok ok ok ok ok ok ok ok ok",
    });
    const issues = validateManifest(inherited);
    expect(issues.some((i) => i.message.includes("`name`"))).toBe(true);
    expect(issues.some((i) => i.message.includes("`version`"))).toBe(true);
  });
});

describe("validatePluginBundle (static validation)", () => {
  it("the bundled plugin has no errors against the known CLI surface", async () => {
    const issues = await validatePluginBundle({ knownCliCommands: KNOWN_CLI_COMMANDS });
    const errors = issues.filter((i) => i.severity === "error");
    if (errors.length) {
      throw new Error(
        `validatePluginBundle errors:\n${errors.map((i: ValidationIssue) => `  [${i.where}] ${i.message}`).join("\n")}`,
      );
    }
  });

  it("every command body references its underlying `docsxai <name>` CLI command", async () => {
    const issues = await validatePluginBundle({ knownCliCommands: KNOWN_CLI_COMMANDS });
    const misalignedWrappers = issues.filter((i) => i.message.includes("doesn't appear to invoke"));
    expect(misalignedWrappers, misalignedWrappers.map((i) => i.where).join(", ")).toEqual([]);
  });

  it("every command is known to the engine CLI", async () => {
    const issues = await validatePluginBundle({ knownCliCommands: KNOWN_CLI_COMMANDS });
    const unknown = issues.filter((i) => i.message.includes("isn't in the engine CLI surface"));
    expect(unknown, unknown.map((i) => i.where).join(", ")).toEqual([]);
  });
});

describe("plugin scaffold, frontmatter shape", () => {
  it("every command .md has a `description:` frontmatter line", async () => {
    for (const cmd of await listCommands()) {
      const text = await fs.readFile(path.join(pluginDir, "commands", `${cmd}.md`), "utf8");
      expect(text, `${cmd}.md`).toMatch(/^---[\s\S]*?\ndescription:\s+\S/m);
    }
  });

  it("every SKILL.md has `name:` and `description:` frontmatter", async () => {
    for (const skill of await listSkills()) {
      const text = await fs.readFile(path.join(pluginDir, "skills", skill, "SKILL.md"), "utf8");
      expect(text, `${skill}/SKILL.md`).toMatch(/^---[\s\S]*?\nname:\s+\S/m);
      expect(text, `${skill}/SKILL.md`).toMatch(/^---[\s\S]*?\ndescription:\s+\S/m);
    }
  });
});
