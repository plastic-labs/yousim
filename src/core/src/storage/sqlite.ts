// Resolved per runtime: "bun" -> bun:sqlite, "node"/"default" -> node:sqlite.
// Imported through the package name rather than by relative path because a
// relative import bypasses `exports` entirely and would pin one binding.
// See ./driver.ts for the whole story; nothing below branches on the runtime.
import { SqliteDatabase, SQLITE_DRIVER } from "@yousim/core/storage/driver";
import type { SqliteDatabase as SqliteDatabaseHandle, SqliteStatement } from "./driver";
import fs from "fs";
import path from "path";
import { dataHome } from "../config";
import type { Storage, StoredSession, StoredMessage, StoredSummary } from "../storage";

/** Current schema version, tracked in `PRAGMA user_version`. */
export const SCHEMA_VERSION = 1;

/**
 * Where the database lives:
 *   1. an explicit path
 *   2. $YOUSIM_DB   — useful for tests and separate profiles
 *   3. dataHome()   — the shared resolver, so paths can't disagree
 */
export function resolveDbPath(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.YOUSIM_DB) return process.env.YOUSIM_DB;
  return path.join(dataHome(), "yousim.db");
}

/**
 * SQLite storage on whichever built-in binding the runtime has — `bun:sqlite`
 * under Bun, `node:sqlite` under Node. Both are built in, so this still costs
 * zero npm dependencies, which is what keeps `npx yousim` a single download.
 *
 * Platform-only either way: never import this from the contract surface,
 * which has to stay usable in a browser and on an edge runtime.
 */
export class SqliteStorage implements Storage {
  private db: SqliteDatabaseHandle;
  /** One per SQL text, kept so close() can release them. */
  private statements = new Map<string, SqliteStatement>();
  readonly path: string;

  /**
   * The SQLite binding backing this store, e.g. "node:sqlite".
   *
   * Reported, never branched on. It exists so `yousim config` can say which
   * runtime is actually in use, and so a test can prove the conditional
   * `exports` really did select per runtime rather than merely that the code
   * ran — the two are indistinguishable from the outside without this.
   */
  readonly driver = SQLITE_DRIVER;

  constructor(dbPath?: string) {
    this.path = resolveDbPath(dbPath);
    const dir = path.dirname(this.path);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.db = new SqliteDatabase(this.path);
    // Conversations are private. The 0700 directory already covers this on a
    // single-user machine, but the file's own mode is what survives someone
    // widening the directory, copying it, or a differing umask.
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.chmodSync(this.path + suffix, 0o600);
      } catch {
        // -wal/-shm may not exist yet; the main file is created by the open above
      }
    }
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.migrate();
    } catch (error) {
      this.close(); // nobody gets a reference to close it with
      throw error;
    }
  }

  private prepare(sql: string): SqliteStatement {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }

  /** Close the handle. WAL means an unclean exit still leaves a valid file. */
  close() {
    // bun:sqlite keeps the file open while any statement is alive, and Windows
    // will not delete or move an open file. node:sqlite releases them itself.
    for (const statement of this.statements.values()) statement.finalize?.();
    this.statements.clear();
    this.db.close();
  }

  private migrate() {
    // `prepare`, not bun:sqlite's `query`: the latter is a Bun-only statement
    // cache with no node:sqlite counterpart, and every other call site here
    // already uses `prepare`.
    const current = (this.prepare("PRAGMA user_version").get() as any)?.user_version ?? 0;
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `Database at ${this.path} has schema v${current}, but this build only ` +
          `understands v${SCHEMA_VERSION}. Upgrade yousim, or point YOUSIM_DB elsewhere.`
      );
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        is_active INTEGER NOT NULL DEFAULT 1,
        metadata TEXT NOT NULL DEFAULT '{}',
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        is_user INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS summaries (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
      CREATE INDEX IF NOT EXISTS idx_summaries_session_id ON summaries(session_id);
      CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);
    `);

    // Recorded so a future version can migrate rather than guess, and so an
    // older build refuses a newer file instead of corrupting it.
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  // Sessions

  async createSession(userId: string, metadata: Record<string, any> = {}): Promise<StoredSession> {
    // sessions.user_id is a real foreign key and `foreign_keys` is ON, so a
    // session for an owner that has never been written fails outright with
    // "FOREIGN KEY constraint failed". Only one API route used to write that
    // row, so every other entry point 500'd on a database it had just created
    // itself. Ensuring it here rather than in each caller is what makes that
    // true for the next entry point too.
    //
    // OR IGNORE rather than an upsert: an owner that already exists keeps the
    // name it was given.
    this.prepare("INSERT OR IGNORE INTO users (id) VALUES (?)").run(userId);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.prepare("INSERT INTO sessions (id, user_id, created_at, is_active, metadata) VALUES (?, ?, ?, 1, ?)")
      .run(id, userId, now, JSON.stringify(metadata));
    return { id, user_id: userId, created_at: now, is_active: true, metadata };
  }

  async getSession(sessionId: string, userId: string): Promise<StoredSession | null> {
    const row = this.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?")
      .get(sessionId, userId) as any;
    if (!row) return null;
    return this.toSession(row);
  }

  async getSessions(userId: string, mode?: string): Promise<StoredSession[]> {
    let rows: any[];
    if (mode) {
      rows = this.prepare("SELECT * FROM sessions WHERE user_id = ? AND json_extract(metadata, '$.mode') = ? ORDER BY created_at DESC, rowid DESC")
        .all(userId, mode);
    } else {
      rows = this.prepare("SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC")
        .all(userId);
    }
    return rows.map((r) => this.toSession(r));
  }

  async updateSessionMetadata(
    sessionId: string,
    userId: string,
    metadata: Record<string, any>
  ): Promise<StoredSession> {
    this.prepare("UPDATE sessions SET metadata = ? WHERE id = ? AND user_id = ?")
      .run(JSON.stringify(metadata), sessionId, userId);
    const session = await this.getSession(sessionId, userId);
    if (!session) throw new Error("Session not found");
    return session;
  }

  async deleteSession(sessionId: string, userId: string): Promise<void> {
    this.prepare("DELETE FROM messages WHERE session_id = ? AND user_id = ?").run(sessionId, userId);
    this.prepare("DELETE FROM summaries WHERE session_id = ? AND user_id = ?").run(sessionId, userId);
    this.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?").run(sessionId, userId);
  }

  // Messages

  async getMessages(sessionId: string, userId: string): Promise<StoredMessage[]> {
    const rows = this.prepare("SELECT * FROM messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sessionId, userId) as any[];
    return rows.map((r) => this.toMessage(r));
  }

  async insertMessage(
    sessionId: string,
    userId: string,
    content: string,
    isUser: boolean
  ): Promise<StoredMessage> {
    // Ownership is (session_id, user_id), not session_id alone. Without this a
    // caller can write into someone else's session: the row is accepted, the
    // owner cannot see it, and the writer can — orphaned data attributed to
    // the wrong user. Not reachable through the single-user local API, but the
    // Storage contract is what a multi-user consumer implements against.
    const owner = await this.getSession(sessionId, userId);
    if (!owner) {
      throw new Error(`Session ${sessionId} does not belong to user ${userId}`);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.prepare("INSERT INTO messages (id, session_id, user_id, content, is_user, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, sessionId, userId, content, isUser ? 1 : 0, now);
    return { id, session_id: sessionId, user_id: userId, content, is_user: isUser, created_at: now };
  }

  // Summaries

  async getSummaries(sessionId: string, userId: string): Promise<StoredSummary[]> {
    const rows = this.prepare("SELECT * FROM summaries WHERE session_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(sessionId, userId) as any[];
    return rows.map((r) => this.toSummary(r));
  }

  async getLatestSummary(sessionId: string, userId: string): Promise<StoredSummary | null> {
    const row = this.prepare("SELECT * FROM summaries WHERE session_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(sessionId, userId) as any;
    if (!row) return null;
    return this.toSummary(row);
  }

  async insertSummary(sessionId: string, userId: string, content: string): Promise<StoredSummary> {
    // Ownership is (session_id, user_id), not session_id alone. Without this a
    // caller can write into someone else's session: the row is accepted, the
    // owner cannot see it, and the writer can — orphaned data attributed to
    // the wrong user. Not reachable through the single-user local API, but the
    // Storage contract is what a multi-user consumer implements against.
    const owner = await this.getSession(sessionId, userId);
    if (!owner) {
      throw new Error(`Session ${sessionId} does not belong to user ${userId}`);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.prepare("INSERT INTO summaries (id, session_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, sessionId, userId, content, now);
    return { id, session_id: sessionId, user_id: userId, content, created_at: now };
  }

  // Users

  async upsertUser(id: string, name: string): Promise<{ id: string }> {
    this.prepare("INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name")
      .run(id, name);
    return { id };
  }

  // Row mappers

  private toSession(row: any): StoredSession {
    return {
      id: row.id,
      user_id: row.user_id,
      created_at: row.created_at,
      is_active: Boolean(row.is_active),
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
    };
  }

  private toMessage(row: any): StoredMessage {
    return {
      id: row.id,
      session_id: row.session_id,
      user_id: row.user_id,
      content: row.content,
      is_user: Boolean(row.is_user),
      created_at: row.created_at,
    };
  }

  private toSummary(row: any): StoredSummary {
    return {
      id: row.id,
      session_id: row.session_id,
      user_id: row.user_id,
      content: row.content,
      created_at: row.created_at,
    };
  }
}
