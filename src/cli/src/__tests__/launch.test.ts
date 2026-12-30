/**
 * What a first-time user actually does.
 *
 * `src/cli` had no tests at all across ~960 lines — the REPL, the modes, the
 * recorder, and the launch path. That is where the meta-command regression
 * lived: `parseInput` and the registry were unit-tested and correct, while
 * being unreachable at the only prompt anyone sees on launch. Testing the
 * parts proved the parts worked, and these are what proves the launch path
 * still reaches them.
 *
 * These drive the real thing through a pty. See `pty.ts` for why a pipe cannot.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPty, ptyReason } from "./pty";
import { fakeProviderEnv, startFakeProvider } from "./fake-provider";
import { MAX_NAME_LENGTH, SqliteStorage } from "@yousim/core";
import { SqliteDatabase } from "@yousim/core/storage/driver";

const skip = ptyReason();
if (skip) console.warn(`launch.test.ts: SKIPPED — ${skip}`);

/** Anything the registry prints; `help` renders from the live command list. */
const HELP_OUTPUT = /switch mode: mode <simulator/;

/**
 * The client prefixes bare first input with `/locate` in simulator mode, so
 * `/locate help` means "help" was taken as an identity name rather than
 * dispatched.
 *
 * Must be specific to the echoed input. A bare `/locate ` also appears in the
 * startup banner, where the simulator lists its own commands ("/locate -
 * pinpoint an identity in the latent space") — matching that made the assertion
 * below fail unconditionally, so the test passed whether or not the bug
 * existed. Caught by mutation-testing the harness rather than by reading it.
 */
const takenAsName = (input: string) => new RegExp(`/locate ${input}\\b`);

describe.skipIf(!!skip)("the launch path", () => {
  test("reaches the name prompt with no credential and no network", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
    } finally {
      await pty.close();
    }
  });

  // This is the harness proving itself. If the two in-session tests below pass
  // while the launch-prompt one fails, the difference is the code, not the pty.
  test("after naming an identity, `help` prints the registry", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      // No credential, so the model call fails locally and immediately. That
      // error is the path a first-time user takes, and the loop starts after it.
      await pty.expect(/No API key for provider/);
      pty.send("help");
      await pty.expect(HELP_OUTPUT);
    } finally {
      await pty.close();
    }
  });

  test("after naming an identity, `mode` reports the current mode", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      await pty.expect(/No API key for provider/);
      pty.send("mode");
      await pty.expect(/current mode: simulator/);
    } finally {
      await pty.close();
    }
  });

  /**
   * The name prompt is a prompt, not a gate.
   *
   * This is the case the whole registry exists for: the launch prompt is the
   * only one a new user has seen, so it is where they reach for `help`. Every
   * line typed there goes through `parseInput` first and becomes an identity
   * name only by falling through — the arrangement the original had, where one
   * dispatcher handled every line and naming was its last branch.
   *
   * Both directions are asserted. `help` printing is not enough on its own:
   * the failure being guarded is the input *also* being taken as a name, which
   * would show up as `/locate help` in the transcript.
   */
  test("`help` at the name prompt dispatches instead of becoming a name", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("help");
      // Whichever happens first — the registry, or the input being swallowed.
      await pty.expect(new RegExp(`${HELP_OUTPUT.source}|${takenAsName("help").source}`));
      expect(pty.transcript()).not.toMatch(takenAsName("help"));
      expect(pty.transcript()).toMatch(HELP_OUTPUT);
    } finally {
      await pty.close();
    }
  });

  /**
   * Dispatching at the launch prompt means commands now run with no session
   * behind them. They have to say so and hand the prompt back — throwing there
   * would take down the process at the one moment a new user is exploring.
   */
  test("commands that need a session report it plainly at the name prompt", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("export");
      await pty.expect(/nothing to export yet/);
      pty.send("reset");
      await pty.expect(/no session to reset yet/);
      // Still at the prompt, so a name still works after the refusals.
      pty.send("ada");
      await pty.expect(takenAsName("ada"));
    } finally {
      await pty.close();
    }
  });

  /**
   * The dispatcher exact-matches the first token, so a name that merely starts
   * with a command's letters is still a name. `chateau ruins` is the case that
   * named this rule — the original's `startsWith("chat")` swallowed it. This
   * registry has no `chat`, so `modest mouse` is checked alongside it: `mode`
   * is a live command here, which makes the assertion able to fail if prefix
   * matching ever comes back.
   */
  test("a name that shadows a command prefix still reaches the simulator", async () => {
    for (const name of ["chateau ruins", "modest mouse"]) {
      const pty = launchPty();
      try {
        await pty.expect(/Enter a name:/);
        pty.send(name);
        await pty.expect(takenAsName(name));
      } finally {
        await pty.close();
      }
    }
  });
});

describe.skipIf(!!skip)("a connected account", () => {
  test("the CLI uses it with nothing in the environment", async () => {
    const fake = startFakeProvider();
    const home = mkdtempSync(join(tmpdir(), "yousim-account-"));
    writeFileSync(
      join(home, "credentials.json"),
      JSON.stringify({ openai: { key: "not-a-real-key", connected_at: "2026-01-01T00:00:00Z" } })
    );
    const pty = launchPty([], { YOUSIM_HOME: home, OPENAI_BASE_URL: fake.url });
    try {
      fake.reply = "HEARD";
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      await pty.expect(/HEARD/);
    } finally {
      await pty.close();
      fake.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** Whole or refused: input is never truncated on its way to the model. */
describe.skipIf(!!skip)("long and pasted input", () => {
  test("a name over the limit is refused and the prompt asks again", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("x".repeat(MAX_NAME_LENGTH + 1));
      await pty.expect(new RegExp(`too long: ${MAX_NAME_LENGTH + 1} characters`));
      pty.send("ada");
      await pty.expect(takenAsName("ada"));
    } finally {
      await pty.close();
    }
  });

  test("the constructor's name prompt has the same limit", async () => {
    const pty = launchPty([], { YOUSIM_MODE: "constructor" });
    try {
      await pty.expect(/What name should this identity have\?/);
      pty.send("x".repeat(MAX_NAME_LENGTH + 1));
      await pty.expect(new RegExp(`too long: ${MAX_NAME_LENGTH + 1} characters`));
    } finally {
      await pty.close();
    }
  });

  test("every line of a pasted summary reaches the model", async () => {
    const fake = startFakeProvider();
    const pty = launchPty([], { YOUSIM_MODE: "chat", ...fakeProviderEnv(fake) });
    try {
      await pty.expect(/when done:/);
      // One write, as a terminal delivers a paste. Line by line would pass
      // against the version that dropped everything after the first.
      // Paragraphs, and no newline after the last: both once ended the paste
      // early and fed the remainder to the prompts that follow.
      fake.reply = "HEARD";
      pty.type("LINE-ONE\nLINE-TWO\n\nPARA-TWO\n\nPARA-THREE");
      // Longer than the settle time, so only the unfinished line holds it open.
      await Bun.sleep(500);
      pty.send("");
      pty.send("");
      await pty.expect(/Identity name:/);
      pty.send(""); // asked again, not taken as an empty name
      await pty.expect(/Identity name:[^]*Identity name:/);
      pty.send("x".repeat(MAX_NAME_LENGTH + 1));
      await pty.expect(/too long/);
      pty.send("ada");
      await pty.expect(/ada> /);
      pty.send("hi");
      await pty.expect(/HEARD/);
      expect(fake.calls[0]!.messages.slice(-1)[0]!.content).toContain("LINE-ONE\nLINE-TWO\n\nPARA-TWO\n\nPARA-THREE");
    } finally {
      await pty.close();
      fake.stop();
    }
  });

  test("a marked paste survives a stall between paragraphs", async () => {
    const fake = startFakeProvider();
    const pty = launchPty([], { YOUSIM_MODE: "chat", ...fakeProviderEnv(fake) });
    try {
      await pty.expect(/when done:/);
      pty.type("\x1b[200~PARA-ONE\n\n");
      await Bun.sleep(500);
      expect(pty.transcript()).not.toContain("Identity name:");
      // Ends in a blank line and stalls again, so only the end marker is left to act on.
      pty.type("PARA-TWO\n\n");
      await Bun.sleep(500);
      pty.type("\x1b[201~");
      await pty.expect(/Identity name:/);
      fake.reply = "HEARD";
      pty.send("ada");
      await pty.expect(/ada> /);
      pty.send("hi");
      await pty.expect(/HEARD/);
      expect(fake.calls[0]!.messages.slice(-1)[0]!.content).toContain("PARA-ONE\n\nPARA-TWO");
    } finally {
      await pty.close();
      fake.stop();
    }
  });

  test("Ctrl-C just after a blank line exits quietly", async () => {
    const pty = launchPty([], { YOUSIM_MODE: "chat" });
    try {
      await pty.expect(/when done:/);
      pty.type("PARA-ONE\n\n\x03");
      expect(await pty.exited).toBe(0);
      expect(pty.transcript()).not.toContain("readline was closed");
      // Paste marking was asked for, and switched off again for the shell.
      expect(pty.raw()).toContain("\x1b[?2004h");
      expect(pty.raw()).toContain("\x1b[?2004l");
      expect(pty.transcript()).not.toContain("Identity name:");
    } finally {
      await pty.close();
    }
  });

  test("a pasted summary is measured as a whole, not line by line", async () => {
    const pty = launchPty([], { YOUSIM_MODE: "chat" });
    try {
      await pty.expect(/Paste or type the identity summary/);
      // Every line is well under the limit; together they are over it.
      // Typed one at a time: pty-driver.py writes blockingly, so sending it all
      // at once deadlocks against the terminal echo.
      for (let i = 10; i < 43; i++) {
        pty.send(`${i}`.padEnd(999, "y"));
        await pty.expect(new RegExp(`${i}y{997}`));
      }
      pty.send("");
      await pty.expect(/too long: 32999 characters/);
      pty.send("a short summary");
      pty.send("");
      await pty.expect(/Identity name:/);
    } finally {
      await pty.close();
    }
  }, 20_000);
});

/**
 * Commands that announce a switch have to perform one.
 *
 * `mode <x>` and `sessions <id>` set a request and return `exit: true`, because
 * switching rebuilds the agents and the current loop has to unwind first. For
 * as long as nothing read those requests, the unwinding *was* the whole
 * behaviour: the user got a confirmation line and then a shell prompt.
 *
 * Every test here asserts on **reaching the next prompt**, never on the
 * confirmation. Printing the confirmation is precisely what the broken version
 * already did, so an assertion on that text passes either way.
 */
describe.skipIf(!!skip)("switching mode and session", () => {
  /** Get to the in-session command prompt. The model call fails; the loop lives. */
  const named = async (pty: ReturnType<typeof launchPty>) => {
    await pty.expect(/Enter a name:/);
    pty.send("ada");
    await pty.expect(/No API key for provider/);
  };

  test("`mode constructor` lands in the constructor, not in a shell", async () => {
    const pty = launchPty();
    try {
      await named(pty);
      pty.send("mode constructor");
      await pty.expect(/What name should this identity have\?/);
    } finally {
      await pty.close();
    }
  });

  test("`mode chat` lands in chat", async () => {
    const pty = launchPty();
    try {
      await named(pty);
      pty.send("mode chat");
      await pty.expect(/Paste or type the identity summary/);
    } finally {
      await pty.close();
    }
  });

  /**
   * `reset` is the sibling that must *not* unwind: it swaps the recorder in
   * place, so there is nothing to re-enter. It used to return `exit: true` too,
   * which quit while claiming to have started a new session.
   */
  test("`reset` starts a new session and stays in it", async () => {
    const pty = launchPty();
    try {
      await named(pty);
      pty.send("reset");
      await pty.expect(/New session\./);
      // The proof is that the prompt still answers, not that it printed.
      pty.send("mode");
      await pty.expect(/current mode: simulator/);
    } finally {
      await pty.close();
    }
  });

  /**
   * The id comes out of the live listing rather than being fabricated: it is
   * the abbreviated form `sessions` actually prints, which is the form
   * `expandSessionId` has to accept.
   */
  test("`sessions <id>` reopens the session instead of quitting", async () => {
    const pty = launchPty();
    try {
      await named(pty);
      pty.send("sessions");
      await pty.expect(/Saved sessions/);

      const id = pty.transcript().match(/^ {2}([0-9a-f]{8}) {2}/m)?.[1];
      expect(id).toBeTruthy();

      pty.send(`sessions ${id}`);
      // `Resuming` is printed only on the resume path, so seeing it means the
      // loop re-entered rather than ended.
      await pty.expect(/Resuming "ada"/);

      // But that banner prints *before* the resumed session takes input, so on
      // its own it cannot tell a live prompt from a replay that then exited.
      // Drive one command through to settle it. Asserting on the prompt string
      // would not: it is already in the transcript twice by this point, so it
      // would match whatever happened here.
      pty.send("mode");
      await pty.expect(/current mode: simulator/);
    } finally {
      await pty.close();
    }
  });

  /**
   * `reset` swaps the recorder, and that is the visible half. The other half is
   * the agent histories: leaving them in place produced a "new session" that
   * kept replaying the old conversation into every prompt while writing to a
   * file that claimed to be fresh.
   *
   * Nothing in the transcript shows this — a stale history is only visible in
   * what leaves the process. Hence the loopback provider; see `fake-provider.ts`
   * for why that does not weaken the offline guarantee.
   */
  test("`reset` clears what the model sees, not just the file", async () => {
    const fake = startFakeProvider();
    const pty = launchPty([], fakeProviderEnv(fake));
    try {
      await pty.expect(/Enter a name:/);

      // A distinct reply per turn, so waiting for one cannot match an earlier
      // one still sitting in the transcript.
      fake.reply = "ALPHA";
      pty.send("ada");
      await pty.expect(/ALPHA/);

      fake.reply = "BETA";
      pty.send("describe your childhood");
      await pty.expect(/BETA/);

      // Precondition: without it, the assertion below would also pass on a
      // build that never sent any history at all.
      const before = fake.calls[fake.calls.length - 1]!.messages;
      expect(before.map((m) => m.content).join("\n")).toContain("childhood");

      pty.send("reset");
      await pty.expect(/New session\./);

      fake.reply = "GAMMA";
      pty.send("who are you");
      await pty.expect(/GAMMA/);

      const after = fake.calls[fake.calls.length - 1]!.messages;
      const sent = after.map((m) => m.content).join("\n");
      expect(sent).toContain("who are you");
      expect(sent).not.toContain("childhood");
      expect(sent).not.toContain("ALPHA");
      expect(sent).not.toContain("BETA");
    } finally {
      await pty.close();
      fake.stop();
    }
  });
});

describe.skipIf(!!skip)("when something goes wrong mid-session", () => {
  test("Ctrl-C during a reply exits at once and stops the model", async () => {
    const fake = startFakeProvider();
    fake.reply = "HEARD";
    fake.failMidway = "endless";
    const pty = launchPty([], fakeProviderEnv(fake));
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      await pty.expect(/HEARD/);
      pty.type("\x03");
      expect(await Promise.race([pty.exited, Bun.sleep(5_000).then(() => "still running")])).toBe(0);
      for (let i = 0; i < 50 && !fake.hangups; i++) await Bun.sleep(20);
      expect(fake.hangups).toBe(1);
    } finally {
      await pty.close();
      fake.stop();
    }
  }, 30_000);

  test("a mode that fails to start exits non-zero", async () => {
    const pty = launchPty([], { YOUSIM_MODE: "constructor" });
    try {
      await pty.expect(/What name should this identity have\?/);
      pty.send("ada");
      await pty.expect(/Error: No API key/);
      expect(await pty.exited).toBe(1);
    } finally {
      await pty.close();
    }
  });

  test("a failed reply does not end the constructor or lose the interview", async () => {
    const fake = startFakeProvider();
    const pty = launchPty([], { YOUSIM_MODE: "constructor", ...fakeProviderEnv(fake) });
    const lastCall = () => fake.calls.slice(-1)[0]!.messages.map((m) => m.content).join("\n");
    try {
      fake.reply = "Q-ONE";
      await pty.expect(/What name should this identity have\?/);
      pty.send("ada");
      await pty.expect(/Q-ONE[^]*constructor> /);

      fake.reply = "";
      pty.send("LOST-ANSWER");
      await pty.expect(/empty reply[^]*constructor> /);
      fake.reply = "Q-TWO";
      pty.send("KEPT-ANSWER");
      await pty.expect(/Q-TWO[^]*constructor> /);
      expect(lastCall()).toContain("Q-ONE");
      expect(lastCall()).not.toContain("LOST-ANSWER");

      fake.status = 429;
      pty.send("done");
      await pty.expect(/Rate limited[^]*try again[^]*constructor> /);
      fake.status = 200;
      fake.reply = "THE-SUMMARY";
      pty.send("done");
      await pty.expect(/THE-SUMMARY[^]*Would you like to chat/);
      expect(lastCall()).toContain("KEPT-ANSWER");

      // And the chat that follows, whose summary exists nowhere else.
      pty.send("Yes");
      await pty.expect(/ada> /);
      fake.status = 429;
      pty.send("hi");
      await pty.expect(/Rate limited[^]*Rate limited[^]*ada> /);
      fake.status = 200;
      fake.reply = "HELLO";
      pty.send("hi");
      await pty.expect(/HELLO[^]*ada> /);
      fake.reply = "";
      pty.send("LOST-LINE");
      await pty.expect(/empty reply[^]*empty reply[^]*ada> /);
      fake.reply = "STILL-HERE";
      pty.send("again");
      await pty.expect(/STILL-HERE/);
      expect(lastCall()).toContain("THE-SUMMARY");
      expect(lastCall()).not.toContain("LOST-LINE");
    } finally {
      await pty.close();
      fake.stop();
    }
  }, 30_000);

  test("the constructor answers commands, and still takes an answer that starts like one", async () => {
    const fake = startFakeProvider();
    const dir = mkdtempSync(join(tmpdir(), "yousim-export-"));
    const env = { YOUSIM_MODE: "constructor", YOUSIM_DB: join(dir, "test.db"), ...fakeProviderEnv(fake) };
    const pty = launchPty([], env, dir);
    try {
      await pty.expect(/What name should this identity have\?/);
      pty.send("help");
      await pty.expect(/export [^]*Type "done" when finished\.[^]*have\?/);
      expect(pty.transcript()).not.toContain("/locate");
      pty.send("export");
      await pty.expect(/nothing to export yet/);
      expect(fake.calls).toEqual([]);

      fake.reply = "Q-ONE";
      pty.send("ada");
      await pty.expect(/Q-ONE[^]*constructor> /);
      pty.send("mode");
      await pty.expect(/current mode: constructor/);
      pty.send("model other-1");
      await pty.expect(/model: other-1/);
      expect(fake.calls.length).toBe(1);
      fake.reply = "Q-TWO";
      pty.send("help me choose");
      await pty.expect(/Q-TWO[^]*constructor> /);
      expect(fake.calls[1]!.messages.slice(-1)[0]!.content).toBe("help me choose");
      pty.send("export");
      await pty.expect(/Wrote 4 messages to yousim-ada-/);

      // Each of these would drop the interview, so none does without a yes.
      const store = new SqliteStorage(join(dir, "test.db"));
      const unfinished = await store.createSession("local", { mode: "constructor", name: "other" });
      store.close();
      pty.send("quit");
      await pty.expect(/not saved\. Drop it\? \(y\/N\) $/);
      pty.send("");
      await pty.expect(/Drop it[^]*constructor> $/);
      pty.send("Reset");
      await pty.expect(/Reset[^]*Drop it\? \(y\/N\) $/);
      pty.send("n");
      await pty.expect(/Reset[^]*Drop it[^]*constructor> $/);
      pty.send("mode Chat");
      await pty.expect(/Type "done" first, to write ada up\.[^]*constructor> $/);
      pty.send(`session ${unfinished.id.slice(0, 8)}`);
      await pty.expect(/no summary to chat with yet\.[^]*constructor> $/);

      const file = readdirSync(dir).find((f) => f.endsWith(".txt"));
      expect(readFileSync(join(dir, file!), "utf8")).toContain("> help me choose");

      // Straight to chat with the identity just built, on the model just chosen.
      fake.reply = "THE-SUMMARY";
      pty.send("done");
      await pty.expect(/Would you like to chat/);
      pty.send("sure");
      await pty.expect(/sure[^]*Would you like to chat[^]*\(yes\/no\) $/);
      pty.send("No");
      await pty.expect(/No\n[^]*Drop it\? \(y\/N\) $/);
      pty.send("");
      await pty.expect(/No\n[^]*Drop it[^]*Would you like to chat[^]*\(yes\/no\) $/);
      pty.send("mode chat");
      await pty.expect(/Initializing identity[^]*ada> /);
      fake.reply = "HELLO";
      pty.send("hi");
      await pty.expect(/HELLO[^]*ada> /);
      expect(fake.calls.slice(-1)[0]!.model).toBe("other-1");
      expect(JSON.stringify(fake.calls.slice(-1)[0]!.messages)).toContain("THE-SUMMARY");

      // The identity survives a reset; only the talk goes.
      pty.send("reset");
      await pty.expect(/Drop it\? \(y\/N\) $/);
      pty.send("y");
      await pty.expect(/Starting over with ada\.[^]*ada> $/);
      fake.reply = "AGAIN";
      pty.send("hello");
      await pty.expect(/AGAIN[^]*ada> $/);
      expect(JSON.stringify(fake.calls.slice(-1)[0]!.messages)).toContain("THE-SUMMARY");
      expect(JSON.stringify(fake.calls.slice(-1)[0]!.messages)).not.toContain("HELLO");
      pty.send("exit");
      await pty.expect(/Starting over[^]*Drop it\? \(y\/N\) $/);
      pty.send("y");
      expect(await pty.exited).toBe(0);
    } finally {
      await pty.close();
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a saved identity can be left without a question until someone talks to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yousim-saved-"));
    const store = new SqliteStorage(join(dir, "test.db"));
    const { id } = await store.createSession("local", { mode: "constructor", name: "ada" });
    await store.insertSummary(id, "local", "THE-SUMMARY");
    store.close();
    const fake = startFakeProvider();
    const env = { YOUSIM_DB: join(dir, "test.db"), ...fakeProviderEnv(fake) };
    let pty = launchPty(["resume", id], env);
    try {
      await pty.expect(/ada> $/);
      pty.send("quit");
      expect(await pty.exited).toBe(0);
      await pty.close();

      pty = launchPty(["resume", id], env);
      await pty.expect(/ada> $/);
      pty.send("hi");
      await pty.expect(/ok\.[^]*ada> $/);
      pty.send("quit");
      await pty.expect(/Drop it\? \(y\/N\) $/);
    } finally {
      await pty.close();
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("chat answers a command where it waits for a paste, with one Enter", async () => {
    const pty = launchPty([], { YOUSIM_MODE: "chat" });
    try {
      await pty.expect(/Paste or type the identity summary/);
      pty.send("help");
      await pty.expect(/export [^]*Anything else goes to the identity\./);
      // The same word at the top of a paste is part of the paste.
      pty.type("help\nis what she offers.\n\n");
      await pty.expect(/Identity name: /);
      pty.send("mode constructor");
      await pty.expect(/Drop it\? \(y\/N\) $/);
      pty.send("y");
      await pty.expect(/What name should this identity have\?/);
    } finally {
      await pty.close();
    }
  }, 30_000);

  test("a blank reply is not saved, and a cut-off one is", async () => {
    const fake = startFakeProvider();
    const pty = launchPty([], fakeProviderEnv(fake));
    try {
      await pty.expect(/Enter a name:/);
      fake.reply = " \n";
      pty.send("ada");
      await pty.expect(/empty reply[^]*\$ /);
      pty.send("sessions");
      await pty.expect(/ 1 msgs/);
      fake.reply = "PARTIAL";
      fake.failMidway = "error";
      pty.send("hello");
      await pty.expect(/cut short[^]*\$ /);
      pty.send("sessions");
      await pty.expect(/ 3 msgs/);
    } finally {
      await pty.close();
      fake.stop();
    }
  });

  test("input ending during a reply is a normal exit", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.type("ada\n\x04"); // Ctrl-D before the reply has finished
      expect(await pty.exited).toBe(0);
      expect(pty.transcript()).not.toContain("readline was closed");
    } finally {
      await pty.close();
    }
  });

  test("a `reset` that fails leaves the session saving", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yousim-reset-"));
    const db = join(dir, "y.db");
    const pty = launchPty([], { YOUSIM_DB: db });
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      await pty.expect(/No API key for provider/);
      // Opening it again is refused, while the handle already open keeps working.
      const other = new SqliteDatabase(db);
      other.exec("PRAGMA user_version = 99;");
      other.close();
      pty.send("reset");
      await pty.expect(/reset failed:/);
      pty.send("hello");
      await pty.expect(/No API key[^]*No API key/);
      expect(pty.transcript()).not.toContain("not saved");
    } finally {
      await pty.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("`export` writes one file per session, and failing to is not fatal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "yousim-export-"));
    const pty = launchPty([], {}, cwd);
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada/../x");
      await pty.expect(/No API key for provider/);
      pty.send("export");
      await pty.expect(/Wrote 1 messages to/);
      const [first] = readdirSync(cwd);
      expect(first).toMatch(/^yousim-ada-..-x-[0-9a-f]{8}\.txt$/);
      expect(readFileSync(join(cwd, first!), "utf8")).toBe("> /locate ada/../x\n");

      pty.send("reset");
      await pty.expect(/New session\./);
      pty.send("export");
      await pty.expect(/Wrote 0 messages to/);
      expect(readdirSync(cwd)).toHaveLength(2);

      pty.send("reset");
      await pty.expect(/New session\.[^]*New session\./);
      chmodSync(cwd, 0o555);
      pty.send("export");
      await pty.expect(/export failed: EACCES/);
      pty.send("mode");
      await pty.expect(/current mode: simulator/);
    } finally {
      await pty.close();
      chmodSync(cwd, 0o755);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("`clear` clears the screen and keeps the session", async () => {
    const pty = launchPty();
    try {
      await pty.expect(/Enter a name:/);
      pty.send("ada");
      await pty.expect(/No API key for provider/);
      // Not in the transcript, which has the escapes taken out.
      const cleared = () => /\x1b\[[23]J/.test(pty.raw());
      expect(cleared()).toBe(false);
      pty.send("clear");
      for (let i = 0; i < 100 && !cleared(); i++) await Bun.sleep(20);
      expect(cleared()).toBe(true);
      pty.send("mode");
      await pty.expect(/current mode: simulator/);
    } finally {
      await pty.close();
    }
  });
});
