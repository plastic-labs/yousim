import { Elysia, t } from "elysia";
import type { ElysiaAdapter } from "elysia/adapter";
import { cors } from "@elysiajs/cors";
import type { AppOptions } from "@yousim/core/contract";
import { tooLong } from "@yousim/core/limits";

/*
 * The request checks and the routes that only read and write sessions.
 *
 * Nothing here may reach a disk, SQLite or a model, so that a consumer can run
 * it on an edge runtime and cannot spend its own key by mounting it.
 */

/**
 * Origins allowed to call this server.
 *
 * `cors()` with no options reflects back whatever Origin the caller sends and
 * pairs it with Allow-Credentials. On a server where every request is already
 * the local owner, that means any page the user happens to have open can read
 * their sessions, delete them, and spend their model credit. The built frontend
 * is served from this same origin and needs no allowance at all.
 *
 * Being local is not enough: any other program's page on another localhost port
 * is local too. So the origin must be this server's own address, or the one
 * `bun run dev` names in YOUSIM_DEV_ORIGIN, where Vite serves the frontend from a
 * second port. And the address must be a known one: a hostile domain re-pointed
 * at 127.0.0.1 matches its own Host header.
 */
function allowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  // `globalThis.process?.`: an edge runtime may have none, and throwing here answers 200.
  if (origin === globalThis.process?.env.YOUSIM_DEV_ORIGIN) return true;
  const host = hostOf(request);
  return knownHost(host) && (origin === `http://${host}` || origin === `https://${host}`);
}

export const hostOf = (request: Request) =>
  (request.headers.get("host") ?? new URL(request.url).host).toLowerCase();

/** Localhost or a bare IP address, neither of which DNS can re-point, or a listed name. */
export function knownHost(host: string): boolean {
  if (/^(localhost|[\d.]+|\[[\da-f:.]+\])(:\d+)?$/.test(host)) return true;
  const name = (h: string) => h.trim().toLowerCase().replace(/:\d+$/, "");
  const listed = (globalThis.process?.env.YOUSIM_ALLOWED_HOSTS ?? "").split(",").map(name).filter(Boolean);
  return listed.includes(name(host));
}

/**
 * Requests that change something, and therefore need more than CORS.
 *
 * CORS governs who may *read* a response, not who may cause an effect: by the
 * time it withholds the body the handler has already run. `POST /reset` takes
 * no body, which made it a CORS *simple* request — no preflight, the browser
 * sent it, the session was deleted, and the attacking page was merely denied
 * the reply it never wanted. Every mutating route has that shape, so the check
 * is a single hook rather than a per-handler one.
 *
 * Two locks, because either alone fails open somewhere:
 *
 * - A foreign `Origin` is refused outright, on the request itself.
 * - A browser-initiated mutation must carry `X-YouSim-Local`, which no
 *   *simple* request can set. That turns every such request into a preflighted
 *   one, so the origin decision happens before a handler runs at all, and it
 *   still holds if the origin check is ever widened or a lookalike slips it.
 *
 * "Browser-initiated" is `Origin` or `Sec-Fetch-Site` being present; both are
 * forbidden header names, so page script cannot forge or suppress either. A
 * caller with neither is not a page in a tab — it is curl, the CLI, or a
 * `/v1/construct` consumer, none of which a hostile web page can impersonate,
 * and all of which would break under a blanket header requirement.
 */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOCAL_CLIENT_HEADER = "x-yousim-local"; // sent by src/web/src/api.ts

/**
 * Largest request body. The biggest real one is a /chat `prompt`: seven messages
 * plus a command at MAX_INPUT_LENGTH, about 770 KB if every character is 3 bytes.
 */
const MAX_BODY_BYTES = 1024 * 1024;

export const refuse = (status: number, reason: string) =>
  new Response(JSON.stringify({ error: reason }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Why a request's text cannot be sent on, or undefined when it can.
 *
 * Checked by field name in one hook rather than per handler, so a new route
 * that takes a `message` or a `name` is covered without remembering to be.
 */
function overLimit(fields: Record<string, unknown>): string | undefined {
  const { name, command, message, insights, summary, prompt, content, is_user } = fields;
  const inputs = [command, message, insights, summary];
  if (is_user) inputs.push(content); // a model's reply has only the body limit
  if (Array.isArray(prompt)) inputs.push(...prompt.map((m) => m?.content));

  // Not every route has a body schema, so a value may not be a string. It is
  // measured anyway: an array would reach the prompt just the same.
  const measure = (v: unknown) => (typeof v === "string" ? v : (JSON.stringify(v) ?? ""));
  const nameProblem = tooLong("name", measure(name));
  if (nameProblem) return nameProblem;
  for (const input of inputs) {
    const problem = tooLong("input", measure(input));
    if (problem) return problem;
  }
}

/**
 * Session metadata a client may write. The rest is the server's own, above all
 * PROMPT_KEY, which /chat sends to the model as instructions.
 */
const WRITABLE_METADATA = ["name", "insights", "mode"];

/** Both options are required: only createApp() may default to the local owner. */
export const sharedRoutes = (opts: Required<AppOptions>, adapter?: ElysiaAdapter) =>
  new Elysia(adapter ? { adapter } : {})
    .use(cors({ origin: allowedOrigin }))
    .onRequest(({ request }) => {
      // Node's adapter starts watching for a client that leaves only when this is
      // first read, so one that left during a slow storage call went unnoticed.
      void request.signal;
      // By declared length, before any of it is read. Checked here because only
      // Bun has a server option for it, and Node runs this too. A chunked body
      // declares none, and nothing that calls this server needs to send one.
      if (request.headers.has("transfer-encoding")) {
        return refuse(411, "Request body must declare its length");
      }
      // Not `>`: Bun joins a repeated header into "5, 5", which is NaN.
      if (!(Number(request.headers.get("content-length")) <= MAX_BODY_BYTES)) {
        return refuse(413, `Request body is over the limit of ${MAX_BODY_BYTES} bytes`);
      }

      if (!MUTATING_METHODS.has(request.method)) return;

      const origin = request.headers.get("origin");
      if (origin !== null && !allowedOrigin(request)) {
        return refuse(403, "Cross-origin request refused");
      }
      const fromBrowser = origin !== null || request.headers.has("sec-fetch-site");
      if (fromBrowser && !request.headers.has(LOCAL_CLIENT_HEADER)) {
        return refuse(403, "Missing X-YouSim-Local header");
      }
    })
    // Who is calling, and where their data lives.
    //
    // The `if (!userId)` guard on every handler below is real, not leftover: it
    // is how a consumer's resolver turns a request away. It cannot fire in the
    // local server, where this is a constant. With a resolver injected it can, and a `null` answer is answered 401 — never by falling
    // back to LOCAL_USER, which in a multi-caller deployment would hand one
    // tenant another's sessions. `userId` is typed `string | null` precisely so
    // that a handler which forgets the guard fails to compile: every storage
    // method wants a `string`.
    //
    // The health, mode and static routes have no guard and keep answering
    // unauthenticated, which is what lets a consumer serve a login page at all.
    .derive(async ({ request }) => {
      // `DOM.Iterable` is not in this project's `lib`, so `Headers` has no
      // iterator here. `forEach` is on the plain `DOM` shape and on both
      // runtimes' real implementations.
      const headers: Record<string, string | undefined> = {};
      request.headers.forEach((v, k) => (headers[k] = v));
      const userId = await opts.resolveUser(headers);
      const auth = request.headers.get("authorization");
      return {
        userId,
        storage: opts.storage({ token: auth?.replace(/^Bearer\s+/i, "") ?? null }),
      };
    })
    .onBeforeHandle(({ body, query, set }) => {
      const problem = overLimit({ ...query, ...(body as object | undefined) });
      if (problem) {
        set.status = 413;
        return { error: problem };
      }
    })
    .get("/summary", async ({ query, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = query as { session_id: string };

      try {
        const data = await storage.getSummaries(session_id, userId);
        return data;
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    // An identity brought from elsewhere, such as the CLI's constructor. /chat
    // treats it like one written here.
    .post("/summary", async ({ body, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, summary } = body as { session_id: string; summary: string };

      try {
        if (!(await storage.getSession(session_id, userId))) {
          set.status = 404;
          return { error: "Session not found" };
        }
        return await storage.insertSummary(session_id, userId, summary);
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        summary: t.String({ pattern: "\\S" }),
      }),
    })
    .post("/reset", async ({ query, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, mode } = query as { session_id?: string; mode?: string };

      try {
        if (session_id) {
          await storage.deleteSession(session_id, userId);
        }

        const metadata = mode ? { mode } : {};
        const data = await storage.createSession(userId, metadata);

        return {
          user_id: userId,
          session_id: data.id,
        };
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    .get("/session", async ({ query, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = query as { session_id?: string };

      try {
        let resolved_session_id = session_id;

        if (!resolved_session_id) {
          const sessions = await storage.getSessions(userId);
          if (sessions.length === 0) {
            set.status = 404;
            return { error: "No sessions found" };
          }
          resolved_session_id = sessions[0].id;
        }

        const messages = await storage.getMessages(resolved_session_id, userId);

        return {
          session_id: resolved_session_id,
          messages: messages.map((msg) => ({
            id: msg.id,
            content: msg.content,
            created_at: msg.created_at,
            is_user: msg.is_user,
          })),
        };
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    .get("/sessions", async ({ query, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { mode } = query as { mode?: string };

      try {
        const sessions = await storage.getSessions(userId, mode);
        return sessions;
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    .put("/sessions/:session_id/metadata", async ({ params, body, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = params;
      const fields = Object.entries((body ?? {}) as Record<string, unknown>);
      const refused = fields.filter(([k, v]) => !WRITABLE_METADATA.includes(k) || typeof v !== "string");
      if (refused.length) {
        set.status = 400;
        return {
          error:
            `Cannot set ${refused.map(([k]) => k).join(", ")}. ` +
            `Only ${WRITABLE_METADATA.join(", ")} can be set, and only to text.`,
        };
      }

      try {
        const session = await storage.getSession(session_id, userId);
        if (!session) {
          set.status = 404;
          return { error: "Session not found" };
        }
        // Merged, not replaced: naming a session must not drop its mode.
        const data = await storage.updateSessionMetadata(session_id, userId, {
          ...session.metadata,
          ...Object.fromEntries(fields),
        });
        return {
          session_id: data.id,
          metadata: data.metadata,
        };
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    })
    .get("/export/:session_id", async ({ params, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id } = params;

      try {
        const messages = await storage.getMessages(session_id, userId);

        const formatted_messages = messages.map((msg) => ({
          role: msg.is_user ? "user" : "assistant",
          content: msg.content,
        }));

        return new Response(JSON.stringify(formatted_messages, null, 2), {
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition": `attachment; filename="yousim_conversation_${session_id.replace(/[^\w-]/g, "_")}.json"`,
          },
        });
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    });

/**
 * The shared routes plus saving a turn whose model call the caller made with
 * their own key. Not in createApp(): its model routes replay stored turns, so a
 * caller could store large or forged replies for the host's key to pay for.
 */
export const sessionRoutes = (opts: Required<AppOptions>, adapter?: ElysiaAdapter) =>
  sharedRoutes(opts, adapter)
    .post("/messages", async ({ body, userId, set, storage }) => {
      if (!userId) {
        set.status = 401;
        return { error: "Unauthorized" };
      }

      const { session_id, content, is_user } = body;

      try {
        if (!(await storage.getSession(session_id, userId))) {
          set.status = 404;
          return { error: "Session not found" };
        }
        return await storage.insertMessage(session_id, userId, content, is_user);
      } catch (error: any) {
        set.status = 500;
        return { error: error.message };
      }
    }, {
      body: t.Object({
        session_id: t.String(),
        content: t.String({ pattern: "\\S" }),
        is_user: t.Boolean(),
      }),
    });
