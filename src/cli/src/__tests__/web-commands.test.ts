import { expect, test } from "bun:test";
import { buildRegistry, parseInput } from "@yousim/core";
import { baseCommands } from "../cli";
import { commandNames } from "../../../web/src/config";

test("the web page answers every CLI command instead of sending it to the model", () => {
  // Building the list runs nothing, so it needs no real dependencies.
  const cli = [...buildRegistry(baseCommands({} as never)).keys()];
  expect(cli).toContain("sessions");
  const sent = cli.filter((name) => parseInput(name, commandNames).kind !== "meta");
  expect(sent).toEqual([]);
});
