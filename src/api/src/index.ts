import { t } from "elysia";
import { node } from "@elysiajs/node";
import { connect } from "net";
import path from "path";
import { existsSync, readFileSync } from "fs";
import {
  Message,
  GaslitClaude,
  Simulator,
  Constructor,
  Summary,
  Identity,
  INITIAL_PROMPT,
  INITIAL_RESPONSE,
  SqliteStorage,
  useConnectedAccount,
  checkModelId,
  describeModel,
  resolveDbPath,
  resolveModel,
  resolveProvider,
} from "@yousim/core";
import type { AppOptions } from "@yousim/core/contract";
import { hostOf, knownHost, refuse, sharedRoutes } from "./sessions";
import { detectDone } from "./detect-done";
import { embedded } from "./embedded";
import { formatIdentityMd, formatSoulMd } from "./formatters";

// --- Storage ---
//
// This server is a single-user local instance: it runs on your machine
// against your own data, so there is no auth and one owner. A hosted
// deployment implements its own auth and storage instead.

const LOCAL_USER = "local";

let _storage: SqliteStorage | null = null;
function getStorage(): SqliteStorage {
  if (!_storage) {
    _storage = new SqliteStorage();
  }
  return _storage;
}

/** Release the local database. Windows refuses to delete a file that is open. */
export function closeStorage() {
  _storage?.close();
  _storage = null;
}

// The built frontend. A standalone binary carries it inside itself. Otherwise it
// is on disk: next to the bundle's own dist/ in the published package, and where
// Vite left it when this file runs as source. Which one is decided by where this
// file is, never by what happens to exist: from an installed bundle
// `../../web/dist` is someone else's package, and it would be served as our page.
//
// `import.meta.dirname`, not Bun's `import.meta.dir`: the standard spelling,
// and both runtimes implement it.
const publicDir = path.resolve(
  import.meta.dirname,
  path.basename(import.meta.dirname) === "dist" ? "../public" : "../../web/dist"
);

const DEFAULT_PORT = 3000;

/** One file of the frontend, or null when there is no such file. */
function webFile(name: string): Uint8Array<ArrayBuffer> | null {
  if (embedded) return embedded[name] ? new Uint8Array(Buffer.from(embedded[name], "base64")) : null;
  const file = path.join(publicDir, name);
  return existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
}

/**
 * Content types for what Vite actually emits, and nothing else.
 *
 * Deliberately not a full MIME database: the only files under `assets/` are
 * this app's own build output. An unknown extension gets a type that no
 * browser will execute, which is the safe direction to be wrong in.
 */
const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const contentTypeFor = (name: string) =>
  CONTENT_TYPES[path.extname(name).toLowerCase()] ?? "application/octet-stream";

// Types for request bodies
interface ManualRequest {
  session_id: string;
  command: string;
}

interface ChatRequest extends ManualRequest {
  original_session_id: string;
  summary_id: string;
  summary_message_id: string;
  prompt?: Array<Record<string, any>>;
}

/**
 * Where /chat keeps the prompt it built. Not the old `identity_prompt`: clients
 * could write that one, and half of a prompt is model output nobody can verify,
 * so a value already stored there cannot be trusted.
 */
const PROMPT_KEY = "built_prompt";

/** Whether a stored prompt belongs to this summary, which may have changed since. */
function isPromptFor(summary: string, stored: unknown): stored is Message[] {
  if (!Array.isArray(stored)) return false;
  const expected = new Identity(summary, "").getPrompt();
  return (
    stored.length === expected.length &&
    stored.every((m, i) => m?.role === expected[i]!.role && typeof m.content === "string") &&
    // The first three messages are fixed text around the summary.
    [0, 1, 2].every((i) => stored[i].content === expected[i]!.content)
  );
}

/** ASCII record separator: what follows it in a reply is why the reply stopped. */
const STREAM_ERROR = "\x1e"; // read by src/web/src/api.ts

/**
 * Stream an agent's reply as plain text.
 *
 * The first chunk is awaited before responding. Nearly every failure (no key,
 * expired key, retired model, rate limit) happens before it, and once a 200 has
 * gone out the status can no longer say so. Rejecting here lets the route answer
 * with a real error.
 *
 * A failure after that is written into the text, behind STREAM_ERROR. Aborting
 * instead would lose the reason, and under Bun an aborted stream reaches the
 * client as a complete one.
 */
async function streamReply(
  chunks: AsyncGenerator<string>,
  signal: AbortSignal,
  onComplete?: (text: string) => Promise<unknown>
): Promise<Response> {
  let next = await chunks.next();
  let text = "";
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
    async start(controller) {
      try {
        while (!next.done) {
          if (cancelled) return void (await chunks.return(undefined)); // stops the model call
          const chunk = next.value.split(STREAM_ERROR).join(""); // ours alone
          text += chunk;
          controller.enqueue(chunk);
          next = await chunks.next();
        }
        await onComplete?.(text);
        if (!cancelled) controller.close();
      } catch (error) {
        if (error !== signal.reason) console.error("Error in stream:", error);
        if (cancelled) return; // nobody left to tell
        if (signal.aborted) return controller.error(error);
        const reason = error instanceof Error ? error.message : String(error);
        controller.enqueue(`${STREAM_ERROR}${reason}`);
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/plain" } });
}

/** A request the client gave up on ends in an error too, but not one to report. */
function logFailure(where: string, error: unknown, request: Request) {
  if (error !== request.signal.reason) console.error(`Error in ${where}:`, error);
}

/**
 * Feature-detected, never a build flag: one artifact is run by both runtimes.
 */
const IS_BUN = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/**
 * Build the app.
 *
 * With no arguments this is the local single-user server and nothing about it
 * has changed: one hardcoded owner, one SQLite file, no auth. `opts` exists so
 * a downstream consumer serving the same routes for many callers can reuse
 * them rather than reimplement them — the routes are the product, the identity
 * and the store are the deployment.
 *
 * The two seams are deliberately the only two. Anything else a consumer needs
 * is a sign the split is in the wrong place, not a third option.
 */
export const createApp = (opts?: AppOptions) => {
  // The adapter is chosen at runtime, and it has to be.
  //
  // Elysia's default is `Bun.serve`, which does not exist under Node. The
  // obvious simplification is to use `@elysiajs/node` everywhere — it is built
  // on `node:http`, which Bun also implements — and that is what this did.
  // From a source checkout it works on both.
  //
  // It does not survive bundling. `bun build --target node` freezes srvx and
  // crossws onto their Node branches, and the resulting artifact run under Bun
  // dies at startup with "[crossws] Using Node.js adapter in an incompatible
  // environment" — before serving anything. Same shape as the SQLite binding:
  // a build-time decision baked into a file that then runs on the other
  // runtime. Feature-detect instead, because the artifact outlives the build.
  //
  // Importing `@elysiajs/node` under Bun is harmless; only *using* it as the
  // adapter is not. So the import stays static and the bundle keeps its
  // zero-dependency manifest.
  const app = sharedRoutes(
    {
      storage: opts?.storage ?? (() => getStorage()),
      resolveUser: opts?.resolveUser ?? (async () => LOCAL_USER),
    },
    IS_BUN ? undefined : node()
  )
    .onRequest(({ request }) => {
      // DNS rebinding: a hostile domain re-pointed at 127.0.0.1 is same-origin to
      // the browser, so CORS never applies and its page could read every session.
      // Whatever the bind address: a container listens on 0.0.0.0 and is still
      // opened as localhost. A consumer's own hostnames are its own business.
      if (!opts && !knownHost(hostOf(request))) {
        return refuse(403, "Unrecognised Host header. List the name in YOUSIM_ALLOWED_HOSTS to allow it.");
      }
    })
    // Not "Bun/Elysia version" any more: this server runs on Node as well,
    // and a health endpoint that names the wrong runtime is a small lie in the
    // one place people look when they are already confused.
    .get("/api/health", () => "YouSim API - Elysia")
    .get("/api/mode", () => ({ auth: "local" as const }))
    .post("/manual", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, command } = body as ManualRequest;

      try {
        // Get session messages
        const messages = await storage.getMessages(session_id, userId);

        // Store user message
        await storage.insertMessage(session_id, userId, command, true);

        // Resolve session metadata (name)
        const session = await storage.getSession(session_id, userId);
        const name = session?.metadata?.name || "";

        // Convert messages to simulator history
        const simulatorHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "user" : "assistant" as const,
          content: msg.content,
        }));

        // No reply yet, rather than no messages: a first attempt that failed has
        // already stored its command, and the retry still needs the opening.
        if (!simulatorHistory.some((m) => m.role === "assistant")) {
          simulatorHistory.unshift(
            { role: "user", content: INITIAL_PROMPT },
            { role: "assistant", content: INITIAL_RESPONSE }
          );
        }

        const simulator = new Simulator({
          name,
          history: [...simulatorHistory, { role: "user", content: command }],
        });

        return await streamReply(simulator.stream({ abortSignal: request.signal }), request.signal, (text) =>
          storage.insertMessage(session_id, userId, text, false)
        );
      } catch (error: any) {
        logFailure("simulation", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        command: t.String(),
      }),
    })
    .post("/auto", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = body as { session_id: string };

      try {
        const messages = await storage.getMessages(session_id, userId);

        // Convert to gaslit history (roles swapped)
        const gaslitHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "assistant" : "user" as const,
          content: msg.content,
        }));

        const session = await storage.getSession(session_id, userId);
        const name = session?.metadata?.name || "";
        const insights = session?.metadata?.insights || "";

        const gaslitClaude = new GaslitClaude({
          name,
          insights,
          history: gaslitHistory,
        });

        return await streamReply(gaslitClaude.stream({ abortSignal: request.signal }), request.signal);
      } catch (error: any) {
        logFailure("auto", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
      }),
    })
    .post("/constructor", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, command } = body as ManualRequest;

      try {
        const messages = await storage.getMessages(session_id, userId);

        const constructorHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "user" : "assistant" as const,
          content: msg.content,
        }));

        const constructor = new Constructor({ history: constructorHistory });
        constructor.history.push({ role: "user", content: command });

        let constructorResponse = "";
        for await (const chunk of constructor.stream({ abortSignal: request.signal })) {
          constructorResponse += chunk;
        }

        // Store user message
        await storage.insertMessage(session_id, userId, command, true);

        // Store constructor response
        await storage.insertMessage(session_id, userId, constructorResponse, false);

        // Generate and store summary
        const summaryAgent = new Summary({
          history: [
            ...constructorHistory,
            { role: "user", content: command },
            { role: "assistant", content: constructorResponse },
          ],
        });

        const summaryText = await summaryAgent.generate({ abortSignal: request.signal });
        await storage.insertSummary(session_id, userId, summaryText);

        return new Response(constructorResponse, {
          headers: {
            "Content-Type": "text/plain",
            "Transfer-Encoding": "chunked",
          },
        });
      } catch (error: any) {
        logFailure("constructor", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        command: t.String(),
      }),
    })
    // POST because it makes paid model calls. As a GET it was outside the guard
    // above, so any page the user had open could spend their credit.
    .post("/identity", async ({ query, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = query as { session_id: string };

      try {
        const summary = await storage.getLatestSummary(session_id, userId);

        if (!summary) {
          set.status = 404;
          return { error: "Summary not found" };
        }

        const identity = new Identity(summary.content, "");
        await identity.initialize({ abortSignal: request.signal });
        const prompt = identity.getPrompt();

        return prompt;
      } catch (error: any) {
        logFailure("identity", error, request);
        set.status = 500;
        return { error: error.message };
      }
    })
    .post("/chat", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const {
        session_id,
        command,
        original_session_id,
        summary_id,
        summary_message_id,
        prompt,
      } = body as ChatRequest;

      try {
        const summary = await storage.getLatestSummary(original_session_id, userId);

        if (!summary) {
          set.status = 404;
          return { error: "Summary not found" };
        }

        const session = await storage.getSession(session_id, userId);
        if (!session) {
          set.status = 400;
          return { error: "Invalid chat session" };
        }

        const cached = session.metadata?.[PROMPT_KEY];
        const identityPrompt = prompt ?? (isPromptFor(summary.content, cached) ? cached : undefined);

        const messages = await storage.getMessages(session_id, userId);

        const chatHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "user" : "assistant" as const,
          content: msg.content,
        }));

        const identity = new Identity(summary.content, command, identityPrompt as any);
        identity.history = chatHistory;

        if (!identityPrompt) {
          await identity.initialize({ abortSignal: request.signal });
        }

        let responseText = "";
        for await (const chunk of identity.stream({ abortSignal: request.signal })) {
          responseText += chunk;
        }

        // Store messages
        await storage.insertMessage(session_id, userId, command, true);
        await storage.insertMessage(session_id, userId, responseText, false);

        // Only a prompt built here is kept: one the caller sent speaks for that
        // request, and storing it would make every later one trust it.
        if (!identityPrompt) {
          await storage.updateSessionMetadata(session_id, userId, {
            ...session.metadata,
            [PROMPT_KEY]: identity.getPrompt(),
            constructor_session_id: original_session_id,
            summary_id: summary_id,
          });
        }

        return new Response(responseText, {
          headers: {
            "Content-Type": "text/plain",
            "Transfer-Encoding": "chunked",
          },
        });
      } catch (error: any) {
        logFailure("chat", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        command: t.String(),
        original_session_id: t.String(),
        summary_id: t.String(),
        summary_message_id: t.String(),
        prompt: t.Optional(
          t.Array(
            t.Object({
              role: t.String(),
              content: t.String(),
            })
          )
        ),
      }),
    })
    // ─── v1/construct API ─────────────────────────────────────────────────
    .post("/v1/construct", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, message } = body as { session_id?: string; message: string };

      try {
        let sid = session_id;

        // Create a new constructor session if none provided
        if (!sid) {
          const session = await storage.createSession(userId, { mode: "constructor" });
          sid = session.id;
        }

        const messages = await storage.getMessages(sid, userId);

        const constructorHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "user" : ("assistant" as const),
          content: msg.content,
        }));

        const constructor = new Constructor({ history: constructorHistory });
        constructor.history.push({ role: "user", content: message });

        let constructorResponse = "";
        for await (const chunk of constructor.stream({ abortSignal: request.signal })) {
          constructorResponse += chunk;
        }

        await storage.insertMessage(sid, userId, message, true);
        await storage.insertMessage(sid, userId, constructorResponse, false);

        // Check if done
        const turnCount = Math.floor((messages.length + 2) / 2); // user+assistant pairs
        const done = detectDone(constructorResponse, turnCount);

        return {
          session_id: sid,
          response: constructorResponse,
          turn: turnCount,
          done,
        };
      } catch (error: any) {
        logFailure("v1/construct", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.Optional(t.String()),
        message: t.String(),
      }),
    })
    .post("/v1/construct/summary", async ({ body, userId, request, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, name } = body as { session_id: string; name?: string };

      try {
        const messages = await storage.getMessages(session_id, userId);

        if (messages.length === 0) {
          set.status = 400;
          return { error: "No messages in session" };
        }

        const constructorHistory: Message[] = messages.map((msg) => ({
          role: msg.is_user ? "user" : ("assistant" as const),
          content: msg.content,
        }));

        const summaryAgent = new Summary({ history: constructorHistory });
        const summaryText = await summaryAgent.generate({ abortSignal: request.signal });

        await storage.insertSummary(session_id, userId, summaryText);

        const identityName = name || "unnamed";
        const identityMd = formatIdentityMd(identityName, summaryText);
        const soulMd = formatSoulMd(summaryText);

        return {
          session_id,
          summary: summaryText,
          identity_md: identityMd,
          soul_md: soulMd,
        };
      } catch (error: any) {
        logFailure("v1/construct/summary", error, request);
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        name: t.Optional(t.String()),
      }),
    })
    .get("/v1/construct/:id", async ({ params, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { id } = params;

      try {
        const session = await storage.getSession(id, userId);
        if (!session) {
          set.status = 404;
          return { error: "Session not found" };
        }

        const messages = await storage.getMessages(id, userId);
        const summary = await storage.getLatestSummary(id, userId);

        return {
          session_id: id,
          messages: messages.map((msg) => ({
            role: msg.is_user ? "user" : "assistant",
            content: msg.content,
          })),
          turn: Math.floor(messages.length / 2),
          summary: summary?.content || null,
          metadata: session.metadata,
        };
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    // Serve the built frontend's hashed assets.
    //
    // The content type is set here because a module script without a JavaScript
    // one is refused by the browser: a blank page behind nothing but 200s.
    //
    // The filename guard is the point of doing this by hand. Vite emits
    // `index-<hash>.js`; anything with a slash or a dot-dot is not that, and
    // must not become a path join.
    .get("/assets/:file", ({ params, set }) => {
      const name = params.file;
      if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) {
        set.status = 404;
        return "Not found";
      }
      const file = webFile(`assets/${name}`);
      if (!file) {
        set.status = 404;
        return "Not found";
      }
      set.headers["content-type"] = contentTypeFor(name);
      return new Response(file, {
        headers: { "Content-Type": contentTypeFor(name) },
      });
    })
    // SPA fallback - serve index.html for all unmatched routes
    .get("/*", ({ status }) => {
      const page = webFile("index.html");
      if (!page) return status(404, "Not found"); // a host without a built page

      // `readFileSync` rather than `Bun.file`. A `BunFile` is a Bun-only lazy
      // handle that only the Bun adapter knows how to unwrap; under the Node
      // adapter it would serialize as an empty object and the UI would load a
      // blank page. index.html is a few KB, so reading it costs nothing worth
      // measuring.
      return new Response(page, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });

  return app;
};

/**
 * The routes plus `model`, which belongs to this machine's owner alone. Not in
 * createApp(): a consumer's callers must not choose what model it pays for.
 */
export const localServer = () =>
  createApp()
    .get("/api/model", () => describeModel(resolveProvider(), resolveModel()))
    .post("/api/model", ({ body, set }) => {
      const model = body.model.trim();
      const check =
        /\s/.test(model) || model.length > 200
          ? { ok: false as const, reason: "That is not a model id." }
          : checkModelId(resolveProvider(), model);
      if (!check.ok) {
        set.status = 400;
        return { error: check.reason };
      }
      process.env.MODEL = model; // read on every call, and gone when this process ends
      return `model: ${model} (until yousim server restarts)`;
    }, {
      body: t.Object({ model: t.String({ pattern: "\\S" }) }),
    });

/**
 * The usual port, or 0 (any free one) when something else has it. Asked by
 * connecting: macOS lets us bind 127.0.0.1 over a program that listens on every
 * address, which would put our page where theirs was.
 */
const usualPortOrFree = () =>
  new Promise<number>((resolve) => {
    const probe = connect(DEFAULT_PORT, "127.0.0.1");
    probe.once("connect", () => (probe.destroy(), resolve(0)));
    probe.once("error", () => resolve(DEFAULT_PORT));
  });

/**
 * Start the server and resolve its address once it is up.
 *
 * `anyPort` moves to a free port when nobody chose one and the usual one is
 * taken: right for a person opening a page, wrong for a script that was told 3000.
 */
export const startServer = async ({ anyPort = false } = {}) => {
  // Checked first, because Elysia reports any listen failure as "Is port N in
  // use?", which sends you chasing a port conflict that doesn't exist.
  if (!webFile("index.html")) {
    throw new Error(
      `Frontend assets not found. Looked in:\n  ${publicDir}\n` +
        `Run \`bun run build\` in src/web, or use the CLI instead.`
    );
  }

  // Here rather than in createApp(): a downstream consumer reusing the routes
  // must not pick up whatever account is connected on the machine it runs on.
  useConnectedAccount();

  const app = localServer();
  // Loopback unless asked otherwise. There is no auth here by design, so a
  // wildcard bind would put every session on this machine within reach of
  // anyone on the same network. A container is the one case that genuinely
  // needs 0.0.0.0, since a published port cannot reach loopback inside it.
  //
  // The key must be `hostname`. The adapter's own option is `host`, but it is
  // reached through srvx, which translates `hostname` -> `host` and *drops* an
  // unrecognised `host` — leaving the bind wide open on 0.0.0.0. Verified in
  // both directions; do not "simplify" this to `host`.
  const hostname = process.env.HOST || "127.0.0.1";
  const port = process.env.PORT
    ? Number(process.env.PORT)
    : anyPort
      ? await usualPortOrFree()
      : DEFAULT_PORT;

  const url = await new Promise<string>((resolve, reject) => {
    app.listen({ port, hostname }, (server) => {
      // Two adapters, two ways to learn what was actually bound.
      //
      // srvx (the Node adapter) exposes `raw`, and the address is only knowable
      // after `ready()` — with PORT=0 the reported port is the requested 0
      // until then. Bun's native server has no `raw` and is already listening,
      // so its `url`/`hostname`/`port` are live by the time the callback runs.
      //
      // Reported rather than echoed back from `hostname` above, so the line
      // printed below is evidence of what was bound instead of a restatement
      // of what was asked for.
      const s = server as unknown as {
        raw?: { ready?: () => Promise<unknown>; url?: string };
        url?: string | URL;
        hostname?: string;
        port?: number;
      };
      if (s.raw) {
        Promise.resolve(s.raw.ready?.()).then(
          () => (s.raw?.url ? resolve(s.raw.url) : reject(new Error("server reported no address"))),
          reject
        );
        return;
      }
      const direct = s.url
        ? String(s.url)
        : s.hostname && s.port
          ? `http://${s.hostname}:${s.port}/`
          : null;
      direct ? resolve(direct) : reject(new Error("server reported no address"));
    });
  });

  console.log(`YouSim API is running at ${url}`);
  console.log(`Storage: ${resolveDbPath()}`);
  return url;
};

if (import.meta.main) {
  await startServer();
}
