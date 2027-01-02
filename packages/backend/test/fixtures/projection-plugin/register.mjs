// Publisher plugin fixture that checks its projection the way the bundled publishers do and reports
// one page per document. `config.outcome` picks a result: "refused" returns ok: false with warnings,
// "stopped" throws after writing the pages (`partial.pages` on the error, as confluence:push does).
import * as fs from "node:fs";
import * as path from "node:path";

const isProjection = (value) =>
  value !== null &&
  typeof value === "object" &&
  Array.isArray(value.documents) &&
  typeof value.mode === "string";

export function register(api) {
  api.registerPublisher("push", {
    async publish(ctx) {
      if (!isProjection(ctx.projection)) throw new Error("projection: not an ADF projection");
      fs.writeFileSync(path.join(ctx.workspaceDir, "published"), ctx.projection.mode);
      const pages = ctx.projection.documents.map((d, i) => ({
        id: String(1000 + i),
        action: "created",
        section: d.section,
      }));
      if (ctx.config.outcome === "stopped") {
        throw Object.assign(new Error("upload failed\nwith status 500"), { partial: { pages } });
      }
      const refused = ctx.config.outcome === "refused";
      const warnings = refused
        ? ["first warning", `conflict in\n${ctx.workspaceDir}/docs ${"x".repeat(5000)}`]
        : [];
      return { ok: !refused, target: "projection-wiki", pages, warnings };
    },
  });
}
