/**
 * The API's trust boundary.
 *
 * This server has no auth, deliberately: it is a local single-user tool and
 * every request is the owner. That design only holds if two things are true —
 * the socket is not reachable from the network, and a page the user happens to
 * have open in a browser cannot drive it. Those are the two properties tested
 * here, along with what a malformed request does and whether an error hands
 * the caller a filesystem path.
 *
 * Requests go through `app.handle()` rather than a socket wherever a socket
 * adds nothing: it is the same Elysia pipeline, without a port to collide on.
 * The bind address is the exception, because "does not listen on 0.0.0.0" is a
 * claim about a real socket and nothing else can prove it.
 */

import { expect, test, describe, beforeAll, afterAll, spyOn } from "bun:test";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { tmpdir, homedir, networkInterfaces } from "node:os";
import { closeStorage, createApp } from "../index";
import { sessionRoutes } from "../sessions";
import { MAX_INPUT_LENGTH, MAX_NAME_LENGTH, resolveProvider } from "@yousim/core";
import { MemoryStorage, SqliteStorage } from "@yousim/core/storage";
import type { Storage } from "@yousim/core/storage";
import { REPO_ROOT } from "../../../../scripts/hermetic";
import { installArtifact } from "../../../../scripts/package";
import { readReply } from "../../../web/src/api";
import { startFakeProvider, type FakeProvider } from "../../../cli/src/__tests__/fake-provider";

const savedEnv = { YOUSIM_HOME: process.env.YOUSIM_HOME, YOUSIM_DB: process.env.YOUSIM_DB };

let dbHome: string;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  // The storage singleton reads YOUSIM_DB the first time a route touches it,
  // so this has to be set before the first request, not before the import.
  dbHome = mkdtempSync(join(tmpdir(), "yousim-api-"));
  process.env.YOUSIM_HOME = dbHome;
  process.env.YOUSIM_DB = join(dbHome, "boundary.db");
  app = createApp();
});

/**
 * Windows refuses to delete an open file, and can hold one briefly after its
 * process exits. Leftover temp files are worth a warning, not a failed suite.
 */
function removeTemp(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`boundary.test.ts: could not remove ${dir}:`, error);
  }
}

afterAll(() => {
  // This process holds the database too, through the API's own handle.
  closeStorage();
  removeTemp(dbHome);
  for (const [k, v] of Object.entries(savedEnv)) {
    v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

const url = (path: string) => `http://localhost:3000${path}`;

function get(path: string, headers: Record<string, string> = {}) {
  return app.handle(new Request(url(path), { headers }));
}

function post(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.handle(
    new Request(url(path), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

function putMetadata(session: string, metadata: unknown) {
  return app.handle(
    new Request(url(`/sessions/${session}/metadata`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metadata),
    })
  );
}

async function newSession(): Promise<string> {
  const res = await post("/reset");
  const json = (await res.json()) as { session_id: string };
  expect(res.status).toBe(200);
  return json.session_id;
}

/**
 * Start the real server in a child process and return the address it bound.
 *
 * A subprocess rather than `app.handle()` for the two claims that need one: a
 * bind address is a property of a socket, and the storage handle is a
 * module-level singleton, so a fresh database needs a fresh process.
 *
 * Started from source rather than from the packaged bin because the package
 * does not ship the web assets yet and `yousim server` refuses to start
 * without them, which would fail these for an unrelated reason.
 */
async function withServer<T>(
  extraEnv: Record<string, string | undefined>,
  fn: (base: string, host: string) => Promise<T>,
  command = [process.execPath, "--no-env-file", join(REPO_ROOT, "src", "api", "src", "index.ts")]
): Promise<T> {
  // Built by deletion rather than by assigning undefined, so HOST is genuinely
  // absent and the server falls through to its own default.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.HOST;
  // PORT=0 asks for an ephemeral port, so this cannot collide with anything
  // and the startup line reports the address actually bound.
  env.PORT = "0";
  for (const [k, v] of Object.entries(extraEnv)) {
    v === undefined ? delete env[k] : (env[k] = v);
  }

  // --no-env-file: Bun would otherwise load the developer's ./.env into this
  // child and hand real provider keys to tests that make model calls.
  const proc = Bun.spawn(command, {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const match = await Promise.race([
      (async () => {
        const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let seen = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          seen += decoder.decode(value, { stream: true });
          const m = /running at http:\/\/([^:]+):(\d+)/.exec(seen);
          if (m) {
            reader.releaseLock();
            return m;
          }
        }
        throw new Error(`server never reported an address. stdout:\n${seen}`);
      })(),
      Bun.sleep(20_000).then(() => {
        throw new Error("timed out waiting for the server to report its address");
      }),
    ]);
    const [, host, port] = match;
    return await fn(`http://127.0.0.1:${port}`, host!);
  } finally {
    proc.kill();
    await proc.exited;
  }
}

describe("bind address", () => {
  test("the server binds loopback, not 0.0.0.0", async () => {
    await withServer({}, async (base, host) => {
      // Bun's default is a wildcard bind. On a server with no auth that hands
      // every session on this machine to anyone who can reach the port.
      expect(host).not.toBe("0.0.0.0");
      expect(host).not.toBe("::");
      expect(["127.0.0.1", "localhost", "::1"]).toContain(host);

      // The socket is real, so use it.
      expect((await fetch(`${base}/api/health`)).status).toBe(200);

      // And it is genuinely not on any other local address. Left unasserted
      // rather than faked when the machine has no non-loopback interface.
      const external = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
      if (external) {
        const port = new URL(base).port;
        const reachable = await fetch(`http://${external}:${port}/api/health`, {
          signal: AbortSignal.timeout(2_000),
        }).then(
          () => true,
          () => false
        );
        expect(reachable).toBe(false);
      }
    });
  }, 30_000);

  test("HOST is honoured, so a container can still publish a port", async () => {
    // The loopback default must be a default, not a hard-coding: the
    // Dockerfile needs 0.0.0.0 because a published port cannot reach loopback
    // inside a container. If this breaks, the container image stops working.
    await withServer({ HOST: "0.0.0.0" }, async (_base, host) => {
      expect(host).toBe("0.0.0.0");
    });
  }, 30_000);
});

describe("a fresh install", () => {
  test("a fresh database serves the first request", async () => {
    // Regression guard: this failed until the fix landed. The explanation
    // below is why the test exists, not a description of current behaviour.
    //
    // `sessions.user_id` is a FOREIGN KEY into `users`, and `PRAGMA
    // foreign_keys = ON`. The only code that inserted a `users` row was
    // `GET /user?name=...`, since removed. `POST /reset` and `POST /v1/construct` both go
    // straight to `createSession`, so on a database that has never seen a
    // /user call they fail with a 500: "FOREIGN KEY constraint failed".
    //
    // The CLI gets this right (cli.ts upserts the owner before creating a
    // session). The server does not. It does not show up in development
    // because a developer's ~/.yousim/yousim.db already has the `local` row
    // from some earlier CLI run — it only happens on a stranger's machine,
    // which is the whole point of this suite.
    //
    // /v1/construct is the worse half: it is the documented programmatic
    // entry point, and a caller had no reason to call /user at all.
    // A child process, because the storage handle is a module-level singleton
    // and this needs a database no request has ever touched.
    const fresh = mkdtempSync(join(tmpdir(), "yousim-fresh-"));
    try {
      await withServer({ YOUSIM_DB: join(fresh, "fresh.db") }, async (base) => {
        const reset = await fetch(`${base}/reset`, { method: "POST" });
        expect(await reset.text()).not.toContain("FOREIGN KEY");
        expect(reset.status).toBe(200);

        const construct = await fetch(`${base}/v1/construct`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "hello" }),
        });
        // A missing model credential is a legitimate 500 here; a foreign-key
        // failure is not. Distinguish them rather than accepting either.
        expect(await construct.text()).not.toContain("FOREIGN KEY");
      });
    } finally {
      removeTemp(fresh);
    }
  }, 30_000);
});

describe("cross-origin", () => {
  test("a non-localhost Origin gets no CORS allowance", async () => {
    // `cors()` with no options reflects any Origin back and pairs it with
    // Allow-Credentials, which would let any open page read the user's
    // sessions and spend their model credit.
    const res = await get("/api/health", { Origin: "https://evil.example" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("the dev server's Origin is allowed only when `bun run dev` names it", async () => {
    // Another localhost port is another program. Vite's is no exception until
    // the dev script says so, because every Vite project uses the same port.
    const vite = { Origin: "http://localhost:5173", "X-YouSim-Local": "1" };
    expect((await get("/api/health", vite)).headers.get("access-control-allow-origin")).toBeNull();
    expect((await post("/reset", undefined, vite)).status).toBe(403);

    process.env.YOUSIM_DEV_ORIGIN = vite.Origin;
    try {
      expect((await get("/api/health", vite)).headers.get("access-control-allow-origin")).toBe(vite.Origin);
      expect((await post("/reset", undefined, vite)).status).toBe(200);
      const other = { ...vite, Origin: "http://localhost:8080" };
      expect((await post("/reset", undefined, other)).status).toBe(403);
    } finally {
      delete process.env.YOUSIM_DEV_ORIGIN;
    }
  });

  test("a hostile domain pointed at this machine is not its own origin", async () => {
    // DNS rebinding: Origin and Host agree, and neither is local. A same-origin
    // GET carries no Origin at all, so only the Host can give it away.
    const evil = "http://evil.example:3000";
    const write = () =>
      new Request(`${evil}/reset`, {
        method: "POST",
        headers: { Origin: evil, "X-YouSim-Local": "1" },
      });
    expect((await app.handle(new Request(`${evil}/sessions`))).status).toBe(403);
    expect((await app.handle(write())).status).toBe(403);
    // An opaque origin, as a sandboxed frame sends, is nobody's own.
    expect((await post("/reset", undefined, { Origin: "null", "X-YouSim-Local": "1" })).status).toBe(403);
    for (const host of ["localhost", "127.0.0.1:3000", "[::1]:3000", "192.168.1.5:8080"]) {
      const res = await app.handle(new Request(`http://${host}/sessions`));
      expect({ host, status: res.status }).toEqual({ host, status: 200 });
    }

    // A container binds 0.0.0.0 and is still opened as localhost, so a wider
    // bind changes nothing. Only a listed name gets in.
    const byName = () => app.handle(new Request("http://yousim:3000/sessions"));
    process.env.HOST = "0.0.0.0";
    try {
      expect((await byName()).status).toBe(403);
      process.env.YOUSIM_ALLOWED_HOSTS = "other,, YouSim:3000";
      expect((await byName()).status).toBe(200);
      // And the page served under that name can use it, not just load.
      const own = { Origin: "http://yousim:3000", "X-YouSim-Local": "1" };
      const page = new Request("http://yousim:3000/reset", { method: "POST", headers: own });
      expect((await app.handle(page)).status).toBe(200);
      // The stray comma is not a name.
      const blank = new Request("http://localhost:3000/sessions", { headers: { Host: "" } });
      expect((await app.handle(blank)).status).toBe(403);
      expect((await app.handle(new Request(`${evil}/sessions`))).status).toBe(403);
      expect((await app.handle(write())).status).toBe(403);
    } finally {
      delete process.env.HOST;
      delete process.env.YOUSIM_ALLOWED_HOSTS;
    }
  });

  test("a lookalike origin is not allowed", async () => {
    // The allowance is a regex. These are the strings that defeat a sloppy one.
    for (const origin of [
      "http://localhost.evil.example",
      "http://127.0.0.1.evil.example",
      "http://evil.example/?localhost",
      "http://notlocalhost",
    ]) {
      const res = await get("/api/health", { Origin: origin });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("a preflight from a non-localhost Origin is not granted", async () => {
    const res = await app.handle(
      new Request(url("/manual"), {
        method: "OPTIONS",
        headers: {
          Origin: "https://evil.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      })
    );
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("a cross-origin state change is refused, not merely unreadable", async () => {
    // Regression guard: this failed until the fix landed. The explanation
    // below is why the test exists, not a description of current behaviour.
    //
    // `POST /reset` takes no body, so a cross-origin `fetch(url, {method:
    // "POST"})` is a CORS *simple* request: no preflight, and the browser
    // sends it. CORS then withholds the response from the calling page — but
    // the handler has already run, and /reset deletes a session.
    //
    // So an attacker page cannot read anything, and does not need to: it can
    // destroy the user's conversation from any tab they have open. CORS is a
    // read control. Refusing a state-changing request from a foreign Origin is
    // a separate check, and there isn't one.
    const session = await newSession();

    const res = await post(`/reset?session_id=${session}`, undefined, {
      Origin: "https://evil.example",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);

    // And the session it aimed at must still be there.
    const after = await get(`/session?session_id=${session}`);
    const body = (await after.json()) as { messages?: unknown[]; error?: string };
    expect(body.error).toBeUndefined();
  });

  // The guard is two locks, and the test above trips both at once, so either
  // could be deleted without it noticing. Each of these trips exactly one.
  test("a foreign Origin is refused even with the local header", async () => {
    const res = await post("/reset", undefined, {
      Origin: "https://evil.example",
      "X-YouSim-Local": "1",
    });
    expect(res.status).toBe(403);
  });

  test("a browser request without the local header is refused even from a local Origin", async () => {
    for (const headers of [
      { Origin: "http://localhost:3000" },
      { "Sec-Fetch-Site": "cross-site" },
    ] as Record<string, string>[]) {
      expect((await post("/reset", undefined, headers)).status).toBe(403);
    }
  });

  test("the server's own Origin with the local header is allowed", async () => {
    const res = await post("/reset", undefined, {
      Origin: "http://localhost:3000",
      "X-YouSim-Local": "1",
    });
    expect(res.status).toBe(200);
  });
});

/** The real server against a loopback provider; see fake-provider.ts. */
describe("model calls", () => {
  /** A server with this account connected and nothing in its environment. */
  async function withAccount(
    fn: (base: string, fake: FakeProvider, db: string) => Promise<void>,
    command?: string[]
  ) {
    const fake = startFakeProvider();
    const home = mkdtempSync(join(tmpdir(), "yousim-account-"));
    writeFileSync(
      join(home, "credentials.json"),
      JSON.stringify({ openai: { key: "not-a-real-key", connected_at: "2026-01-01T00:00:00Z" } })
    );
    try {
      await withServer(
        {
          YOUSIM_HOME: home,
          YOUSIM_DB: join(home, "account.db"),
          OPENAI_BASE_URL: fake.url,
          PROVIDER: undefined,
          OPENAI_API_KEY: undefined,
        },
        (base) => fn(base, fake, join(home, "account.db")),
        command
      );
    } finally {
      fake.stop();
      removeTemp(home);
    }
  }

  const json = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  test("the server uses the account `yousim connect` saved", async () => {
    await withAccount(async (base, fake) => {
      fake.reply = "hello from the fake";
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      const res = await fetch(`${base}/manual`, json({ session_id, command: "/locate ada" }));
      expect(await res.text()).toBe("hello from the fake");
      expect(fake.calls).toHaveLength(1);

      // And the reply was saved once the stream finished.
      const saved = await (await fetch(`${base}/session?session_id=${session_id}`)).text();
      expect(saved).toContain("hello from the fake");
    });
  }, 30_000);

  test("createApp() alone does not pick up the connected account", async () => {
    // A downstream consumer reusing the routes would bill whoever is connected
    // on its host. Only startServer(), the local entry point, may wire it.
    const credentials = join(dbHome, "credentials.json");
    writeFileSync(credentials, JSON.stringify({ openai: { key: "not-a-real-key" } }));
    try {
      createApp();
      expect(resolveProvider()).toBe("anthropic");
    } finally {
      rmSync(credentials);
    }
  });

  test("a command that never got its reply is not sent again with the next", async () => {
    await withAccount(async (base, fake, db) => {
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      const store = new SqliteStorage(db); // as the terminal leaves it
      await store.insertMessage(session_id, "local", "UNANSWERED", true);
      store.close();
      await (await fetch(`${base}/manual`, json({ session_id, command: "/locate ada" }))).text();
      const sent = JSON.stringify(fake.calls[0]!.messages);
      expect(sent).not.toContain("UNANSWERED");
      expect(sent).toContain("welcome to the simulation");
    });
  }, 30_000);

  test("retrying a failed first command still sends the opening", async () => {
    await withAccount(async (base, fake) => {
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      const turn = json({ session_id, command: "/locate ada" });
      fake.status = 401;
      expect((await fetch(`${base}/manual`, turn)).status).toBe(500);
      fake.status = 200;
      expect((await fetch(`${base}/manual`, turn)).status).toBe(200);
      const retried = JSON.stringify(fake.calls.slice(-1));
      expect(retried).toContain("welcome to the simulation");
      expect(retried.split("/locate ada")).toHaveLength(2); // once: the failed one left no trace
      expect((await fetch(`${base}/manual`, json({ session_id: "nope", command: "hi" }))).status).toBe(404);
      expect(fake.calls).toHaveLength(2); // and that one cost nothing
    });
  }, 30_000);

  test.each([
    ["error", /cut short.*overloaded/],
    ["drop", /cut short.*connection to the provider dropped/],
  ] as const)("a reply that fails midway (%s) tells the web client why", async (how, reason) => {
    // Under Bun, which runs this server, aborting the stream looked complete.
    await withAccount(async (base, fake) => {
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      fake.reply = "PAR\x1eTIAL"; // the separator is ours, so a model cannot fake a failure
      fake.failMidway = how;
      const res = await fetch(`${base}/manual`, json({ session_id, command: "/locate ada" }));
      const shown: string[] = [];
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      await expect(readReply(reader, (chunk) => shown.push(chunk))).rejects.toThrow(reason);
      expect(shown.join("")).toBe("PARTIAL");
    });
  }, 30_000);

  test("closing the page mid-reply stops the model", async () => {
    await withAccount(async (base, fake) => {
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      fake.failMidway = "endless";
      const page = new AbortController();
      const res = await fetch(`${base}/manual`, {
        ...json({ session_id, command: "/locate ada" }),
        signal: page.signal,
      });
      await res.body!.getReader().read();
      page.abort();
      for (let i = 0; i < 100 && !fake.hangups; i++) await Bun.sleep(20);
      expect(fake.hangups).toBe(1);
      expect((await fetch(`${base}/sessions`)).ok).toBe(true); // and the server is unharmed
    });
  }, 30_000);

  // Each runtime has its own way of noticing that a client left. The published
  // command is the Node one, started without npm's shim: on Windows, stopping the
  // shim would leave the server running.
  const published = () => [
    process.env.YOUSIM_NODE || "node",
    join(installArtifact().dir, "node_modules", "yousim", "dist", "yousim.js"),
    "server",
  ];
  test.each([
    ["Bun", undefined],
    ["the published command", published],
  ] as const)("closing the page stops the model on every route: %s", async (_, command) => {
    await withAccount(async (base, fake) => {
      const { session_id } = (await (
        await fetch(`${base}/v1/construct`, json({ message: "ada" }))
      ).json()) as { session_id: string };
      await fetch(`${base}/v1/construct/summary`, json({ session_id }));
      const saved = async () => (await fetch(`${base}/v1/construct/${session_id}`)).text();
      const before = await saved();

      const turn = { session_id, command: "hi" };
      const chat = { ...turn, original_session_id: session_id, summary_id: "", summary_message_id: "" };
      const prompt = Array(7).fill({ role: "user", content: "x" });
      // [route, body, model calls answered before the one that goes quiet]
      const routes: [string, unknown, number][] = [
        [`/identity?session_id=${session_id}`, {}, 0],
        ["/v1/construct", { session_id, message: "hi" }, 0],
        ["/v1/construct/summary", { session_id }, 0],
        ["/chat", chat, 0],
        ["/chat", chat, 3],
        ["/chat", { ...chat, prompt }, 0],
        ["/auto", { session_id }, 0],
        ["/constructor", turn, 0],
        ["/manual", turn, 0],
      ];
      for (const [path, body, answered] of routes) {
        for (const quiet of ["silent", "stall"] as const) {
          const from = fake.calls.length + answered;
          Object.defineProperty(fake, "failMidway", {
            configurable: true,
            get: () => (fake.calls.length > from ? quiet : false),
          });
          const hangups = fake.hangups;
          const page = new AbortController();
          const gone = fetch(base + path, { ...json(body), signal: page.signal })
            .then((res) => res.text())
            .catch(() => {});
          for (let i = 0; i < 100 && fake.calls.length <= from; i++) await Bun.sleep(20);
          await Bun.sleep(50); // let the first text of a stalled reply through
          page.abort();
          await gone;
          for (let i = 0; i < 100 && fake.hangups === hangups; i++) await Bun.sleep(20);
          expect([path, answered, quiet, fake.hangups - hangups]).toEqual([path, answered, quiet, 1]);
          expect(fake.calls.length).toBe(from + 1); // and it went no further
        }
      }
      expect(await saved()).toBe(before);
    }, command?.());
  }, 120_000);

  test("a client leaving hides neither a real error nor the end of the reply", async () => {
    const fake = startFakeProvider();
    const saved = { PROVIDER: process.env.PROVIDER, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
    Object.assign(process.env, { PROVIDER: "openai", OPENAI_BASE_URL: fake.url, OPENAI_API_KEY: "not-a-real-key" });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const storage = new MemoryStorage();
      const { id } = await storage.createSession("local");
      const page = new AbortController();
      const ask = () =>
        createApp({ storage: () => storage }).handle(
          new Request(url("/manual"), {
            ...json({ session_id: id, command: "hi" }),
            signal: page.signal,
          })
        );
      fake.failMidway = "stall";
      const res = await ask();
      page.abort();
      // Raced, because `rejects` on a promise that never settles hangs the whole run.
      expect(await Promise.race([res.text().catch(String), Bun.sleep(3_000)])).toMatch(/abort/i);
      expect(log).not.toHaveBeenCalled();

      storage.getMessages = () => Promise.reject(new Error("disk full"));
      await ask();
      expect(String(log.mock.calls)).toContain("disk full");
    } finally {
      log.mockRestore();
      fake.stop();
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  }, 10_000);

  test("/identity cannot be triggered by another site", async () => {
    await withAccount(async (base, fake) => {
      // Give the session a summary, so the route would really call the model.
      const { session_id } = (await (
        await fetch(`${base}/v1/construct`, json({ message: "ada" }))
      ).json()) as { session_id: string };
      await fetch(`${base}/v1/construct/summary`, json({ session_id }));
      const before = fake.calls.length;
      expect(before).toBe(2);

      const target = `${base}/identity?session_id=${session_id}`;
      const headers = { Origin: "https://evil.example" };
      await fetch(target, { headers });
      expect((await fetch(target, { method: "POST", headers })).status).toBe(403);
      expect(fake.calls).toHaveLength(before);

      // The positive half: the same request from a non-browser caller works.
      expect((await fetch(target, { method: "POST" })).status).toBe(200);
      expect(fake.calls.length).toBeGreaterThan(before);
    });
  }, 30_000);

  test("/chat takes instructions only from this request or its own cache", async () => {
    await withAccount(async (base, fake, db) => {
      const { session_id: source } = (await (
        await fetch(`${base}/v1/construct`, json({ message: "ada" }))
      ).json()) as { session_id: string };
      await fetch(`${base}/v1/construct/summary`, json({ session_id: source }));
      const { session_id } = (await (
        await fetch(`${base}/reset?mode=chat`, { method: "POST" })
      ).json()) as { session_id: string };

      // Genuine until the half the model wrote, which nothing can verify.
      const real = (await (
        await fetch(`${base}/identity?session_id=${source}`, { method: "POST" })
      ).json()) as { role: string; content: string }[];
      const planted = real.map((m, i) => (i < 3 ? m : { ...m, content: "PLANTED" }));
      const chat = async (extra: object = {}) => {
        const before = fake.calls.length;
        const res = await fetch(
          `${base}/chat`,
          json({
            session_id,
            command: "hi",
            original_session_id: source,
            summary_id: "",
            summary_message_id: "",
            ...extra,
          })
        );
        expect(res.status).toBe(200);
        return fake.calls.slice(before);
      };

      // Through the metadata route.
      const put = await fetch(`${base}/sessions/${session_id}/metadata`, {
        ...json({ identity_prompt: planted }),
        method: "PUT",
      });
      expect(put.status).toBe(400);
      expect(((await put.json()) as { error: string }).error).toContain("identity_prompt");

      // Through /chat itself: used for the request that sent it, then forgotten.
      expect(JSON.stringify(await chat({ prompt: planted }))).toContain("PLANTED");
      expect(await (await fetch(`${base}/sessions`)).text()).not.toContain("PLANTED");

      // Straight into the store, as an older version would have left it.
      const store = new SqliteStorage(db);
      await store.updateSessionMetadata(session_id, "local", { mode: "chat", identity_prompt: planted });
      const built = await chat();
      store.close();
      expect(JSON.stringify(built)).not.toContain("PLANTED");
      expect(built).toHaveLength(4); // three to build the identity, one to answer

      // What the server built itself is still reused, and survives a rename.
      // The merge also keeps the mode, which `/sessions?mode=` filters on.
      const rename = await fetch(`${base}/sessions/${session_id}/metadata`, {
        ...json({ name: "ada" }),
        method: "PUT",
      });
      expect(rename.status).toBe(200);
      expect(((await rename.json()) as { metadata: unknown }).metadata).toMatchObject({
        name: "ada",
        mode: "chat",
      });
      expect(await chat()).toHaveLength(1);

      // Until the summary it was built from changes.
      fake.reply = "a different summary";
      await fetch(`${base}/v1/construct/summary`, json({ session_id: source }));
      expect(await chat()).toHaveLength(4);
    });
  }, 30_000);

  test("the local server switches model for the calls after it", async () => {
    await withAccount(async (base, fake) => {
      const set = (model: string) => fetch(`${base}/api/model`, json({ model }));
      const { session_id } = (await (await fetch(`${base}/reset`, { method: "POST" })).json()) as {
        session_id: string;
      };
      expect((await set("some-model")).status).toBe(200);
      expect(await (await fetch(`${base}/api/model`)).text()).toContain("model:    some-model");
      expect((await set("vendor/model")).status).toBe(400); // an OpenRouter id, on openai
      expect((await set("  ")).ok).toBe(false);
      await (await fetch(`${base}/manual`, json({ session_id, command: "hi" }))).text();
      expect(fake.calls[fake.calls.length - 1]!.model).toBe("some-model");
    });
  }, 30_000);

  test("createApp() alone does not let a caller choose it", async () => {
    // A consumer's callers would be choosing what it pays for.
    const before = process.env.MODEL;
    expect((await post("/api/model", { model: "some-model" })).status).toBe(404);
    expect(process.env.MODEL).toBe(before);
  });

  test("a pasted identity can be chatted with, and only from a session that exists", async () => {
    await withAccount(async (base, fake) => {
      const { session_id } = (await (
        await fetch(`${base}/reset?mode=chat`, { method: "POST" })
      ).json()) as { session_id: string };
      const paste = (id: string, summary: string) =>
        fetch(`${base}/summary`, json({ session_id: id, summary }));
      expect((await paste("no-such-session", "x")).status).toBe(404);
      expect((await paste(session_id, " \n ")).ok).toBe(false);
      expect((await paste(session_id, "PASTED\n\nSEED")).status).toBe(200);
      const chat = async (command: string) => {
        const ids = { session_id, original_session_id: session_id, summary_id: "", summary_message_id: "" };
        expect((await fetch(`${base}/chat`, json({ ...ids, command }))).status).toBe(200);
        return JSON.stringify(fake.calls[fake.calls.length - 1]!.messages);
      };
      const first = await chat("FIRST-WORDS");
      expect(first).toContain("PASTED\\n\\nSEED");
      // Once each, on that turn and with the prompt kept from it.
      expect(first.split("FIRST-WORDS")).toHaveLength(2);
      expect((await chat("SECOND-WORDS")).split("FIRST-WORDS")).toHaveLength(2);
    });
  }, 30_000);

  test("a constructor turn is one model call, and the summary is asked for", async () => {
    await withAccount(async (base, fake) => {
      const { session_id } = (await (
        await fetch(`${base}/reset?mode=constructor`, { method: "POST" })
      ).json()) as { session_id: string };
      for (const command of ["ada", "a cartographer"]) {
        expect((await fetch(`${base}/constructor`, json({ session_id, command }))).status).toBe(200);
      }
      expect(fake.calls).toHaveLength(2);
      const identity = () => fetch(`${base}/identity?session_id=${session_id}`, { method: "POST" });
      expect((await identity()).status).toBe(404);
      await fetch(`${base}/v1/construct/summary`, json({ session_id }));
      expect((await identity()).status).toBe(200);
    });
  }, 30_000);

  test("an unknown API path is a 404, not the page", async () => {
    for (const path of ["/api/nope", "/v1/nope"]) {
      const res = await createApp().handle(new Request(url(path)));
      expect([path, res.status, await res.json()]).toEqual([path, 404, { error: "Not found" }]);
    }
  });
});

describe("session metadata", () => {
  test("only known fields can be written, and only as text", async () => {
    const session = await newSession();
    for (const bad of [{ summary_id: "x" }, { name: ["ada"] }, { name: "ada", other: "x" }, ["x"]]) {
      expect({ bad, status: (await putMetadata(session, bad)).status }).toEqual({ bad, status: 400 });
    }
    const ok = await putMetadata(session, { name: "ada", insights: "kind", mode: "simulator" });
    expect(((await ok.json()) as { metadata: unknown }).metadata).toEqual({
      name: "ada",
      insights: "kind",
      mode: "simulator",
    });
    expect((await putMetadata("no-such-session", { name: "ada" })).status).toBe(404);
  });
});

describe("length limits", () => {
  test("an over-long name is refused on every route that takes one", async () => {
    const session = await newSession();
    const name = "x".repeat(146_854);
    const put = (metadata: unknown) => putMetadata(session, metadata);
    // This route has no body schema, so neither shape is rejected before the cap.
    expect((await put({ name: [name] })).status).toBe(413);
    expect((await put({ insights: name })).status).toBe(413);
    for (const res of [
      await put({ name }),
      await post("/v1/construct/summary", { session_id: session, name }),
    ]) {
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: string }).error).toContain("146854");
    }
  });

  test("a name exactly at the limit is accepted", async () => {
    const res = await putMetadata(await newSession(), { name: "x".repeat(MAX_NAME_LENGTH) });
    expect(res.status).toBe(200);
  });

  test("over-long input is refused before it is stored or sent", async () => {
    const session = await newSession();
    const text = "x".repeat(MAX_INPUT_LENGTH + 1);
    const chat = { original_session_id: session, summary_id: "", summary_message_id: "" };
    for (const [path, body] of [
      ["/manual", { session_id: session, command: text }],
      ["/constructor", { session_id: session, command: text }],
      ["/v1/construct", { session_id: session, message: text }],
      ["/summary", { session_id: session, summary: text }],
      ["/chat", { ...chat, session_id: session, command: text }],
      [
        "/chat",
        { ...chat, session_id: session, command: "hi", prompt: [{ role: "user", content: text }] },
      ],
    ] as const) {
      expect({ path, status: (await post(path, body)).status }).toEqual({ path, status: 413 });
    }
    const after = (await (await get(`/session?session_id=${session}`)).json()) as {
      messages: unknown[];
    };
    expect(after.messages).toHaveLength(0);
  });
});

describe("malformed and oversized bodies", () => {
  test("invalid JSON is rejected without a 500", async () => {
    const res = await post("/manual", "{ not json at all");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test("a body missing a required field is rejected", async () => {
    const res = await post("/manual", { session_id: "x" }); // no `command`
    expect(res.status).toBe(422);
  });

  test("a wrong-typed field is rejected rather than coerced", async () => {
    const res = await post("/manual", { session_id: 1, command: ["ls"] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test("an oversized body is refused by its declared length", async () => {
    // A real socket: only there does a body arrive with, or without, a length.
    await withServer({ YOUSIM_DB: join(dbHome, "oversized.db") }, async (base) => {
      const send = (body: BodyInit) =>
        fetch(`${base}/v1/construct/summary`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
      // `padding` is not a field any length limit measures.
      const body = (n: number) => JSON.stringify({ session_id: "nope", padding: "x".repeat(n) });
      expect((await send(body(1024 * 1024))).status).toBe(413);
      // Slowly, or fetch buffers it all and declares a length after all.
      const chunked = new ReadableStream({
        async start(controller) {
          for (const part of [body(10).slice(0, 5), body(10).slice(5)]) {
            controller.enqueue(new TextEncoder().encode(part));
            await Bun.sleep(50);
          }
          controller.close();
        },
      });
      expect((await send(chunked)).status).toBe(411);

      // Declared twice, which Bun joins into one value that is not a number.
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(new URL(base).port), "127.0.0.1", () =>
          socket.write(
            "POST /v1/construct/summary HTTP/1.1\r\nHost: localhost\r\n" +
              "Content-Type: application/json\r\n" +
              "Content-Length: 2000000\r\n".repeat(2) +
              "\r\n"
          )
        );
        socket.once("data", (d) => (resolve(String(d)), socket.destroy()));
        socket.once("error", reject);
      });
      expect(raw).toMatch(/^HTTP\/1\.1 4\d\d/);

      // Under the limit it reaches the route, which has no such session.
      expect((await send(body(1000 * 1000))).status).toBe(400);
    });
  }, 30_000);

  test("a deeply nested body does not crash the parser", async () => {
    let nested: any = "leaf";
    for (let i = 0; i < 2_000; i++) nested = { n: nested };
    const res = await post("/manual", { session_id: "x", command: "y", extra: nested });
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect((await get("/api/health")).status).toBe(200);
  });
});

describe("error responses", () => {
  /** Every route returns `{ error: error.message }`, so scan for paths. */
  function leaksAPath(text: string): string | undefined {
    const candidates = [
      homedir(),
      REPO_ROOT,
      dbHome,
      tmpdir(),
      "/Users/",
      "/home/",
      "C:\\Users\\",
      ".yousim",
      "node_modules",
    ];
    return candidates.find((c) => text.includes(c));
  }

  test("a 404 on an unknown session leaks no path", async () => {
    const res = await get("/session?session_id=does-not-exist");
    const text = await res.text();
    expect(leaksAPath(text)).toBeUndefined();
  });

  test("a missing required query parameter leaks no path", async () => {
    const res = await post("/identity");
    const text = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(leaksAPath(text)).toBeUndefined();
  });

  test("a model call with no credential says why, and leaks no path or key", async () => {
    // The most likely failure a real user hits: no provider key configured.
    // The streaming routes used to answer 200 and then drop the connection, so
    // the web UI showed a blank reply.
    const session = await newSession();
    for (const [path, body] of [
      ["/manual", { session_id: session, command: "ls" }],
      ["/auto", { session_id: session }],
    ] as const) {
      const res = await post(path, body);
      const text = await res.text();
      expect(res.status).toBe(500);
      expect((JSON.parse(text) as { error: string }).error).toContain("yousim connect");
      expect(leaksAPath(text)).toBeUndefined();
      expect(text).not.toContain("sk-");
    }
  });

  test("an export filename cannot break out of its header", async () => {
    const res = await get(`/export/${encodeURIComponent('a"; filename="evil.sh\r\nX-Bad: 1')}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="yousim_conversation_[\w-]+\.json"$/
    );
  });

  test("no stack trace reaches the client", async () => {
    const res = await post("/manual", { session_id: "missing-session", command: "ls" });
    const text = await res.text();
    expect(text).not.toContain("at async");
    expect(text).not.toContain(".ts:");
  });
});

describe("identity and state", () => {
  test("no request input can choose the storage user", async () => {
    // Every request is the hardcoded local owner. The regression this guards
    // is someone wiring a user id through from the request later: on a server
    // with no auth, a caller-supplied user id is a caller-supplied namespace.
    const session = await newSession();
    await post(`/reset?session_id=${session}`);

    const plain = await (await get("/sessions")).text();
    for (const forged of [
      "/sessions?user_id=someone-else",
      "/sessions?userId=someone-else",
      "/sessions?user=someone-else",
    ]) {
      expect(await (await get(forged)).text()).toBe(plain);
    }
    for (const header of ["X-User-Id", "X-User", "Authorization"]) {
      const res = await get("/sessions", { [header]: "someone-else" });
      expect(await res.text()).toBe(plain);
    }
  });

  test("the server states it is unauthenticated rather than implying auth", async () => {
    // The frontend branches on this. If it ever says anything but "local",
    // something has grown an auth layer that this package deliberately has not.
    const res = await get("/api/mode");
    expect(await res.json()).toEqual({ auth: "local" });
  });

  test("sessions are scoped by user in the store the API uses", async () => {
    // The API passes one user id, so the isolation seam can only be exercised
    // at the storage layer. If this stops holding, adding any second user
    // upstream silently shares everything.
    const store = new SqliteStorage();
    // sessions.user_id is a real foreign key, so the owner row has to exist
    // first. The API not doing this is the bug pinned in "a fresh install".
    await store.upsertUser("user-a", "a");
    await store.upsertUser("user-b", "b");
    const mine = await store.createSession("user-a", { mode: "sim" });
    await store.insertMessage(mine.id, "user-a", "private", true);

    expect(await store.getMessages(mine.id, "user-b")).toHaveLength(0);
    expect(await store.getSessions("user-b")).toHaveLength(0);
    expect(await store.getSessions("user-a")).not.toHaveLength(0);
    store.close();
  });

  test("the API wrote to the isolated database and nowhere else", async () => {
    // The whole suite ran against YOUSIM_DB in a temp dir. If the store were
    // resolving its own location instead of asking the config resolver, these
    // sessions would be in the developer's real database.
    const { resolveDbPath } = await import("@yousim/core/storage");
    await newSession();

    expect(resolveDbPath()).toBe(join(dbHome, "boundary.db"));
    expect(existsSync(join(dbHome, "boundary.db"))).toBe(true);
    expect(resolveDbPath().startsWith(homedir() + "/.yousim")).toBe(false);
  });
});

/**
 * The composition seam.
 *
 * `createApp()` with no arguments is the local single-user server, and the
 * whole suite above is the evidence that it still is — nothing in it was
 * changed for this. These tests are about the other caller: a downstream
 * consumer serving the same routes for many people, supplying its own store
 * and its own notion of who is calling.
 *
 * `MemoryStorage` rather than a hand-written stub, on purpose. Its `userId`
 * boundary is already pinned by the conformance test in
 * `core/__tests__/storage.test.ts`, which runs the same assertions against
 * both shipped implementations. A stub here would only prove that the stub
 * isolates its own map. Injecting a conformed store leaves exactly the new
 * thing to test: whether the route layer routes the *resolved* user into it.
 */
describe("injected storage and user resolution", () => {
  const USER_HEADER = "x-consumer-user";

  /** A consumer's app: one shared store, caller identified by a header. */
  const consumerApp = (store: Storage) =>
    createApp({
      storage: () => store,
      resolveUser: async (headers) => headers[USER_HEADER] ?? null,
    });

  const as = (
    consumer: ReturnType<typeof createApp>,
    user: string | null,
    path: string,
    method = "GET"
  ) =>
    consumer.handle(
      new Request(url(path), {
        method,
        headers: user === null ? {} : { [USER_HEADER]: user },
      })
    );

  test("a consumer's storage and resolver are what the routes use", async () => {
    const store = new MemoryStorage();
    const consumer = consumerApp(store);

    // On its own domain: the local server's Host check is not a consumer's.
    const hosted = await consumer.handle(
      new Request("https://app.example/sessions", { headers: { [USER_HEADER]: "alice" } })
    );
    expect(hosted.status).toBe(200);
    // With no Host check in front, the Origin check has to know the name itself.
    const rebound = await consumer.handle(
      new Request("http://evil.example/reset", {
        method: "POST",
        headers: { [USER_HEADER]: "alice", Origin: "http://evil.example", "X-YouSim-Local": "1" },
      })
    );
    expect(rebound.status).toBe(403);

    const reset = await as(consumer, "alice", "/reset", "POST");
    expect(reset.status).toBe(200);
    const { session_id, user_id } = (await reset.json()) as Record<string, string>;
    expect(user_id).toBe("alice");

    // The route wrote into the injected store, not the module's SQLite one.
    expect((await store.getSessions("alice")).map((s) => s.id)).toEqual([session_id!]);

    const listed = await as(consumer, "alice", "/sessions");
    expect(((await listed.json()) as { id: string }[]).map((s) => s.id)).toEqual([session_id!]);
  });

  test("an unauthenticated request is 401, never the local user", async () => {
    // The failure this guards is a silent fallback to the local owner when the
    // resolver declines. On a multi-caller deployment that is not a missing
    // check, it is every unauthenticated stranger sharing one namespace.
    const store = new MemoryStorage();
    const consumer = consumerApp(store);

    await as(consumer, "alice", "/reset", "POST");

    // Every route the app has, so a new one is covered or fails here. These
    // are the only ones meant to answer a stranger.
    const open = ["/api/health", "/api/mode", "/assets/:file", "/assets/*", "/*"];
    const routes = consumer.routes.filter((r) => r.method !== "OPTIONS" && !open.includes(r.path));
    expect(routes.length).toBeGreaterThan(12);

    // Valid for every body schema, which is checked before the handler runs.
    const body = JSON.stringify({
      session_id: "x",
      command: "x",
      message: "x",
      summary: "x",
      original_session_id: "x",
      summary_id: "x",
      summary_message_id: "x",
    });
    for (const { path, method } of routes) {
      const res = await consumer.handle(
        new Request(url(path.replace(/:\w+/, "x")), {
          method,
          ...(method === "GET" ? {} : { body, headers: { "Content-Type": "application/json" } }),
        })
      );
      // Reported with the path so a failure names the route that leaked.
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    }

    // Nothing was created for, or readable as, the local owner.
    expect(await store.getSessions("local")).toHaveLength(0);
    expect(await store.getSessions("alice")).toHaveLength(1);
  });

  test("two callers do not see each other's sessions", async () => {
    const store = new MemoryStorage();
    const consumer = consumerApp(store);

    const ids: Record<string, string> = {};
    for (const who of ["alice", "bob"]) {
      const res = await as(consumer, who, "/reset", "POST");
      ids[who] = ((await res.json()) as { session_id: string }).session_id;
    }
    expect(ids.alice).not.toBe(ids.bob);

    for (const who of ["alice", "bob"]) {
      const mine = (await (await as(consumer, who, "/sessions")).json()) as { id: string }[];
      expect(mine.map((s) => s.id)).toEqual([ids[who]!]);
    }

    // And naming the other's session id by hand returns nothing of theirs.
    const stolen = await as(consumer, "bob", `/session?session_id=${ids.alice}`);
    expect(await stolen.json()).toMatchObject({ messages: [] });
  });

  test("a turn run by the caller is saved, only to their own session, within limits", async () => {
    const store = new MemoryStorage();
    const opts = { storage: () => store, resolveUser: async (h: Record<string, string | undefined>) => h[USER_HEADER] ?? null };
    const consumer = sessionRoutes(opts);
    const { id } = await store.createSession("alice", {});
    const save = async (who: string, content: string, is_user: boolean) => {
      const body = JSON.stringify({ session_id: id, content, is_user });
      const headers = { [USER_HEADER]: who, "Content-Type": "application/json" };
      return (await consumer.handle(new Request(url("/messages"), { method: "POST", body, headers }))).status;
    };
    const long = "x".repeat(MAX_INPUT_LENGTH + 1);

    expect(await save("alice", "ls", true)).toBe(200);
    expect(await save("alice", long, false)).toBe(200); // a reply may be longer than a command
    expect(await save("alice", long, true)).toBe(413);
    expect(await save("alice", " ", true)).toBe(422);
    expect(await save("bob", "mine now", true)).toBe(404);
    const anonymous = await consumer.handle(
      new Request(url("/messages"), {
        method: "POST",
        body: JSON.stringify({ session_id: id, content: "x", is_user: true }),
        headers: { "Content-Type": "application/json" },
      })
    );
    expect(anonymous.status).toBe(401);

    // createApp() replays stored turns on the host's key, so it must not take them.
    expect(createApp(opts).routes.map((r) => r.path)).not.toContain("/messages");

    const saved = await store.getMessages(id, "alice");
    expect(saved.map((m) => [m.content.length, m.is_user])).toEqual([[2, true], [long.length, false]]);
  });

  test("the session routes reach no disk, SQLite or model SDK", async () => {
    // A consumer runs these on an edge runtime, and must not be able to spend
    // its own key by mounting them. index.ts is the control: it reaches all three.
    const reached = async (entry: string) => {
      const found = new Set<string>();
      const { success } = await Bun.build({
        entrypoints: [join(import.meta.dir, "..", entry)],
        target: "browser",
        throw: false,
        plugins: [{
          name: "trap",
          setup(b) {
            b.onResolve({ filter: /^(node:)?(fs|path|os|net|child_process)(\/|$)|sqlite$|^ai$|^@ai-sdk/ }, ({ path }) => {
              found.add(path);
              return { path, external: true };
            });
          },
        }],
      });
      expect(success).toBe(true); // a build that stopped early finds nothing
      return [...found];
    };
    expect(await reached("sessions.ts")).toEqual([]);
    expect(await reached("index.ts")).toEqual(
      expect.arrayContaining(["fs", "ai", expect.stringMatching(/sqlite$/)])
    );
  });

  test("with no resolver the same anonymous request is served as the local owner", async () => {
    // The contrast that makes the 401 above mean something: an identical
    // request, no injected resolver, answered exactly as it always was.
    const anonymous = await createApp().handle(new Request(url("/sessions")));
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toBeArray();
  });
});
