import { expect, test } from "bun:test";
import { queryCcInstances } from "../src/cc-rpc.ts";
import { inheritedPermissionMode, openedProvider } from "../src/control.ts";
import type { CommandRunner } from "../src/types.ts";
import { agent } from "./fixtures.ts";

test("cc inventory keeps gemini snapshots", async () => {
  const run: CommandRunner = async () => ({
    stdout: JSON.stringify([{ outputBufnr: 1, promptBufnr: 2, sessionId: null, name: null, provider: "gemini", model: "gemini-4-neon", cwd: "/x", pid: 3, state: "monitoring", turnElapsedMs: null }]),
    stderr: "", exitCode: 0, timedOut: false,
  });
  const result = await queryCcInstances("/socket", 100, run);
  expect(result.snapshots?.[0]?.provider).toBe("gemini");
});

test("openedProvider follows provider=, then the model name", () => {
  expect(openedProvider({ provider: "gemini" })).toBe("gemini");
  expect(openedProvider({ model: "gemini-4-neon" })).toBe("gemini");
  expect(openedProvider({ model: "gpt-6" })).toBe("codex");
  expect(openedProvider({ model: "opus" })).toBe("claude");
  expect(openedProvider({ provider: "claude", model: "gemini-4-neon" })).toBe("gemini");
  expect(openedProvider({})).toBe("claude");
});

test("a gemini child never inherits its Claude parent's mode", () => {
  const parent = agent({ provider: "claude", permissionMode: "bypassPermissions" });
  expect(inheritedPermissionMode({ provider: "gemini" }, parent)).toEqual({});
  expect(inheritedPermissionMode({ model: "gemini-4-neon" }, parent)).toEqual({});
  expect(inheritedPermissionMode({}, parent)).toEqual({ mode: "bypassPermissions" });
});
