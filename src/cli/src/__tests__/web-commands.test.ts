import { expect, test } from "bun:test";
import { parseInput } from "@yousim/core";
import { commandNames, isWholeCommand } from "../../../web/src/config";

test("the web page answers every CLI command instead of sending it to the model", () => {
  // In a child: importing the CLI connects saved accounts for the whole process.
  // Building the list runs nothing, so it needs no real dependencies.
  const list = `
    import { buildRegistry } from "@yousim/core";
    import { baseCommands } from "../cli";
    console.log(JSON.stringify([...buildRegistry(baseCommands({})).keys()]));`;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", list], { cwd: import.meta.dir });
  const cli: string[] = JSON.parse(child.stdout.toString());
  expect(cli).toContain("sessions");
  const sent = cli.filter((name) => parseInput(name, commandNames).kind !== "meta");
  expect(sent).toEqual([]);
}, 30_000);

test("in constructor and chat, an answer that starts with a command word is still an answer", () => {
  const isCommand = (line: string) => {
    const parsed = parseInput(line, commandNames);
    return parsed.kind === "meta" && isWholeCommand(parsed.name, parsed.args);
  };
  for (const line of ["model trains", "Model 3", "Session musician", "help me choose", "mode dark", "reset it all"]) {
    expect({ line, command: isCommand(line) }).toEqual({ line, command: false });
  }
  for (const line of ["help", "mode chat", "model gpt-4o", "model llama3.1:8b", "model meta-llama/llama-3.3-70b-instruct", "session 1e4ad4d4"]) {
    expect({ line, command: isCommand(line) }).toEqual({ line, command: true });
  }
});
