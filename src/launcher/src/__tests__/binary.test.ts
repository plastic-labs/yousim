/** The standalone binary, away from this repo and in a folder that is out to get it. */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { REPO_ROOT, hermeticEnv, type Hermetic } from "../../../../scripts/hermetic";

let bin: string;
let dir: string;
let h: Hermetic;

beforeAll(() => {
  h = hermeticEnv({ PORT: "0" });
  dir = mkdtempSync(join(tmpdir(), "yousim-binary-"));
  // In its own process: Bun.build misreads files after a long run of tests.
  const build = Bun.spawnSync([process.execPath, "--no-env-file", join(REPO_ROOT, "scripts", "binary.ts")]);
  if (build.exitCode !== 0) throw new Error(`${build.stdout}${build.stderr}`);
  const built = build.stdout.toString().trim();
  bin = join(dir, basename(built)); // moved, so nothing can be found next to the build
  copyFileSync(built, bin);
  mkdirSync(join(dir, "cwd"));
  writeFileSync(join(dir, "cwd", ".env"), "HOST=0.0.0.0\nMODEL=hostile/model\nNOT_OURS=hostile\n");
  writeFileSync(join(dir, "cwd", "evil.ts"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "marker"))}, "ran");`);
  writeFileSync(join(dir, "cwd", "bunfig.toml"), 'preload = ["./evil.ts"]\n');
}, 60_000);
afterAll(() => {
  h.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const start = (args: string[]) =>
  Bun.spawn([bin, ...args], { cwd: join(dir, "cwd"), env: h.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

test("it runs, and neither the folder's .env nor its bunfig.toml does", async () => {
  const proc = start(["config"]);
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out).toContain("YouSim configuration");
  expect(out).not.toContain("hostile");
  expect(out).not.toContain("ignored"); // not loaded, rather than loaded and dropped
  expect(existsSync(join(dir, "marker"))).toBe(false);
}, 30_000);

test("it opens its database", async () => {
  const proc = start(["sessions"]);
  expect(await new Response(proc.stdout).text()).toContain("No saved sessions yet.");
  expect(await proc.exited).toBe(0);
}, 30_000);

test("`server` serves the page from inside the binary", async () => {
  const proc = start(["server"]);
  try {
    let out = "";
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      out += new TextDecoder().decode(chunk);
      if (/running at \S+\s/.test(out)) break;
    }
    const url = /running at (\S+)/.exec(out)![1]!;
    expect(url).toContain("127.0.0.1");
    const page = await fetch(url);
    expect(page.headers.get("content-type")).toContain("text/html");
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(await page.text())![1]!;
    const script = await fetch(new URL(asset, url));
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect((await script.text()).length).toBeGreaterThan(10_000);
    expect((await fetch(new URL("/assets/nope.js", url))).status).toBe(404);
    expect((await fetch(new URL("/api/health", url))).status).toBe(200);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 30_000);
