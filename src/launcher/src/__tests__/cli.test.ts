/** The non-interactive commands as a script sees them: output and exit codes. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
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

test("`web` opens the page, on another port when the usual one is taken", async () => {
  const h = hermeticEnv(); // its own, for the cleanup below
  // Fails harmlessly if something on this machine has 3000 already.
  let taken: ReturnType<typeof Bun.serve> | undefined;
  try {
    // Every address, not just loopback: macOS would let us bind over this one.
    taken = Bun.serve({ port: 3000, hostname: "0.0.0.0", fetch: () => new Response("someone else") });
  } catch {}
  // Stands in for the browser. Windows opens its real one, by full path.
  const opened = join(h.home, "opened");
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(h.home, name), `#!/bin/sh\necho "$1" > '${opened}'\n`, { mode: 0o755 });
  }
  const proc = Bun.spawn([process.execPath, "--no-env-file", LAUNCHER, "web"], {
    cwd: h.home,
    env: { ...h.env, PATH: `${h.home}${delimiter}${process.env.PATH}` },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    let out = "";
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      out += new TextDecoder().decode(chunk);
      if (/running at \S+\s/.test(out)) break;
    }
    const url = /running at (\S+)/.exec(out)![1]!;
    expect(new URL(url).port).not.toBe("3000");
    expect(await (await fetch(url)).text()).toContain('id="root"');
    if (process.platform !== "win32") {
      for (let i = 0; i < 100 && !existsSync(opened); i++) await Bun.sleep(50);
      expect((await Bun.file(opened).text()).trim()).toBe(url);
    }
  } finally {
    proc.kill();
    await proc.exited;
    taken?.stop(true);
    try {
      h.cleanup();
    } catch (error) {
      // The real browser Windows opened outlives this test, and keeps files here.
      if (process.platform !== "win32") throw error;
    }
  }
}, 30_000);
