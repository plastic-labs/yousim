/**
 * Standalone binaries: one file with Bun and the web page inside, for a machine
 * that has neither Node nor Bun.
 *
 *   bun run binary              for this machine
 *   bun run binary all          for every platform (downloads each one's Bun)
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./hermetic";
import { buildArtifact } from "./package";

// "baseline" runs on x64 processors without AVX2, which includes many VMs.
const TARGETS = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64-baseline",
  "windows-x64": "bun-windows-x64-baseline",
} as const;

/** Build one binary, for this machine unless a platform is named, and return its path. */
export async function buildBinary(platform?: keyof typeof TARGETS): Promise<string> {
  buildArtifact(); // the web page it serves is the one npm ships
  const web = join(REPO_ROOT, "src", "launcher", "public");
  const files: Record<string, string> = {};
  for (const entry of readdirSync(web, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files[file.slice(web.length + 1).replace(/\\/g, "/")] = readFileSync(file).toString("base64");
  }

  const windows = platform ? platform === "windows-x64" : process.platform === "win32";
  const outfile = join(REPO_ROOT, ".pack", "bin", `yousim${platform ? `-${platform}` : ""}${windows ? ".exe" : ""}`);
  const result = await Bun.build({
    entrypoints: [join(REPO_ROOT, "src", "launcher", "src", "index.ts")],
    compile: {
      outfile,
      ...(platform && { target: TARGETS[platform] }),
      // Both are on by default, and both run or obey whatever folder the user is
      // standing in: a bunfig.toml `preload` is code. See hostile-dir.test.ts.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    plugins: [
      {
        name: "embed the web page",
        setup: (build) =>
          void build.onLoad({ filter: /[\\/]api[\\/]src[\\/]embedded\.ts$/ }, () => ({
            contents: `export const embedded = ${JSON.stringify(files)};`,
            loader: "js",
          })),
      },
    ],
  });
  if (!result.success) throw new Error(`building ${outfile} failed:\n${result.logs.join("\n")}`);
  // Bun's own signature does not match the file it wrote, and Apple silicon may
  // refuse to run that. Not for x64: it needs no signature, and signing it again
  // detaches the program, leaving a plain `bun`.
  if (process.platform === "darwin" && (platform ?? `darwin-${process.arch}`) === "darwin-arm64") {
    const signed = Bun.spawnSync(["codesign", "--force", "--sign", "-", outfile]);
    if (signed.exitCode !== 0) throw new Error(`signing ${outfile} failed: ${signed.stderr}`);
  }
  return outfile;
}

if (import.meta.main) {
  const all = process.argv[2] === "all";
  for (const platform of all ? (Object.keys(TARGETS) as (keyof typeof TARGETS)[]) : [undefined]) {
    console.log(await buildBinary(platform));
  }
}
