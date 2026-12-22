import { expect, test, afterEach } from "bun:test";
import { rmSync, mkdtempSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStorage, resolveDbPath, SCHEMA_VERSION } from "../storage/sqlite";
// The binding the runtime selected, not `bun:sqlite` by name. These tests
// inspect files that SqliteStorage wrote, so they have to read them with the
// same binding it used — otherwise this file quietly asserts that bun:sqlite
// can read a bun:sqlite database, which is not a claim worth making.
// runtime-parity.test.ts is where the two bindings are compared on purpose.
import { SqliteDatabase } from "@yousim/core/storage/driver";

const dirs: string[] = [];
function tmpDb(name = "yousim.db") {
  const d = mkdtempSync(join(tmpdir(), "yousim-test-"));
  dirs.push(d);
  return join(d, name);
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("resolveDbPath precedence: explicit > YOUSIM_DB > XDG_DATA_HOME > home", () => {
  const savedDb = process.env.YOUSIM_DB;
  const savedXdg = process.env.XDG_DATA_HOME;
  // YOUSIM_HOME outranks both of the others, so leaving it set made the
  // "falls back to ~/.yousim" leg below assert against whatever it pointed at.
  // It went unnoticed while the suite ran with an empty environment; the
  // hermetic runner sets it, which is exactly the kind of ambient assumption
  // the isolation is there to surface.
  const savedHome = process.env.YOUSIM_HOME;
  try {
    delete process.env.YOUSIM_DB;
    delete process.env.XDG_DATA_HOME;
    delete process.env.YOUSIM_HOME;
    expect(resolveDbPath()).toContain(".yousim");

    process.env.XDG_DATA_HOME = "/xdg";
    expect(resolveDbPath()).toBe(join("/xdg", "yousim", "yousim.db"));

    process.env.YOUSIM_DB = "/env/db.sqlite";
    expect(resolveDbPath()).toBe("/env/db.sqlite");

    expect(resolveDbPath("/explicit.db")).toBe("/explicit.db");
  } finally {
    savedDb === undefined ? delete process.env.YOUSIM_DB : (process.env.YOUSIM_DB = savedDb);
    savedXdg === undefined ? delete process.env.XDG_DATA_HOME : (process.env.XDG_DATA_HOME = savedXdg);
    savedHome === undefined ? delete process.env.YOUSIM_HOME : (process.env.YOUSIM_HOME = savedHome);
  }
});

test("a session survives closing and reopening the database", async () => {
  const p = tmpDb();
  const a = new SqliteStorage(p);
  await a.upsertUser("local", "local");
  const s = await a.createSession("local", { mode: "simulator", name: "Ada" });
  await a.insertMessage(s.id, "local", "/locate Ada", true);
  await a.insertMessage(s.id, "local", "found her", false);
  await a.insertSummary(s.id, "local", "a summary");
  a.close();

  // This is the actual guarantee: closing the process must not lose work.
  const b = new SqliteStorage(p);
  const sessions = await b.getSessions("local");
  expect(sessions).toHaveLength(1);
  expect(sessions[0].metadata).toEqual({ mode: "simulator", name: "Ada" });

  const msgs = await b.getMessages(s.id, "local");
  expect(msgs.map((m) => m.content)).toEqual(["/locate Ada", "found her"]);
  expect(msgs.map((m) => m.is_user)).toEqual([true, false]);
  expect((await b.getLatestSummary(s.id, "local"))?.content).toBe("a summary");
  b.close();
});

test("creates its parent directory on first run", async () => {
  const p = tmpDb(join("nested", "deep", "yousim.db"));
  const s = new SqliteStorage(p);
  expect(s.path).toBe(p);
  await s.upsertUser("local", "local");
  s.close();
});

test("records its schema version", () => {
  const p = tmpDb();
  new SqliteStorage(p).close();
  const d = new SqliteDatabase(p);
  const version = d.prepare("PRAGMA user_version");
  expect((version.get() as any).user_version).toBe(SCHEMA_VERSION);
  version.finalize?.();
  d.close();
});

test("refuses a database written by a newer build instead of corrupting it", () => {
  const p = tmpDb();
  const d = new SqliteDatabase(p);
  d.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 50};`);
  d.close();
  expect(() => new SqliteStorage(p)).toThrow(/schema v/);
});

test("opening an existing database twice does not duplicate or wipe rows", async () => {
  const p = tmpDb();
  const a = new SqliteStorage(p);
  await a.upsertUser("local", "local");
  const s = await a.createSession("local", {});
  await a.insertMessage(s.id, "local", "one", true);
  a.close();

  // migrate() runs again on every open; it must be idempotent.
  const b = new SqliteStorage(p);
  await b.insertMessage(s.id, "local", "two", false);
  expect(await b.getMessages(s.id, "local")).toHaveLength(2);
  expect(await b.getSessions("local")).toHaveLength(1);
  b.close();
});

test("close() lets go of the file, even after a failed open", async () => {
  const p = tmpDb();
  const s = new SqliteStorage(p);
  const session = await s.createSession("local", {});
  await s.insertMessage(session.id, "local", "one", true);

  // Reaching for the private handle: `close(true)` is how bun:sqlite reports a
  // statement that would keep the file open, and only Windows shows it otherwise.
  const strictly = (store: SqliteStorage) => {
    const db = (store as any).db;
    const close = db.close.bind(db);
    db.close = () => close(true);
    return store;
  };
  strictly(s).close();
  renameSync(p, `${p}.moved`); // refused on Windows while the file is open

  const newer = new SqliteDatabase(p);
  newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
  newer.close();
  expect(() => new SqliteStorage(p)).toThrow(/schema v/);
  renameSync(p, `${p}.newer`);
});
