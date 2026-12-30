/**
 * Tell people with an installed copy that a newer version exists. Only a
 * notice: installing is the package manager's job.
 *
 * What gets printed is what the previous check found, and a new check runs
 * behind the session, so startup never waits for the network. Every failure is
 * silent, because not knowing about a new version is not a problem to report.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { embedded } from "@yousim/api/embedded";
import { configHome } from "@yousim/core/config";
import { version } from "../package.json";

const DAY = 24 * 60 * 60 * 1000;
const cacheFile = () => join(configHome(), "update-check.json");

/** How this copy is upgraded, or null for one that never needs telling. */
export function upgradeWith(file: string, binary: boolean): string | null {
  if (binary) return "https://github.com/plastic-labs/yousim/releases/latest";
  const path = file.replace(/\\/g, "/");
  if (path.endsWith(".ts")) return null; // a checkout
  if (/\/(_npx|bunx-[^/]*|dlx[^/]*)\//.test(path)) return null; // fetched for this run
  return path.includes("/.bun/") ? "bun add -g yousim@latest" : "npm i -g yousim@latest";
}

/** Whether `latest`, always a full release, is newer than `current`. */
export function isNewer(latest: string, current: string): boolean {
  const parts = (v: string) => v.split("-")[0]!.split(".").map(Number);
  const [a, b] = [parts(latest), parts(current)];
  const i = a.findIndex((n, at) => n !== b[at]);
  return i === -1 ? current.includes("-") : a[i]! > b[i]!;
}

/** Digits and dots only: this comes off the network and goes to a terminal. */
const release = (v: unknown) => (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v) ? v : null);

const upgrade = () =>
  process.env.YOUSIM_NO_UPDATE_CHECK || !process.stdout.isTTY
    ? null
    : upgradeWith(fileURLToPath(import.meta.url), embedded !== null);

function readCache(): { checkedAt?: number; latest?: unknown } {
  try {
    return JSON.parse(readFileSync(cacheFile(), "utf8")) ?? {};
  } catch {
    return {};
  }
}

/** One line when the last check found a newer version, or null. */
export function savedNotice(how = upgrade(), current = version): string | null {
  const latest = how && release(readCache().latest);
  return latest && isNewer(latest, current) ? `yousim ${latest} is out (this is ${current}): ${how}` : null;
}

/** Ask npm for the latest version, at most once a day. */
export async function checkForUpdate(how = upgrade(), registry = "https://registry.npmjs.org"): Promise<void> {
  if (!how || Math.abs(Date.now() - (Number(readCache().checkedAt) || 0)) < DAY) return;
  try {
    const res = await fetch(`${registry}/yousim/latest`, { signal: AbortSignal.timeout(5000) });
    const latest = release(((await res.json()) as { version?: unknown }).version);
    if (!latest) return;
    mkdirSync(configHome(), { recursive: true });
    writeFileSync(cacheFile(), JSON.stringify({ checkedAt: Date.now(), latest }));
  } catch {
    // offline, blocked or down
  }
}
