import { expect, test } from "bun:test";
import { parseInput } from "@yousim/core";
import { commandNames } from "../../../web/src/config";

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
