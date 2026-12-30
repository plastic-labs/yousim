const API_BASE = import.meta.env.VITE_API_URL || '';

// This UI talks to a local server on your own machine, so there is no auth.
//
// X-YouSim-Local is not a credential — a header cannot be one when the page
// asking for it is served from the same origin. It is unforgeable by a *third
// party* page, which is the point: setting a custom header makes a request
// non-simple, so a hostile tab cannot send one without a preflight the server
// refuses. The API rejects browser-initiated mutations without it.
const LOCAL_HEADERS = { 'X-YouSim-Local': '1' };

/** The server's own reason when it gave one: that is the part a user can act on. */
async function failure(res: Response, fallback: string): Promise<Error> {
  const body = await res.json().catch(() => null);
  return new Error(body?.error || `${fallback} (status ${res.status})`);
}

async function streamRequest(url: string, options: RequestInit): Promise<ReadableStreamDefaultReader<string>> {
  const res = await fetch(url, options);
  if (!res.ok) throw await failure(res, 'Request failed');

  const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) {
    throw new Error('Response body is not readable');
  }

  return reader;
}

const STREAM_ERROR = '\x1e'; // written by streamReply in src/api

/** Read a streamed reply to its end. Throws with the reason if it was cut short. */
export async function readReply(
  reader: ReadableStreamDefaultReader<string>,
  onChunk: (chunk: string) => void
): Promise<string> {
  let reply = '';
  let failure: string | undefined;
  while (true) {
    const { value, done } = await reader.read().catch(() => {
      throw new Error('Lost the connection to the yousim server.');
    });
    if (done) break;
    if (failure !== undefined) {
      failure += value;
      continue;
    }
    const [text, ...rest] = value.split(STREAM_ERROR);
    if (rest.length) failure = rest.join('');
    if (text) {
      reply += text;
      onChunk(text);
    }
  }
  if (failure !== undefined) throw new Error(failure);
  return reply;
}

/**
 * The page's backend. A host that runs yousim's session routes for many people
 * passes the headers that say who is calling, and replaces the methods that call
 * a model with ones that run in the browser.
 */
export const createApi = (auth: () => Promise<Record<string, string>> = async () => ({})) => {
  const buildHeaders = async (json = false): Promise<Record<string, string>> => ({
    ...LOCAL_HEADERS,
    ...(json && { 'Content-Type': 'application/json' }),
    ...(await auth()),
  });

  return {
    // Create a new session
    async resetSession(mode?: string): Promise<{ user_id: string; session_id: string }> {
      const params = new URLSearchParams();
      if (mode) params.append('mode', mode);

      const res = await fetch(`${API_BASE}/reset?${params}`, {
        method: 'POST',
        headers: await buildHeaders(),
      });

      if (!res.ok) throw await failure(res, 'Failed to reset session');
      return res.json();
    },

    /** Run a command as the visitor. Resolves to the whole reply. */
    async streamManual(sessionId: string, command: string, onChunk: (chunk: string) => void): Promise<string> {
      const reader = await streamRequest(`${API_BASE}/manual`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({ session_id: sessionId, command }),
      });
      return readReply(reader, onChunk);
    },

    /** Have the model write the next command. */
    async streamAuto(sessionId: string, onChunk: (chunk: string) => void): Promise<string> {
      const reader = await streamRequest(`${API_BASE}/auto`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({ session_id: sessionId }),
      });
      return readReply(reader, onChunk);
    },

    // Get session messages
    async getSession(sessionId?: string): Promise<{ session_id: string; messages: any[] }> {
      const params = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
      const res = await fetch(`${API_BASE}/session${params}`, {
        headers: await buildHeaders(),
      });

      if (!res.ok) throw await failure(res, 'Failed to get session');
      return res.json();
    },

    // List all sessions
    async getSessions(mode?: string): Promise<any[]> {
      const params = mode ? `?mode=${encodeURIComponent(mode)}` : '';
      const res = await fetch(`${API_BASE}/sessions${params}`, {
        headers: await buildHeaders(),
      });

      if (!res.ok) throw await failure(res, 'Failed to get sessions');
      return res.json();
    },

    /** One constructor turn. The first message is the identity's name. */
    async construct(sessionId: string, message: string): Promise<string> {
      const res = await fetch(`${API_BASE}/v1/construct`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({ session_id: sessionId, message }),
      });

      if (!res.ok) throw await failure(res, 'Failed to send message');
      return (await res.json()).response;
    },

    /** Write a constructor session up as an identity. */
    async summarize(sessionId: string): Promise<string> {
      const res = await fetch(`${API_BASE}/v1/construct/summary`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({ session_id: sessionId }),
      });

      if (!res.ok) throw await failure(res, 'Failed to write the summary');
      return (await res.json()).summary;
    },

    /** The identity a session holds, if it has one yet. */
    async getSummary(sessionId: string): Promise<string | null> {
      const res = await fetch(`${API_BASE}/v1/construct/${encodeURIComponent(sessionId)}`, { headers: await buildHeaders() });

      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, 'Failed to get the identity');
      return (await res.json()).summary;
    },

    async saveSummary(sessionId: string, summary: string): Promise<void> {
      const res = await fetch(`${API_BASE}/summary`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({ session_id: sessionId, summary }),
      });

      if (!res.ok) throw await failure(res, 'Failed to save the identity');
    },

    /** One chat turn, with the identity saved on `identityId`. */
    async chat(sessionId: string, identityId: string, command: string): Promise<string> {
      const res = await fetch(`${API_BASE}/chat`, {
        method: 'POST',
        headers: await buildHeaders(true),
        body: JSON.stringify({
          session_id: sessionId,
          original_session_id: identityId,
          command,
          summary_id: '',
          summary_message_id: '',
        }),
      });

      if (!res.ok) throw await failure(res, 'Failed to send message');
      return res.text();
    },

    /** Show the server's model, or switch it. */
    async model(id?: string): Promise<string> {
      const res = await fetch(
        `${API_BASE}/api/model`,
        id
          ? { method: 'POST', headers: await buildHeaders(true), body: JSON.stringify({ model: id }) }
          : { headers: await buildHeaders() }
      );

      // A server that keeps the choice to itself has no such address, and may answer with a page.
      if (res.status === 404 || res.headers.get('content-type')?.includes('html')) {
        throw new Error('This server does not let you choose the model.');
      }
      if (!res.ok) throw await failure(res, 'Failed to reach the model setting');
      return res.text();
    },

    async updateSessionMetadata(sessionId: string, metadata: Record<string, any>): Promise<{ session_id: string; metadata: Record<string, any> }> {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/metadata`, {
        method: 'PUT',
        headers: await buildHeaders(true),
        body: JSON.stringify(metadata),
      });

      if (!res.ok) throw await failure(res, 'Failed to update session metadata');
      return res.json();
    },
  };
};

export type Api = ReturnType<typeof createApi>;

export const api = createApi();
