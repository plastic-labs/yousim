/** The non-interactive commands as a script sees them: output and exit codes. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hermeticEnv, type Hermetic } from "../../../../scripts/hermetic";

const LAUNCHER = join(import.meta.dir, "..", "index.ts");

let h: Hermetic;
beforeEach(() => {
  h = hermeticEnv();
});
afterEach(() => h.cleanup());

function yousim(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawnSync([process.execPath, "--no-env-file", LAUNCHER, ...args], {
    cwd: h.home,
    env: { ...h.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000, // a prompt that never sees its input end would hang the run
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("`config` shows that keys are set, never what they are", () => {
  const yousimHome = h.env.YOUSIM_HOME!;
  mkdirSync(yousimHome, { recursive: true });
  writeFileSync(
    join(yousimHome, "credentials.json"),
    JSON.stringify({ openrouter: { key: "SECRET-stored", connected_at: "2026-01-01T00:00:00Z" } })
  );
  writeFileSync(join(yousimHome, ".env"), "GROQ_API_KEY=SECRET-file\n");
  const { code, out, err } = yousim(["config"], { OPENAI_API_KEY: "SECRET-env" });
  expect(code).toBe(0);
  expect(out).toContain("OPENAI_API_KEY=[set]");
  expect(out).toContain("GROQ_API_KEY=[set]");
  expect(out).toContain("openrouter  connected 2026-01-01 00:00");
  expect(out + err).not.toContain("SECRET");
});

test("a mistake exits non-zero and says so on stderr only", () => {
  for (const [args, code, message] of [
    [["--bogus"], 2, /Unknown option: --bogus/],
    [["resume", "nope"], 1, /No session matching "nope"/],
  ] as const) {
    const result = yousim([...args]);
    expect(result.err).toMatch(message);
    expect(result.code).toBe(code);
    expect(result.out).not.toMatch(message);
  }
});

test("a session that cannot start exits non-zero", () => {
  // A folder where the database should be: opening it fails.
  const { code, err } = yousim(["sessions"], { YOUSIM_DB: h.home });
  expect(err).toContain("Fatal error:");
  expect(code).toBe(1);
});

test("with nothing saved or connected, the commands still succeed", () => {
  expect(yousim(["sessions"])).toMatchObject({ code: 0, err: "" });
  expect(yousim(["disconnect"]).out).toContain("No OpenRouter key is connected.");
  expect(yousim(["--version"]).out.trim()).toMatch(/^\d+\.\d+\.\d+/);
});

test("input that ends early closes the prompt without a raw error", () => {
  const { code, out, err } = yousim([]);
  expect(out).toContain("Enter a name:");
  expect(err).not.toContain("readline was closed");
  expect(code).toBe(0);
});

test.skipIf(process.platform !== "darwin")("`disconnect` says so when the keychain keeps the key", () => {
  // Stored in the keychain, which YOUSIM_KEYCHAIN=0 keeps this from asking.
  const credentials = join(h.env.YOUSIM_HOME!, "credentials.json");
  mkdirSync(h.env.YOUSIM_HOME!, { recursive: true });
  writeFileSync(credentials, JSON.stringify({ openrouter: { key: "", connected_at: "" } }));
  const kept = yousim(["disconnect"]);
  expect(kept.err).toContain("Not disconnected");
  expect(kept.out).not.toContain("Disconnected");
  expect(kept.code).toBe(1);

  writeFileSync(credentials, JSON.stringify({ openrouter: { key: "k", connected_at: "" } }));
  const gone = yousim(["disconnect"]);
  expect(gone.out).toContain("Disconnected.");
  expect(gone.code).toBe(0);
});
