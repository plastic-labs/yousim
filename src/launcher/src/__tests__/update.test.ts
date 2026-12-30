import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "@yousim/core/config";
import { checkForUpdate, isNewer, savedNotice, upgradeWith } from "../update";

const cache = join(configHome(), "update-check.json");
const save = (value: unknown) => {
  mkdirSync(configHome(), { recursive: true });
  writeFileSync(cache, typeof value === "string" ? value : JSON.stringify(value));
};

let answer: () => Response = () => new Response();
let asked = 0;
const registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked++, answer()) });
const url = registry.url.origin;

beforeEach(() => {
  asked = 0;
  rmSync(cache, { force: true });
});
afterAll(() => {
  registry.stop(true);
  rmSync(cache, { force: true });
});

test("versions compare as numbers, and a release beats its own candidates", () => {
  for (const [latest, current] of [["0.10.0", "0.9.9"], ["1.0.0", "0.9.0"], ["0.2.0", "0.2.0-rc.1"]] as const) {
    expect(isNewer(latest, current)).toBe(true);
  }
  for (const [latest, current] of [["0.1.0", "0.1.0"], ["0.1.0", "0.2.0-rc.1"], ["0.9.9", "0.10.0"]] as const) {
    expect(isNewer(latest, current)).toBe(false);
  }
});

test("each kind of install gets its own command, and a one-off run gets none", () => {
  const at = (path: string) => upgradeWith(`${path}/node_modules/yousim/dist/yousim.js`, false);
  expect(at("/usr/local/lib")).toStartWith("npm i -g");
  expect(at("C:\\Users\\a\\AppData\\Roaming\\npm")).toStartWith("npm i -g");
  expect(at("/home/a/.bun/install/global")).toStartWith("bun add -g");
  expect(at("/home/a/.npm/_npx/0a1b2c")).toBeNull();
  expect(at("C:\\Users\\a\\npm-cache\\_npx\\0a1b2c")).toBeNull();
  expect(at("/tmp/bunx-501-yousim@latest")).toBeNull();
  expect(upgradeWith("/src/yousim/src/launcher/src/update.ts", false)).toBeNull();
  expect(upgradeWith("/$bunfs/root/yousim", true)).toContain("/releases/latest");
});

test("a check is saved, shown by the next start, and not repeated that day", async () => {
  answer = () => Response.json({ version: "9.0.0" });
  await checkForUpdate("UPGRADE", url);
  expect(savedNotice("UPGRADE", "0.1.0")).toBe("yousim 9.0.0 is out (this is 0.1.0): UPGRADE");
  expect(savedNotice("UPGRADE", "9.0.0")).toBeNull();
  await checkForUpdate("UPGRADE", url);
  expect(asked).toBe(1);

  save({ checkedAt: Date.now() - 25 * 60 * 60 * 1000, latest: "9.0.0" });
  await checkForUpdate("UPGRADE", url);
  expect(asked).toBe(2);
});

test("opted out, piped or fetched for this run: npm is not asked", async () => {
  // This process is all but the last: the suite sets YOUSIM_NO_UPDATE_CHECK.
  await checkForUpdate(undefined, url);
  await checkForUpdate(null as unknown as undefined, url);
  save({ checkedAt: Date.now(), latest: "9.0.0" });
  expect(savedNotice()).toBeNull();
  expect(asked).toBe(0);
});

test("a bad answer or a bad file is silent, and never reaches the terminal", async () => {
  for (const bad of [
    () => new Response("not json"),
    () => new Response("null", { headers: { "content-type": "application/json" } }),
    () => Response.json({ error: "nope" }, { status: 500 }),
    () => Response.json({ version: "9.0.0\u001b[2J" }),
  ]) {
    answer = bad;
    await checkForUpdate("UPGRADE", url);
    expect(existsSync(cache)).toBe(false);
  }
  await checkForUpdate("UPGRADE", "http://127.0.0.1:1");
  for (const bad of ["", "null", "[]", '{"latest":"9.0.0\\u001b[2J"}', '{"latest":9}']) {
    save(bad);
    expect(savedNotice("UPGRADE", "0.1.0")).toBeNull();
  }
  expect(readFileSync(cache, "utf8")).toBe('{"latest":9}');
});
