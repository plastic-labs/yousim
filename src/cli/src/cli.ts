#!/usr/bin/env -S bun --no-env-file --config=/dev/null

// The shebang flags are load-bearing security, not style.
//
// Bun autoloads ./.env, ./.env.local, ./.env.<NODE_ENV> AND ./bunfig.toml
// before this file executes. A bunfig `preload` therefore runs arbitrary
// code from whatever directory the user happens to be standing in — `cd`
// into a cloned repo and run `yousim`, and that repo chose what ran.
//
// No in-process guard can prevent that: preload has already run by the
// time our first line does. --config=/dev/null stops bunfig, and
// --no-env-file stops every .env variant rather than the one file
// neutralizeCwdEnv can reach.
//
// Still Bun, and still flagged, even though the published launcher's shebang
// is now `#!/usr/bin/env node`. This is the Bun-invoked entry: it is
// TypeScript source with extensionless relative imports, which Node's ESM
// resolver cannot follow, so the only thing that runs this file directly is
// Bun — and under Bun every word above still applies. The launcher could drop
// the flags because Node reads neither ./.env nor any cwd-scoped config that
// executes code; that reasoning does not transfer here.
//
// The module itself is runtime-agnostic (node:fs, node:readline, no Bun
// globals) and reaches Node users through the bundle, where the launcher is
// the entry point.

import {
  GaslitClaude,
  Simulator,
  Constructor,
  Summary,
  Identity,
  Message,
  INITIAL_PROMPT,
  INITIAL_RESPONSE,
  SqliteStorage,
} from "@yousim/core";
import type { StoredSession, ModelConfig, Provider } from "@yousim/core";
import {
  resolveModel,
  resolveProvider,
  useConnectedAccount,
  tooLong,
  neutralizeCwdEnv,
  parseInput,
  isWholeCommand,
  MODES,
  buildRegistry,
  renderHelp,
  describeModel,
  checkModelId,
} from "@yousim/core";
import type { MetaCommand, MetaCommandResult } from "@yousim/core";

// The launcher already does this, but `yousim-cli` is its own bin and this
// module is importable directly, so the guard belongs at both entry points.
// Bun auto-loads ./.env; a cloned repo's .env must not be able to redirect
// inference with the user's credential attached. Safe to run twice — the
// second pass finds nothing left to drop. Nothing above reads env at import
// time, which is what makes this position sufficient.
//
// Silent: `yousim config` is where what-got-ignored belongs, not every launch.
neutralizeCwdEnv();

// A key linked with `yousim connect` should work without any env var. Env
// still wins, so CI and one-off overrides need no disconnect.
useConnectedAccount();
import * as readline from "readline";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import chalk from "chalk";


const theme = {
  prompt: chalk.hex("#6b6be8"),
  searcher: chalk.hex("#4c78ff"),
  command: chalk.hex("#c06a2a"),
  simulator: chalk.hex("#6fb0a0"),
  constructor: chalk.hex("#d4a017"),
  identity: chalk.hex("#e06c75"),
  info: chalk.hex("#888888"),
};

// Shared readline + utilities

function createRl() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  // A raw terminal delivers Ctrl-C to readline, not as a signal. By default that
  // only closes the prompt, so a reply still streaming kept the process alive.
  rl.on("SIGINT", () => {
    rl.close();
    process.exit(0);
  });
  return rl;
}

function readLine(rl: readline.Interface, prompt: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      resolve(answer.trim());
    });
  });
}

/** How long input must pause after a blank line before a paste counts as over. */
const PASTE_SETTLE_MS = 200;

/**
 * Lines up to a blank one that nothing follows.
 *
 * Listens for lines instead of asking for them one by one: a paste arrives as a
 * single chunk, and every line after the first landed before the next question
 * was up, so all but the first were silently dropped.
 *
 * A blank line only ends it once input goes quiet, because the blank lines
 * between a paste's paragraphs arrive with more text right behind them. The last
 * paragraph may have no newline yet, in which case it is still in `rl.line`.
 *
 * A pause can fall between paragraphs too, on a slow connection. Bracketed paste
 * asks the terminal to mark where a paste starts and stops, which settles it; the
 * pause alone is the fallback for terminals that do not.
 *
 * A first line that is a command needs no blank line, only nothing behind it.
 */
function readPaste(rl: readline.Interface, isCommand: (line: string) => boolean): Promise<string> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    let settle: ReturnType<typeof setTimeout> | undefined;
    let pasting = false;
    const onKey = (_text: unknown, key?: { name?: string }) => {
      if (key?.name === "paste-start") pasting = true;
      if (key?.name === "paste-end") {
        pasting = false;
        settleIfBlank(); // the pause after a final blank line may be over already
      }
    };
    const stop = () => {
      clearTimeout(settle);
      rl.off("line", onLine);
      rl.off("close", stop);
      process.stdin.off("keypress", onKey);
      process.stdout.write("\x1b[?2004l");
    };
    const onLine = (raw: string) => {
      lines.push(raw.trim());
      settleIfBlank();
    };
    const settleIfBlank = () => {
      clearTimeout(settle);
      const command = lines.length === 1 && isCommand(lines[0]!);
      if (lines[lines.length - 1] !== "" && !command) return;
      settle = setTimeout(() => {
        if (pasting || rl.line) return;
        stop();
        resolve(lines.join("\n").trim());
      }, PASTE_SETTLE_MS);
    };
    rl.on("line", onLine);
    // Without this, quitting mid-paste let the timer ask a closed prompt.
    rl.on("close", stop);
    process.stdin.on("keypress", onKey);
    process.stdout.write("\x1b[?2004h");
    rl.setPrompt("");
    rl.prompt();
  });
}

/** Refuses over-long input and asks again, so no prompt can pass it on. */
async function readInput(
  rl: readline.Interface,
  prompt: string,
  kind: "name" | "input" = "input"
): Promise<string> {
  for (;;) {
    const answer = await readLine(rl, prompt);
    const problem = tooLong(kind, answer);
    if (!problem) return answer;
    console.log(theme.info(`  ${problem}`));
  }
}

const PROVIDERS = ["anthropic", "openrouter", "openai", "groq"] as const;

function getAgentOptions(): ModelConfig {
  // Precedence: explicit PROVIDER, then whatever account is connected, then
  // anthropic. Falling straight to anthropic would mean `yousim connect`
  // followed by `yousim` fails with "no API key" despite having just
  // connected one — the single most confusing thing this CLI could do.
  const raw: string = resolveProvider();

  // PROVIDER is user input, so validate rather than trusting the cast.
  if (!PROVIDERS.includes(raw as Provider)) {
    console.error(
      `Unsupported PROVIDER "${raw}". Supported: ${PROVIDERS.join(", ")}`
    );
    process.exit(1);
  }
  const provider = raw as Provider;
  // Model and credential resolution live in core so every surface agrees.
  return { provider, model: resolveModel({ provider }) };
}

// ─── Persistence ───────────────────────────────────────────────────────────
//
// Single local owner: this runs on your machine against your own data, so
// there is no user concept beyond "you".
const OWNER = "local";

/**
 * Writes an exchange to disk as it happens, so killing the process mid-session
 * loses at most the turn in flight.
 */
class Recorder {
  private constructor(
    private store: SqliteStorage,
    readonly session: StoredSession
  ) {}

  static async start(mode: string, name = ""): Promise<Recorder> {
    const store = new SqliteStorage();
    await store.upsertUser(OWNER, "local");
    const session = await store.createSession(OWNER, { mode, name });
    return new Recorder(store, session);
  }

  static async resume(sessionId: string): Promise<Recorder | null> {
    const store = new SqliteStorage();
    const session = await store.getSession(sessionId, OWNER);
    if (!session) return null;
    return new Recorder(store, session);
  }

  /** Prior turns, shaped for an agent's `history`. */
  async history(): Promise<Message[]> {
    const msgs = await this.store.getMessages(this.session.id, OWNER);
    return msgs.map((m) => ({
      role: m.is_user ? ("user" as const) : ("assistant" as const),
      content: m.content,
    }));
  }

  // Failing to record must never take down a live conversation, so these
  // warn rather than throw.
  async user(content: string) {
    try {
      await this.store.insertMessage(this.session.id, OWNER, content, true);
    } catch (e: any) {
      console.error(theme.info(`  (not saved: ${e.message})`));
    }
  }

  async assistant(content: string) {
    try {
      await this.store.insertMessage(this.session.id, OWNER, content, false);
    } catch (e: any) {
      console.error(theme.info(`  (not saved: ${e.message})`));
    }
  }

  async summary(content: string) {
    try {
      await this.store.insertSummary(this.session.id, OWNER, content);
    } catch (e: any) {
      console.error(theme.info(`  (summary not saved: ${e.message})`));
    }
  }

  async setName(name: string) {
    await this.store.updateSessionMetadata(this.session.id, OWNER, {
      ...this.session.metadata,
      name,
    });
  }

  get path() {
    return this.store.path;
  }

  close() {
    this.store.close();
  }
}

// ─── Meta-commands ─────────────────────────────────────────────────────────
//
// Bare words, as in the original. Anything unrecognized goes to the simulator
// untouched, so `/locate chateau ruins` is never swallowed.

interface CommandDeps {
  mode: Mode;
  /** What `export` writes. Null until there is something to write. */
  transcript: () => Promise<{ id: string; name: string; messages: Message[] } | null>;
  options: () => ModelConfig;
  reset: () => Promise<MetaCommandResult> | MetaCommandResult;
  /** Asked before a command leaves the mode, when leaving would lose something. */
  mayLeave?: () => Promise<boolean>;
}

/** What `help` says about any other input, in the modes without the simulator. */
const TALK: Partial<Record<Mode, string>> = {
  constructor: 'Anything else is your answer. Type "done" when finished.',
  chat: "Anything else goes to the identity.",
};

export function baseCommands(deps: CommandDeps): MetaCommand[] {
  const cmds: MetaCommand[] = [
    {
      name: "help",
      description: "show this list",
      run: () => ({ output: renderHelp(buildRegistry(cmds), TALK[deps.mode]) }),
    },
    {
      name: "clear",
      description: "clear the screen, keep the session",
      run: () => ({ clear: true }),
    },
    {
      name: "sessions",
      aliases: ["session"],
      description: "list saved sessions, or switch: session <id>",
      run: async (args) => {
        if (args.length === 0) {
          const rows = await listSessions();
          return { output: rows.length === 0 ? "" : "" };
        }
        const full = await expandSessionId(args[0]!);
        if (!full) return { output: `No session matching "${args[0]}".` };
        // Before leaving: it must not cost this session to find out.
        const { mode, summary } = await loadSession(full);
        if (mode !== "simulator" && !summary) return { output: NO_SUMMARY };
        pendingSessionId = full;
        return { exit: true, output: `Switching to ${full.slice(0, 8)}…` };
      },
    },
    {
      name: "reset",
      description: "start a new session",
      run: () => deps.reset(),
    },
    {
      name: "export",
      description: "write this session's transcript to a file",
      run: async () => {
        const t = await deps.transcript();
        if (!t) {
          return { output: "nothing to export yet." };
        }
        const name = t.name.replace(/[^\w.-]+/g, "-").slice(0, 40);
        // The id keeps two sessions with one name from overwriting each other.
        const file = `yousim-${name}-${t.id.slice(0, 8)}.txt`;
        const body = t.messages
          .map((m) => `${m.role === "user" ? ">" : ""} ${m.content}`.trim())
          .join("\n\n");
        // `node:fs` rather than `Bun.write`: the same call on both runtimes.
        await writeFile(file, body + "\n");
        return { output: `Wrote ${t.messages.length} messages to ${file}` };
      },
    },
    {
      name: "model",
      description: "show or switch the model: model <id>",
      run: (args) => {
        const opts = deps.options();
        const provider = opts.provider ?? "anthropic";
        if (args.length === 0) return { output: describeModel(provider, opts.model ?? "") };
        const wanted = args.join(" ");
        const check = checkModelId(provider, wanted);
        if (!check.ok) return { output: `  ${check.reason}` };
        opts.model = wanted;
        process.env.MODEL = wanted; // the next mode reads its model again
        return { output: `model: ${wanted}` };
      },
    },
    {
      name: "connect",
      description: "link an OpenRouter account",
      run: async () => {
        const { connect } = await import("./connect");
        await connect({});
        return { output: "" };
      },
    },
    {
      name: "mode",
      description: "switch mode: mode <simulator|constructor|chat>",
      run: (args) => {
        const wanted = args[0]?.toLowerCase();
        if (!wanted) {
          return { output: `current mode: ${deps.mode}` };
        }
        if (!MODES.includes(wanted as Mode)) {
          return { output: `unknown mode "${wanted}" — simulator, constructor, or chat` };
        }
        // Switching rebuilds the agents, so leave the loop and re-enter. The
        // original reloaded the page for the same reason.
        pendingMode = wanted as Mode;
        return { exit: true, output: `mode: ${wanted}` };
      },
    },
    {
      name: "exit",
      aliases: ["quit"],
      description: "leave",
      run: () => ({ exit: true }),
    },
  ];
  return cmds;
}

/** The running mode's commands. One set for every mode, so none is a dead end. */
function commandsFor(deps: CommandDeps) {
  const registry = buildRegistry(baseCommands(deps));

  /** Run one meta-command. True means "leave the current loop". */
  const run = async (cmd: string, args: string[]) => {
    let result;
    try {
      result = await registry.get(cmd)!.run(args);
    } catch (error: any) {
      // A folder that can't be written to must not end the conversation.
      console.error(theme.info(`  ${cmd} failed: ${error.message}`));
      return false;
    }
    if (result.exit && deps.mayLeave && !(await deps.mayLeave())) {
      pendingMode = null;
      pendingSessionId = null;
      return false;
    }
    if (result.clear) console.clear();
    if (result.output) console.log(result.output);
    return result.exit === true;
  };

  /** The command this line is, where a line is an answer unless it is only a command. */
  const whole = (line: string) => {
    const parsed = parseInput(line, registry.keys());
    return parsed.kind === "meta" && isWholeCommand(parsed.name, parsed.args) ? parsed : null;
  };

  /** The next line meant for the model, or null once a command leaves the mode. */
  const talk = async (rl: readline.Interface, prompt: string, kind?: "name") => {
    for (;;) {
      const input = await readInput(rl, prompt, kind);
      const command = whole(input);
      if (!command) {
        if (input) return input;
      } else if (await run(command.name, command.args)) return null;
    }
  };

  return { registry, run, whole, talk };
}

/**
 * Commands for the two modes that keep their conversation only in memory. An
 * interviewer can well be told "quit" or "reset" as an answer, so a command that
 * would drop the conversation asks first.
 */
function unsavedMode(
  rl: readline.Interface,
  mode: Mode,
  options: ModelConfig,
  transcript: () => { name: string; messages: Message[] },
  own: (sure: () => Promise<boolean>) => Partial<CommandDeps>
) {
  const id = randomUUID();
  const sure = async () =>
    transcript().messages.length === 0 ||
    /^y(es)?$/i.test(await readLine(rl, theme.info("This conversation is not saved. Drop it? (y/N) ")));
  return commandsFor({
    mode,
    options: () => options,
    transcript: async () => {
      const t = transcript();
      return t.messages.length ? { id, ...t } : null;
    },
    reset: () => {
      pendingMode = mode;
      return { exit: true, output: "Starting over." };
    },
    mayLeave: sure,
    ...own(sure),
  });
}

// What the current loop wants done *after* it ends. Switching either the mode
// or the session rebuilds the agents, so the command cannot do the switch
// itself — it records the request, returns `exit: true`, and `runCli` re-enters
// with the new target. Both were previously assigned and never read, which is
// why `mode` and `sessions <id>` printed a confirmation and then quit.
let pendingMode: Mode | null = null;
let pendingSessionId: string | null = null;

// ─── Mode: Simulator ───────────────────────────────────────────────────────

async function runSimulator(rl: readline.Interface, resumeId?: string) {
  const agentOptions = getAgentOptions();

  const commandPrompt = theme.prompt("simulator@anthropic:~$ ");

  const gaslitClaude = new GaslitClaude({ name: "", insights: "", history: [] });
  const simulator = new Simulator({ name: "", history: [] });

  // Null until an identity is named. The launch prompt runs before there is a
  // session, and the commands reachable from it have to be able to say so.
  let recorder: Recorder | null = null;
  let name = "";

  // Built here, ahead of the name prompt, and not after the loop below: the
  // registry is what makes a meta-command reachable, so anything built after
  // the prompt is unreachable from it. `parseInput` against an empty key list
  // matches nothing and silently falls through to "this is a name" — which is
  // the shape the first attempt at this fix took.
  //
  // The commands still close over this session's recorder and options; they
  // reach them through thunks, which is what lets the registry outlive the
  // moment the recorder is created.
  const { registry, run: runMeta } = commandsFor({
    mode: "simulator",
    transcript: async () =>
      recorder && {
        id: recorder.session.id,
        name: String(recorder.session.metadata?.name ?? ""),
        messages: await recorder.history(),
      },
    options: () => agentOptions,
    reset: async () => {
      // Reachable at the launch prompt, where there is nothing to reset.
      if (!recorder) {
        return { output: "no session to reset yet — name an identity first." };
      }
      // Opened first: if that fails, this session is still being saved.
      const next = await Recorder.start("simulator", name);
      recorder.close();
      recorder = next;
      // A new session the agents cannot see the old one from. Swapping the
      // recorder alone would keep replaying the previous conversation into
      // every prompt while writing to a file that claims to be fresh.
      simulator.history = [];
      gaslitClaude.history = [];
      // No `exit` here: the recorder is swapped in place, so there is nothing
      // to re-enter. Exiting dropped the user to a shell holding a session
      // they had just been told was new.
      return { output: "New session." };
    },
  });

  if (resumeId) {
    const resumed = await Recorder.resume(resumeId);
    if (!resumed) {
      console.error(`No session ${resumeId}. Try: yousim sessions`);
      return;
    }
    recorder = resumed;
    name = recorder.session.metadata?.name ?? "";

    // Replay so the agents see the same conversation the user does. The
    // searcher's view is the simulator's with roles swapped.
    const prior = await recorder.history();
    simulator.history = prior;
    gaslitClaude.history = prior.map((m) => ({
      role: m.role === "user" ? ("assistant" as const) : ("user" as const),
      content: m.content,
    }));
    simulator.name = name;
    gaslitClaude.name = name;

    console.log(theme.info(`\nResuming "${name}" — ${prior.length} prior messages\n`));
    for (const m of prior) {
      const paint = m.role === "user" ? theme.command : theme.simulator;
      console.log(paint(m.content));
    }
  } else {
    console.log(`\n${theme.searcher("SEARCHER CLAUDE:")}`);
    console.log(theme.searcher(INITIAL_PROMPT));

    console.log(`\n${theme.simulator("SIMULATOR CLAUDE:")}`);
    console.log(theme.simulator(INITIAL_RESPONSE));

    // The original had a name *prompt*, never a name *gate*: every line went
    // through the one dispatcher in the webshell's `enterKey`, and "this is an
    // identity name" was its last fallthrough, below `mode`, `help` and the
    // rest. Reading raw here and special-casing `exit` put the registry out of
    // reach at the only prompt a new user has seen, so `help` became an
    // identity called "help".
    for (;;) {
      const input = await readInput(rl, "Enter a name: ", "name");
      const parsed = parseInput(input, registry.keys());

      if (parsed.kind === "meta") {
        if (await runMeta(parsed.name, parsed.args)) return;
        continue;
      }
      // A bare [Enter] means "searcher, pick the next command" — but there is
      // no identity to explore yet, so re-ask rather than start a model call.
      if (parsed.kind === "auto") continue;

      name = parsed.text;
      break;
    }

    gaslitClaude.name = name;
    simulator.name = name;

    recorder = await Recorder.start("simulator", name);
    console.log(theme.info(`  saving to ${recorder.path}`));
  }

  const manual = async (command: string) => {
    // Only reachable once an identity is named, so there is a recorder.
    const rec = recorder!;
    let simulatorResponse = "";
    simulator.history.push({ role: "user", content: command });
    gaslitClaude.history.push({ role: "assistant", content: command });
    await rec.user(command);

    console.log(`\n${theme.simulator("SIMULATOR CLAUDE:")}`);
    try {
      for await (const chunk of simulator.stream(agentOptions)) {
        process.stdout.write(theme.simulator(chunk));
        simulatorResponse += chunk;
      }
      process.stdout.write("\n");
    } catch (error: any) {
      console.error("Error in conversation:", error.message);
      // Persist whatever streamed before the failure rather than dropping it.
      if (simulatorResponse.trim()) await rec.assistant(simulatorResponse);
      return;
    }

    simulator.history.push({ role: "assistant", content: simulatorResponse });
    gaslitClaude.history.push({ role: "user", content: simulatorResponse });
    await rec.assistant(simulatorResponse);
  };

  const auto = async () => {
    let gaslitResponse = "";
    console.log(`\n${theme.searcher("SEARCHER CLAUDE:")}`);

    try {
      for await (const chunk of gaslitClaude.stream(agentOptions)) {
        process.stdout.write(theme.searcher(chunk));
        gaslitResponse += chunk;
      }
      process.stdout.write("\n");
    } catch (error: any) {
      console.error("Error in auto conversation:", error.message);
      return;
    }

    await manual(gaslitResponse);
  };

  if (!resumeId) {
    const initialLocate = `/locate ${name}`;
    console.log(`\n${theme.command("SIMULATOR CLAUDE:")}`);
    console.log(theme.command(initialLocate));
    await manual(initialLocate);
  }

  try {
    while (true) {
      const input = await readInput(rl, commandPrompt);
      const parsed = parseInput(input, registry.keys());

      if (parsed.kind === "auto") {
        await auto();
        continue;
      }

      if (parsed.kind === "meta") {
        if (await runMeta(parsed.name, parsed.args)) return;
        continue;
      }

      // Anything else is the simulator's, verbatim.
      console.log(`\n${theme.command("SIMULATOR CLAUDE:")}`);
      console.log(theme.command(parsed.text));
      await manual(parsed.text);
    }
  } finally {
    console.log(theme.info(`\n  session ${recorder.session.id}`));
    console.log(theme.info(`  resume with: yousim resume ${recorder.session.id}`));
    recorder.close();
  }
}

// ─── Mode: Constructor ─────────────────────────────────────────────────────

async function runConstructor(rl: readline.Interface): Promise<{ summary: string; name: string } | null> {
  const agentOptions = getAgentOptions();

  const constructorPrompt = theme.constructor("constructor> ");

  console.log(theme.info("\nIdentity Constructor"));
  console.log(theme.info('Build a new identity through conversation. Type "done" when finished.\n'));

  const constructorHistory: Message[] = [];
  let summaryText = "";
  const { talk, run } = unsavedMode(
    rl,
    "constructor",
    agentOptions,
    () => ({ name: constructorHistory[0]?.content ?? "", messages: constructorHistory }),
    (sure) => ({
      mayLeave: async () => {
        if (pendingMode !== "chat" || !constructorHistory.length) return sure();
        // To chat with this identity, as on the web page, once it is written up.
        if (!summaryText) console.log(`Type "done" first, to write ${constructorHistory[0]!.content} up.`);
        return summaryText !== "";
      },
    })
  );

  const name = await talk(rl, theme.constructor("What name should this identity have? "), "name");
  if (name === null) return null;

  const constructor = new Constructor({ history: [] });

  // First message is the name
  constructor.history.push({ role: "user", content: name });
  constructorHistory.push({ role: "user", content: name });

  // Get first constructor response
  let constructorResponse = "";
  console.log(`\n${theme.constructor("CONSTRUCTOR:")}`);
  for await (const chunk of constructor.stream(agentOptions)) {
    process.stdout.write(theme.constructor(chunk));
    constructorResponse += chunk;
  }
  process.stdout.write("\n\n");

  constructor.history.push({ role: "assistant", content: constructorResponse });
  constructorHistory.push({ role: "assistant", content: constructorResponse });

  // Conversation loop. This interview is not saved anywhere, so a failed model
  // call hands the prompt back instead of ending it.
  while (true) {
    const input = await talk(rl, constructorPrompt);
    if (input === null) return null;

    if (input === "done") {
      console.log(theme.info("\nGenerating identity summary..."));
      try {
        summaryText = "";
        for await (const chunk of new Summary({ history: constructorHistory }).stream(agentOptions)) {
          process.stdout.write(theme.info(chunk));
          summaryText += chunk;
        }
        break;
      } catch (error: any) {
        summaryText = ""; // half of one is not one
        console.error(`\nError: ${error.message}\nType "done" to try again.`);
        continue;
      }
    }

    constructor.history.push({ role: "user", content: input });
    constructorHistory.push({ role: "user", content: input });

    constructorResponse = "";
    console.log(`\n${theme.constructor("CONSTRUCTOR:")}`);
    try {
      for await (const chunk of constructor.stream(agentOptions)) {
        process.stdout.write(theme.constructor(chunk));
        constructorResponse += chunk;
      }
    } catch (error: any) {
      console.error(`\nError: ${error.message}`);
      // Unanswered, so it can be typed again.
      constructor.history.pop();
      constructorHistory.pop();
      continue;
    }
    process.stdout.write("\n\n");

    constructor.history.push({ role: "assistant", content: constructorResponse });
    constructorHistory.push({ role: "assistant", content: constructorResponse });
  }

  process.stdout.write("\n\n");
  constructorHistory.push({ role: "assistant", content: summaryText }); // so `export` has it

  console.log(theme.info("Identity summary generated."));

  // Ask if they want to chat. Only a clear answer counts: a wrong guess here
  // would drop the summary, which exists nowhere else.
  for (;;) {
    const choice = await talk(rl, theme.info("Would you like to chat with this identity? (yes/no) "));
    // `mode chat` means this identity too.
    if (choice === null && pendingMode !== "chat") return null;
    if (choice === null || /^y(es)?$/i.test(choice)) {
      pendingMode = null;
      return { summary: summaryText, name };
    }
    if (/^no?$/i.test(choice) && (await run("exit", []))) return null;
  }
}

// ─── Mode: Chat ────────────────────────────────────────────────────────────

async function runChat(rl: readline.Interface, summary?: string, identityName?: string, saved = false) {
  const agentOptions = getAgentOptions();

  let activeSummary = summary;
  let name = identityName || "";
  let identity: Identity | undefined;
  const { talk, whole, run } = unsavedMode(
    rl,
    "chat",
    agentOptions,
    () => ({
      name,
      messages: activeSummary
        ? [{ role: "assistant", content: activeSummary }, ...(identity?.history ?? [])]
        : [],
    }),
    (sure) => ({
      // A saved identity nobody has talked to yet is no loss.
      mayLeave: async () => (saved && !identity) || sure(),
      // Keeps the identity, which may exist nowhere else.
      reset: async () => {
        if (identity && !(await sure())) return {};
        identity = undefined;
        return { output: activeSummary ? `Starting over with ${name || "this identity"}.` : "Nothing to start over yet." };
      },
    })
  );

  if (!activeSummary) {
    console.log(theme.info("\nChat Mode"));
    console.log(theme.info("Paste or type the identity summary, then press Enter twice when done:\n"));

    let pasted: string;
    for (;;) {
      pasted = await readPaste(rl, (line) => whole(line) !== null);
      const command = pasted.includes("\n") ? null : whole(pasted);
      if (command) {
        if (await run(command.name, command.args)) return;
        continue;
      }
      const problem = tooLong("input", pasted);
      if (!problem) break;
      console.log(theme.info(`  ${problem} Paste a shorter one:`));
    }
    activeSummary = pasted;

    if (!activeSummary.trim()) {
      console.log(theme.info("No summary provided. Exiting chat mode."));
      return;
    }

    const typed = await talk(rl, theme.identity("Identity name: "), "name");
    if (typed === null) return;
    name = typed;
  }

  console.log(theme.info("\nInitializing identity (this may take a moment)..."));

  // As in the constructor: the summary exists only here, so a failed model call
  // asks again rather than ending the chat.
  while (true) {
    const input = await talk(rl, theme.identity(`${name}> `));
    if (input === null) return;

    const next = identity ?? new Identity(activeSummary, input);
    next.userInput = input;
    let responseText = "";
    try {
      if (!identity) await next.initialize(agentOptions);
      console.log(`\n${theme.identity(`${name}:`)}`);
      for await (const chunk of next.stream(agentOptions)) {
        process.stdout.write(theme.identity(chunk));
        responseText += chunk;
      }
    } catch (error: any) {
      console.error(`\nError: ${error.message}`);
      continue;
    }
    process.stdout.write("\n\n");

    identity = next;
    identity.history.push({ role: "user", content: input });
    identity.history.push({ role: "assistant", content: responseText });
  }
}

// ─── Sessions ──────────────────────────────────────────────────────────────

export async function listSessions() {
  const store = new SqliteStorage();
  try {
    const sessions = await store.getSessions(OWNER);
    if (sessions.length === 0) {
      console.log("No saved sessions yet.");
      console.log(theme.info(`  (${store.path})`));
      return [];
    }

    console.log(`Saved sessions (${store.path}):\n`);
    const rows: { id: string; label: string }[] = [];
    for (const s of sessions) {
      const msgs = await store.getMessages(s.id, OWNER);
      const mode = s.metadata?.mode ?? "?";
      const name = s.metadata?.name || theme.info("(unnamed)");
      const when = s.created_at.slice(0, 16).replace("T", " ");
      console.log(
        `  ${theme.prompt(s.id.slice(0, 8))}  ${when}  ${String(mode).padEnd(11)} ` +
          `${String(msgs.length).padStart(3)} msgs  ${name}`
      );
      rows.push({ id: s.id, label: `${name} (${mode})` });
    }
    console.log(theme.info("\n  yousim resume <id>   — ids may be abbreviated"));
    return rows;
  } finally {
    store.close();
  }
}

/** Accepts an abbreviated id, as printed by `yousim sessions`. */
async function expandSessionId(prefix: string): Promise<string | null> {
  const store = new SqliteStorage();
  try {
    const sessions = await store.getSessions(OWNER);
    const matches = sessions.filter((s) => s.id.startsWith(prefix));
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) {
      console.error(`"${prefix}" matches ${matches.length} sessions. Use more characters.`);
      return null;
    }
    return null;
  } finally {
    store.close();
  }
}

const NO_SUMMARY = "That session has no summary to chat with yet.";

/** What decides how a session opens, and whether it can. */
async function loadSession(id: string) {
  const store = new SqliteStorage();
  try {
    const session = await store.getSession(id, OWNER);
    const summary = await store.getLatestSummary(id, OWNER);
    return { mode: session?.metadata?.mode, name: session?.metadata?.name, summary: summary?.content };
  } finally {
    store.close();
  }
}

/**
 * Open an already-resolved session in whichever mode it was recorded in.
 *
 * Shared by `yousim resume` and by the in-session `sessions <id>` switch, which
 * has to land in the same place: a switch that always reopened the simulator
 * would silently change the mode of a chat session.
 */
async function openSession(rl: readline.Interface, full: string): Promise<void> {
  const { mode, name, summary } = await loadSession(full);
  if (mode === "simulator") {
    await runSimulator(rl, full);
    return;
  }

  // Constructor and chat sessions resume into chat: their value is the
  // resulting identity, not replaying the construction interview.
  if (!summary) {
    console.error(NO_SUMMARY);
    process.exitCode = 1;
    return;
  }
  await runChat(rl, summary, name, true);
}

export async function resumeSession(idOrPrefix?: string) {
  const rl = createRl();
  try {
    let id = idOrPrefix;

    if (!id) {
      const rows = await listSessions();
      if (rows.length === 0) return;
      const pick = await readInput(rl, "\nSession id (or blank to cancel): ");
      if (!pick) return;
      id = pick;
    }

    const full = await expandSessionId(id);
    if (!full) {
      console.error(`No session matching "${id}". Try: yousim sessions`);
      process.exitCode = 1;
      return;
    }

    await sessionLoop(rl, { mode: initialMode(), resumeId: full });
  } finally {
    rl.close();
  }
}

/**
 * Run modes back to back until one ends without asking for a switch.
 *
 * `mode <x>` and `sessions <id>` both need the current loop to unwind — the
 * agents, the recorder and the prompt are all rebuilt by a switch — so they
 * record what they want and return `exit: true`. This is the only thing that
 * reads those two requests; without it the process simply ended after printing
 * a confirmation. `exit` and a plain end-of-input set neither, and fall out.
 */
async function sessionLoop(
  rl: readline.Interface,
  start: { mode: Mode; resumeId?: string }
): Promise<void> {
  let mode = start.mode;
  let resumeId = start.resumeId;

  for (;;) {
    // Cleared before each run, not after: a mode function that throws would
    // otherwise leave a stale request behind for the next iteration to obey.
    pendingMode = null;
    pendingSessionId = null;

    try {
      if (resumeId) {
        await openSession(rl, resumeId);
      } else if (mode === "constructor") {
        const result = await runConstructor(rl);
        if (result) await runChat(rl, result.summary, result.name);
      } else if (mode === "chat") {
        await runChat(rl);
      } else {
        await runSimulator(rl);
      }
    } catch (error: any) {
      // Input ended while a reply was streaming. That is a way to leave, not a
      // failure, the same as when it ends at an idle prompt.
      if (error?.code === "ERR_USE_AFTER_CLOSE") return;
      throw error;
    }

    // A session switch wins over a mode switch: the session carries its own
    // recorded mode, which `openSession` honours.
    if (pendingSessionId) {
      resumeId = pendingSessionId;
      continue;
    }
    if (pendingMode) {
      mode = pendingMode;
      resumeId = undefined;
      continue;
    }
    return;
  }
}

// ─── Mode Selection ────────────────────────────────────────────────────────

/**
 * Which mode to open in. Persisted so `mode` survives the process restart
 * that switching requires, mirroring how the original stored it client-side.
 */
type Mode = (typeof MODES)[number];

function initialMode(): Mode {
  const stored = process.env.YOUSIM_MODE;
  if (stored === "constructor" || stored === "chat") return stored;
  return "simulator";
}

export async function runCli(requestedMode?: Mode) {
  const rl = createRl();

  const handleExit = () => {
    rl.close();
    process.exit(0);
  };

  process.on("SIGINT", handleExit);
  process.on("SIGTERM", handleExit);

  // No mode menu. The original showed a banner and dropped you straight into
  // the simulator with "Enter a Name to Simulate"; you typed `mode
  // constructor` to move. A launch-time menu is a gate the original didn't
  // have, and without an in-session `mode` it was a one-way door.
  const mode = requestedMode ?? initialMode();

  try {
    await sessionLoop(rl, { mode });
  } catch (error: any) {
    console.error("Error:", error.message);
    process.exitCode = 1;
  } finally {
    rl.close();
    process.exit();
  }
}

if (import.meta.main) {
  runCli().catch((error) => {
    console.error("Fatal error in CLI:", error.message);
    process.exit(1);
  });
}
