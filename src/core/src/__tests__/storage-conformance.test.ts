/**
 * What every `Storage` has to do, run against each one this package ships.
 *
 * Tested apart, the two agreed on their bugs: both once accepted a message
 * written into another user's session. A hosted store implements the same
 * interface, so this is also the description of what it has to match.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "../storage";
import { MemoryStorage } from "../storage/memory";
import { SqliteStorage } from "../storage/sqlite";

let cleanup = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
  setSystemTime();
});

const stores: [string, () => Storage][] = [
  ["MemoryStorage", () => new MemoryStorage()],
  [
    "SqliteStorage",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "yousim-conformance-"));
      const store = new SqliteStorage(join(dir, "test.db"));
      cleanup = () => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      };
      return store;
    },
  ],
];

describe.each(stores)("%s", (_name, open) => {
  test("a session needs no user row, and comes back as it was written", async () => {
    const s = open();
    const created = await s.createSession("alice", { mode: "chat", nested: { a: [1] } });
    expect(created).toMatchObject({ user_id: "alice", is_active: true });
    expect(await s.getSession(created.id, "alice")).toEqual(created);
    expect((await s.createSession("alice")).metadata).toEqual({});
    expect(await s.upsertUser("alice", "Alice")).toEqual({ id: "alice" });
    expect(await s.upsertUser("alice", "Renamed")).toEqual({ id: "alice" });
    expect(await s.getSessions("alice")).toHaveLength(2);
  });

  test("order holds within one millisecond: messages oldest first, the rest newest first", async () => {
    const s = open();
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const names = Array.from({ length: 20 }, (_, i) => `${i}`);
    for (const name of names) await s.createSession("alice", { name });
    const newest = [...names].reverse();
    const sessions = await s.getSessions("alice");
    expect(sessions.map((x) => x.metadata.name)).toEqual(newest);

    const { id } = sessions[0]!;
    for (const name of names) {
      await s.insertMessage(id, "alice", name, Number(name) % 2 === 0);
      await s.insertSummary(id, "alice", name);
    }
    const messages = await s.getMessages(id, "alice");
    expect(messages.map((m) => m.content)).toEqual(names);
    expect(messages.slice(0, 2).map((m) => m.is_user)).toEqual([true, false]);
    expect((await s.getSummaries(id, "alice")).map((x) => x.content)).toEqual(newest);
    expect((await s.getLatestSummary(id, "alice"))?.content).toBe("19");
  });

  test("sessions can be filtered by mode", async () => {
    const s = open();
    const chat = await s.createSession("alice", { mode: "chat" });
    await s.createSession("alice", { mode: "simulator" });
    await s.createSession("alice", {});
    expect((await s.getSessions("alice", "chat")).map((x) => x.id)).toEqual([chat.id]);
  });

  test("metadata is replaced, and only through updateSessionMetadata", async () => {
    const s = open();
    const given = { name: "Ada", mode: "chat" };
    const { id } = await s.createSession("alice", given);

    given.name = "edited";
    (await s.getSession(id, "alice"))!.metadata.name = "edited";
    (await s.getSessions("alice"))[0]!.metadata.name = "edited";
    expect((await s.getSession(id, "alice"))!.metadata).toEqual({ name: "Ada", mode: "chat" });

    const updated = await s.updateSessionMetadata(id, "alice", { name: "Bo" });
    expect(updated.metadata).toEqual({ name: "Bo" });
    updated.metadata.name = "edited";
    expect((await s.getSession(id, "alice"))!.metadata).toEqual({ name: "Bo" });
  });

  test("deleting a session takes its messages and summaries with it", async () => {
    const s = open();
    const { id } = await s.createSession("alice");
    await s.insertMessage(id, "alice", "hi", true);
    await s.insertSummary(id, "alice", "sum");
    await s.deleteSession(id, "alice");
    expect(await s.getSession(id, "alice")).toBeNull();
    expect(await s.getMessages(id, "alice")).toEqual([]);
    expect(await s.getSummaries(id, "alice")).toEqual([]);
    await expect(s.insertMessage(id, "alice", "late", true)).rejects.toThrow();
    await s.deleteSession(id, "alice"); // already gone is not an error
  });

  test("another user can neither see nor change a session", async () => {
    const s = open();
    const { id } = await s.createSession("alice", { name: "Ada" });
    await s.insertMessage(id, "alice", "secret", true);
    await s.insertSummary(id, "alice", "secret");

    expect(await s.getSession(id, "bob")).toBeNull();
    expect(await s.getSessions("bob")).toEqual([]);
    expect(await s.getMessages(id, "bob")).toEqual([]);
    expect(await s.getSummaries(id, "bob")).toEqual([]);
    expect(await s.getLatestSummary(id, "bob")).toBeNull();

    const refused = /does not belong to user/;
    await expect(s.insertMessage(id, "bob", "injected", true)).rejects.toThrow(refused);
    await expect(s.insertSummary(id, "bob", "injected")).rejects.toThrow(refused);
    await expect(s.updateSessionMetadata(id, "bob", {})).rejects.toThrow("Session not found");
    await s.deleteSession(id, "bob");

    expect((await s.getSession(id, "alice"))!.metadata).toEqual({ name: "Ada" });
    expect((await s.getMessages(id, "alice")).map((m) => m.content)).toEqual(["secret"]);
    expect(await s.getSummaries(id, "alice")).toHaveLength(1);
  });
});
