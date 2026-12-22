const API_BASE = import.meta.env.VITE_API_URL || '';

// This UI talks to a local server on your own machine, so there is no auth.
//
// X-YouSim-Local is not a credential — a header cannot be one when the page
// asking for it is served from the same origin. It is unforgeable by a *third
// party* page, which is the point: setting a custom header makes a request
// non-simple, so a hostile tab cannot send one without a preflight the server
// refuses. The API rejects browser-initiated mutations without it.
function buildHeaders(json = false): Record<string, string> {
  const headers: Record<string, string> = { 'X-YouSim-Local': '1' };
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
}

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

// API client functions
export const api = {
  // Create a new session
  async resetSession(mode?: string): Promise<{ user_id: string; session_id: string }> {
    const params = new URLSearchParams();
    if (mode) params.append('mode', mode);

    const res = await fetch(`${API_BASE}/reset?${params}`, {
      method: 'POST',
      headers: buildHeaders(),
    });

    if (!res.ok) throw await failure(res, 'Failed to reset session');
    return res.json();
  },

  // Send a manual command
  async sendManual(sessionId: string, command: string): Promise<string> {
    const res = await fetch(`${API_BASE}/manual`, {
      method: 'POST',
      headers: buildHeaders(true),
      body: JSON.stringify({ session_id: sessionId, command }),
    });

    if (!res.ok) throw await failure(res, 'Failed to send message');
    return res.text();
  },

  async streamManual(sessionId: string, command: string): Promise<ReadableStreamDefaultReader<string>> {
    return streamRequest(`${API_BASE}/manual`, {
      method: 'POST',
      headers: buildHeaders(true),
      body: JSON.stringify({ session_id: sessionId, command }),
    });
  },

  async sendAuto(sessionId: string): Promise<string> {
    const res = await fetch(`${API_BASE}/auto`, {
      method: 'POST',
      headers: buildHeaders(true),
      body: JSON.stringify({ session_id: sessionId }),
    });

    if (!res.ok) throw await failure(res, 'Failed to send auto command');
    return res.text();
  },

  async streamAuto(sessionId: string): Promise<ReadableStreamDefaultReader<string>> {
    return streamRequest(`${API_BASE}/auto`, {
      method: 'POST',
      headers: buildHeaders(true),
      body: JSON.stringify({ session_id: sessionId }),
    });
  },

  // Get session messages
  async getSession(sessionId?: string): Promise<{ session_id: string; messages: any[] }> {
    const params = sessionId ? `?session_id=${sessionId}` : '';
    const res = await fetch(`${API_BASE}/session${params}`, {
      headers: buildHeaders(),
    });

    if (!res.ok) throw await failure(res, 'Failed to get session');
    return res.json();
  },

  // List all sessions
  async getSessions(mode?: string): Promise<any[]> {
    const params = mode ? `?mode=${mode}` : '';
    const res = await fetch(`${API_BASE}/sessions${params}`, {
      headers: buildHeaders(),
    });

    if (!res.ok) throw await failure(res, 'Failed to get sessions');
    return res.json();
  },

  exportUrl: (sessionId: string) => `${API_BASE}/export/${sessionId}`,

  async updateSessionMetadata(sessionId: string, metadata: Record<string, any>): Promise<{ session_id: string; metadata: Record<string, any> }> {
    const res = await fetch(`${API_BASE}/sessions/${sessionId}/metadata`, {
      method: 'PUT',
      headers: buildHeaders(true),
      body: JSON.stringify(metadata),
    });

    if (!res.ok) throw await failure(res, 'Failed to update session metadata');
    return res.json();
  },
};
