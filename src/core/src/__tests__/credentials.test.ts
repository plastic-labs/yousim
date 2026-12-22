import { expect, test, afterEach } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  saveCredential,
  loadCredential,
  forgetCredential,
  listCredentials,
  credentialsPath,
  describeCredentialsFile,
  useConnectedAccount,
} from "../credentials";
import { createModelInstance, resolveProvider, setCredentialResolver } from "../model";

// The keychain is machine-global and cannot be isolated with YOUSIM_HOME, so
// every test here runs against the file store only. Without that guard this
// suite writes test values into the developer's real login keychain, which is
// not hypothetical — it happened.
//
// The guard is NOT set here any more. scripts/hermetic.ts sets it in the
// environment before Bun starts, because an assignment at the top of a test
// file runs after every static import in the module graph. Today nothing reads
// a credential at load time; the day something does, a line here would be too
// late, and its presence would hide that it was too late.
//
// So this asserts instead of assigning. A run that reaches this without the
// guard already in the environment must stop, not quietly protect itself.
if (process.env.YOUSIM_KEYCHAIN !== "0") {
  throw new Error(
    "refusing to run: YOUSIM_KEYCHAIN=0 was not set before Bun started. " +
      "Use `bun run test` (scripts/hermetic.ts) rather than `bun test` directly."
  );
}

// Captured before any test redirects it, and restored below rather than
// deleted. Whether that matters is platform-dependent, which is why it looks
// like dead hygiene: on macOS and Linux, Bun 1.3.6 gives each test file its own
// view of process.env, so a delete here cannot escape this file. On the
// windows-latest runner, on the same Bun version, it can and does — leaving
// YOUSIM_HOME deleted un-isolates every file that runs after this one, and
// no-live-calls.test.ts > "the run is isolated from the real home" fails there
// while passing locally. Restore, don't delete.
const hermeticHome = process.env.YOUSIM_HOME;

let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  hermeticHome === undefined
    ? delete process.env.YOUSIM_HOME
    : (process.env.YOUSIM_HOME = hermeticHome);
  home = undefined;
});
function isolate() {
  home = mkdtempSync(join(tmpdir(), "yousim-cred-"));
  process.env.YOUSIM_HOME = home;
}

test("a saved credential round-trips", () => {
  isolate();
  saveCredential("openrouter", "sk-or-secret");
  expect(loadCredential("openrouter")).toBe("sk-or-secret");
});

const windows = process.platform === "win32";

test.skipIf(windows)("the credentials file is 0600, even if it already existed wider", () => {
  isolate();
  const mode = () => statSync(credentialsPath()).mode & 0o777;
  saveCredential("openrouter", "sk-or-secret");
  expect(mode()).toBe(0o600);
  chmodSync(credentialsPath(), 0o644);
  saveCredential("openrouter", "sk-or-secret");
  expect(mode()).toBe(0o600);
});

test("0600 is only claimed where file modes exist", () => {
  isolate();
  expect(describeCredentialsFile().includes("0600")).toBe(!windows);
});

// Creating a symlink on Windows needs a privilege most accounts do not have.
test.skipIf(windows)("a symlinked credentials file is written through, not replaced", () => {
  isolate();
  const target = join(home!, "elsewhere.json");
  writeFileSync(target, "{}", { mode: 0o644 });
  symlinkSync(target, credentialsPath());
  saveCredential("openrouter", "sk-or-secret");
  expect(lstatSync(credentialsPath()).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toContain("sk-or-secret");
  expect(statSync(target).mode & 0o777).toBe(0o600);
});

test("env wins over a stored key, so overrides need no disconnect", () => {
  isolate();
  saveCredential("openrouter", "stored");
  const saved = process.env.TEST_OR_KEY;
  process.env.TEST_OR_KEY = "from-env";
  try {
    expect(loadCredential("openrouter", "TEST_OR_KEY")).toBe("from-env");
    expect(loadCredential("openrouter")).toBe("stored");
  } finally {
    saved === undefined ? delete process.env.TEST_OR_KEY : (process.env.TEST_OR_KEY = saved);
  }
});

test("forget removes only the named provider", () => {
  isolate();
  saveCredential("openrouter", "a");
  saveCredential("other", "b");
  forgetCredential("openrouter");
  expect(loadCredential("openrouter")).toBeUndefined();
  expect(loadCredential("other")).toBe("b");
});

test("missing or corrupt store reads as empty, and can be saved over", () => {
  isolate();
  expect(loadCredential("openrouter")).toBeUndefined();
  expect(listCredentials()).toEqual([]);
  for (const bad of ["{ not json", "", "null", "[1]", '"text"', '{"openrouter":null}', '{"openrouter":"sk"}']) {
    writeFileSync(credentialsPath(), bad);
    expect(loadCredential("openrouter")).toBeUndefined();
    expect(listCredentials()).toEqual([]);
    saveCredential("openrouter", "fresh");
    expect(loadCredential("openrouter")).toBe("fresh");
  }
});

/**
 * The keychain, with a script standing in for macOS's `security`.
 *
 * In a child whose PATH holds nothing but the script, so the real one cannot be
 * found: this suite has overwritten a live key in a login keychain before.
 */
test.skipIf(process.platform !== "darwin")("keychain outcomes", () => {
  isolate();
  const bin = mkdtempSync(join(tmpdir(), "yousim-fakebin-"));
  try {
    writeFileSync(
      join(bin, "security"),
      `#!/bin/sh
store="${join(bin, "stored")}"
case "$1" in
  -i) [ -e "${join(bin, "locked")}" ] && exit 1
      read -r line; line=\${line##* -w ?}; printf '%s' "\${line%?}" > "$store" ;;
  find-generic-password) [ -e "$store" ] && /bin/cat "$store" ;;
  delete-generic-password) [ -e "${join(bin, "locked")}" ] && exit 36
      [ -e "$store" ] || exit 44
      /bin/rm -f "$store" ;;
esac
`,
      { mode: 0o755 }
    );
    expect(Bun.which("security", { PATH: bin })).toBe(join(bin, "security"));

    const run = (code: string, env: Record<string, string> = {}) => {
      const p = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import * as c from ${JSON.stringify(join(import.meta.dir, "..", "credentials.ts"))};
           console.log(JSON.stringify(${code}));`,
        ],
        { env: { PATH: bin, HOME: home!, YOUSIM_HOME: home!, ...env }, stderr: "pipe" }
      );
      expect(p.stderr.toString()).toBe("");
      return JSON.parse(p.stdout.toString());
    };

    // Accepted: the secret is in the keychain and not in the file as well.
    expect(run(`[c.saveCredential("openrouter", "first"), c.loadCredential("openrouter")]`)).toEqual([
      "keychain",
      "first",
    ]);
    expect(readFileSync(credentialsPath(), "utf8")).not.toContain("first");

    // Refused, as when it is locked: the file takes over, and the older key the
    // keychain still holds does not win over the one just saved.
    writeFileSync(join(bin, "locked"), "");
    expect(run(`[c.saveCredential("openrouter", "second"), c.loadCredential("openrouter")]`)).toEqual([
      "file",
      "second",
    ]);

    // Forgetting takes both, or the old key would come back. While the keychain
    // refuses, the key is still in use, so it stays listed and can be retried.
    const forget = `[c.forgetCredential("openrouter"), c.loadCredential("openrouter") ?? null, c.listCredentials().length]`;
    expect(run(forget)).toEqual([false, "first", 1]);
    expect(run(forget, { YOUSIM_KEYCHAIN: "0" })).toEqual([false, null, 1]); // never asked
    rmSync(join(bin, "locked"));
    expect(run(forget)).toEqual([true, null, 0]);

    // Already gone from the keychain, by hand say: nothing is left to refuse.
    run(`c.saveCredential("openrouter", "third")`);
    rmSync(join(bin, "stored"));
    expect(run(forget)).toEqual([true, null, 0]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}, 30_000); // each step is its own process

test("an entry with an unusable date still lists", () => {
  isolate();
  writeFileSync(credentialsPath(), '{"openrouter":{"key":"k","connected_at":5}}');
  expect(listCredentials()).toEqual([{ provider: "openrouter", connected_at: "", storage: "file" }]);
});

test("the key itself is never included in a listing", () => {
  isolate();
  saveCredential("openrouter", "sk-or-secret");
  expect(JSON.stringify(listCredentials())).not.toContain("sk-or-secret");
});

test("a connected account supplies both the provider and its key", () => {
  isolate();
  const saved = process.env.PROVIDER;
  delete process.env.PROVIDER;
  useConnectedAccount();
  try {
    // Nothing connected: the built-in default, and still no key.
    expect(resolveProvider()).toBe("anthropic");
    expect(() => createModelInstance()).toThrow(/No API key/);

    saveCredential("openrouter", "sk-or-secret");
    expect(resolveProvider()).toBe("openrouter");
    expect(() => createModelInstance()).not.toThrow();

    // Env still wins, and the connected key does not leak across providers.
    process.env.PROVIDER = "groq";
    expect(() => createModelInstance()).toThrow(/No API key for provider "groq"/);
  } finally {
    setCredentialResolver(() => undefined);
    saved === undefined ? delete process.env.PROVIDER : (process.env.PROVIDER = saved);
  }
});
