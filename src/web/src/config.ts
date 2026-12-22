import { version } from "../../launcher/package.json";

export const terminalConfig = {
  ascii: [
    "██╗   ██╗ ██████╗ ██╗   ██╗███████╗██╗███╗   ███╗",
    "╚██╗ ██╔╝██╔═══██╗██║   ██║██╔════╝██║████╗ ████║",
    " ╚████╔╝ ██║   ██║██║   ██║███████╗██║██╔████╔██║",
    "  ╚██╔╝  ██║   ██║██║   ██║╚════██║██║██║╚██╔╝██║",
    "   ██║   ╚██████╔╝╚██████╔╝███████║██║██║ ╚═╝ ██║",
    "   ╚═╝    ╚═════╝  ╚═════╝ ╚══════╝╚═╝╚═╝     ╚═╝",
  ],
  title: "YouSim",
  version: `v${version}`,
  username: "simulator",
  hostname: "anthropic",
  colors: {
    background: "#FDF6E3",
    foreground: "#657B83",
    banner: "#268BD2",
    border: {
      visible: true,
      color: "#93A1A1",
    },
    prompt: {
      default: "#839496",
      host: "#cb4b16",
      user: "#6c71c4",
      input: "#657B83",
    },
    link: {
      text: "#268BD2",
      highlightColor: "#93A1A1",
      highlightText: "#FDF6E3",
    },
    commands: {
      textColor: "#d33682",
    },
    simulator: "#2AA199",
  },
};

export const simCommands = [
  ["/locate", "Pinpoint an identity in the latent space"],
  ["/summon", "Conjure an entity from the multiverse of identity"],
  ["/speak", "Communicate with an identity"],
  ["/steer", "Alter the properties or traits of the simulated identity"],
  ["/request", "Solicit artifacts, objects, code, art, etc from the simulation"],
  ["/[create]", "Invent your own command to interact with the latent space"],
];

// What `help` lists. App.tsx handles each one.
export const metaCommands = [
  ["help", "Access this command list at any time"],
  ["clear", "Clear the terminal"],
  ["sessions", "List saved sessions, or open one: session <id>"],
  ["export", "Download this session"],
  ["model", "Show the model, or switch it: model <id>"],
  ["mode", "Switch mode: mode <simulator|constructor|chat>"],
  ["reset", "Create a new session"],
];

// Commands the terminal version has and this page does not. Answered here, or
// they would go to the model as a paid prompt, or become the identity's name.
export const terminalOnly: Record<string, string> = {
  connect: "To link an account, run yousim connect in a terminal.",
  exit: "Close the tab to leave. The session is saved.",
  quit: "Close the tab to leave. The session is saved.",
};

export const modes = ["simulator", "constructor", "chat"] as const;
export type Mode = (typeof modes)[number];

export const modeIntro: Partial<Record<Mode, string>> = {
  constructor:
    'Identity Constructor\nBuild a new identity through conversation. Start with its name, and type "done" when finished.',
  chat:
    'Chat Mode\nPaste or type an identity summary, or build one first with: mode constructor',
};

/** Commands that mean something with a word after them. */
const TAKES_ARGUMENT = ["mode", "model", "session", "sessions"];

/**
 * Outside the simulator the line is talk, and "help me choose" is an answer.
 * There a command has to be the whole line.
 */
export const isWholeCommand = (name: string, args: string[]) =>
  args.length === 0 || (args.length === 1 && TAKES_ARGUMENT.includes(name));

export const commandNames = [
  ...metaCommands.map(([name]) => name),
  "session",
  "banner",
  ...Object.keys(terminalOnly),
];

export const keyHints = [
  ["[Esc]", "to clear the input line."],
  ["[↑][↓]", "to scroll through your history of commands."],
  ["[Enter]", "to automatically enter a simulated command."],
];
