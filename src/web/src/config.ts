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

// Only what App.tsx handles: anything else typed is sent to the simulator.
export const metaCommands = [
  ["help", "Access this command list at any time"],
  ["clear", "Clear the terminal"],
  ["reset", "Create a new session"],
];

export const keyHints = [
  ["[Esc]", "to clear the input line."],
  ["[↑][↓]", "to scroll through your history of commands."],
  ["[Enter]", "to automatically enter a simulated command."],
];
