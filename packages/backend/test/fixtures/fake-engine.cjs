#!/usr/bin/env node
// Fake `docsxai` engine bin for webhook tests. Supports the subcommands the webhook surface
// spawns (`run`, `render`, `export adf`); writes canned artifacts so tests can assert it really ran.
// FAKE_ENGINE_EXIT forces a non-zero exit to exercise failure paths; with FAKE_ENGINE_NEXT the last
// line then names the workspace, as the real engine's `next:` line does.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const cmd = process.argv[2];
// Like the real engine: the workspace is the first positional argument after the command, and
// `export` takes the format before it.
const workspace = cmd === "export" ? process.argv[4] : process.argv[3];
if (!workspace || workspace.startsWith("--")) {
  console.error(`fake engine: ${cmd}: missing <project-dir>`);
  process.exit(2);
}

if (process.env.FAKE_ENGINE_EXIT) {
  process.stdout.write(`fake engine forced exit ${process.env.FAKE_ENGINE_EXIT}` + "\n");
  if (process.env.FAKE_ENGINE_NEXT) {
    process.stdout.write(`  f: next: docsxai diagnose ${workspace} --flow f --step s` + "\n");
  }
  process.exit(Number(process.env.FAKE_ENGINE_EXIT));
}

if (cmd === "run") {
  fs.writeFileSync(
    path.join(workspace, "fake-run.json"),
    JSON.stringify({ ran: true, argv: process.argv.slice(2) }, null, 2),
  );
  process.stdout.write("documented 3 flows, 0 drifted" + "\n");
  process.exit(0);
}

if (cmd === "render") {
  // The real `render` writes to <workspace>/.viewer and takes no --out.
  const out = path.join(workspace, ".viewer");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), "<html>fake viewer</html>");
  process.stdout.write("viewer rendered" + "\n");
  process.exit(0);
}

if (cmd === "export" && process.argv[3] === "adf") {
  const mode = process.argv[5] === "--mode" ? process.argv[6] : "single";
  const sections = mode === "page-tree" ? ["project", "checkout"] : ["project"];
  const out = path.join(workspace, ".export", "adf");
  fs.mkdirSync(out, { recursive: true });
  const documents = sections.map((section) => ({
    section,
    title: section,
    adf: { version: 1, type: "doc", content: [] },
    attachments: [],
  }));
  fs.writeFileSync(
    path.join(out, "projection.json"),
    JSON.stringify({ schema: "docsxai/adf-projection@1", mode, documents, warnings: [] }),
  );
  fs.writeFileSync(
    path.join(workspace, "fake-export.json"),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      guard: process.env.DOCSX_EGRESS_GUARD,
    }),
  );
  process.stdout.write(`export adf: wrote ${path.join(out, "projection.json")}` + "\n");
  process.exit(0);
}

console.error(`fake engine: unknown command "${cmd}"`);
process.exit(2);
