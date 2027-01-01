import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { spawnCapture, type SpawnLike } from "../src/strategy.js";

/** A spawn stand-in that emits `chunks` on stdout, then closes with `code`. */
function fakeSpawn(chunks: string[], code = 0): SpawnLike {
  return () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    setImmediate(() => {
      for (const c of chunks) child.stdout.emit("data", Buffer.from(c));
      child.emit("close", code);
    });
    return child as unknown as ReturnType<SpawnLike>;
  };
}

describe("spawnCapture", () => {
  it("returns the exit code and the output of a short run", async () => {
    const r = await spawnCapture(fakeSpawn(["a\n", "b\n"], 3), "engine", []);
    expect(r).toEqual({ code: 3, output: "a\nb\n" });
  });

  it("keeps the end of the output when it exceeds the cap, so the last line survives", async () => {
    const noisy = "x".repeat(70 * 1024) + "\n";
    const r = await spawnCapture(fakeSpawn([noisy, "documented 3 flows\n"]), "engine", []);
    expect(r.output.trim().split("\n").pop()).toBe("documented 3 flows");
    expect(r.output.length).toBeLessThanOrEqual(64 * 1024);
  });

  it("decodes multi-byte UTF-8 characters split across stdout and stderr chunks", async () => {
    const full = Buffer.from("ok \u{1f680} done\n", "utf8");
    const split = full.indexOf(0x9f); // inside the 4-byte emoji
    const spawnImpl: SpawnLike = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      setImmediate(() => {
        child.stdout.emit("data", full.subarray(0, split));
        child.stderr.emit("data", Buffer.from([0xc3]));
        child.stdout.emit("data", full.subarray(split));
        child.stderr.emit("data", Buffer.from([0xa9]));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<SpawnLike>;
    };
    const r = await spawnCapture(spawnImpl, "engine", []);
    expect(r.output).toContain("ok \u{1f680} done\n");
    expect(r.output).toContain("\u00e9");
    expect(r.output).not.toContain("\ufffd");
  });

  it("sends SIGTERM on timeout and rejects when the child exits", async () => {
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const spawnImpl: SpawnLike = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: (sig?: NodeJS.Signals | number) => {
          signals.push(sig);
          if (sig === "SIGTERM") setImmediate(() => child.emit("close", null));
          return true;
        },
      });
      return child as unknown as ReturnType<SpawnLike>;
    };
    await expect(
      spawnCapture(spawnImpl, "slow-engine", [], { timeoutMs: 25, killGraceMs: 200 }),
    ).rejects.toThrow(/timed out after 25ms/);
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("escalates from SIGTERM to SIGKILL after the grace period", async () => {
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const spawnImpl: SpawnLike = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: (sig?: NodeJS.Signals | number) => {
          signals.push(sig);
          if (sig === "SIGKILL") setImmediate(() => child.emit("close", null));
          return true;
        },
      });
      return child as unknown as ReturnType<SpawnLike>;
    };
    await expect(
      spawnCapture(spawnImpl, "stuck-engine", [], { timeoutMs: 20, killGraceMs: 25 }),
    ).rejects.toThrow(/timed out after 20ms/);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("keeps the command out of the message when the process cannot start", async () => {
    const spawnImpl: SpawnLike = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      setImmediate(() =>
        child.emit(
          "error",
          Object.assign(new Error("spawn /opt/app/engine ENOENT"), { code: "ENOENT" }),
        ),
      );
      return child as unknown as ReturnType<SpawnLike>;
    };
    await expect(spawnCapture(spawnImpl, "/opt/app/engine", [])).rejects.toThrow(
      /^could not start \(ENOENT\)$/,
    );
  });
});
