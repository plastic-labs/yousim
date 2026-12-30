/**
 * What the agents send, and what happens when the provider lets them down.
 *
 * The AI SDK does not reject on a provider failure: it reports on the side and
 * the text ends early or empty. None of this shows unless a test makes it fail.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Constructor, GaslitClaude, Identity, Simulator, Summary, SummaryFollowUp } from "../agents";
import { INITIAL_PROMPT, INITIAL_RESPONSE } from "../simulate";
import { startFakeProvider, type FakeProvider } from "../../../cli/src/__tests__/fake-provider";

let fake: FakeProvider;
beforeEach(() => {
  fake = startFakeProvider();
});
afterEach(() => fake.stop());

const options = () => ({
  provider: "openai" as const,
  model: "fake-model",
  apiKey: "not-a-real-key",
  baseURL: fake.url,
});
const history = [{ role: "user" as const, content: "HISTORY" }];
const reply = () => new Simulator({ name: "Ada", history }).stream(options());

/** The text that arrived, and the error that ended it. */
async function read(stream: AsyncIterable<string>) {
  let text = "";
  try {
    for await (const chunk of stream) text += chunk;
  } catch (error) {
    return { text, error: (error as Error).message };
  }
  return { text, error: null };
}

describe("provider failures", () => {
  test.each([
    [401, /rejected the credential/],
    [402, /out of credit/],
    [404, /model isn't available/],
    [429, /Rate limited/], // these two are retried, which wraps the error
    [503, /server error/],
  ])("a %i is explained", async (status, message) => {
    fake.status = status;
    const { text, error } = await read(reply());
    expect(text).toBe("");
    expect(error).toMatch(message);
  });

  test("an empty reply is an error, not a blank turn", async () => {
    for (fake.reply of ["", " \n"]) {
      expect(await read(reply())).toEqual({
        text: fake.reply,
        error: "The model returned an empty reply. Try again.",
      });
    }
  });

  test.each(["error", "drop"] as const)("a reply cut off by %s keeps what arrived", async (how) => {
    fake.reply = "partial";
    fake.failMidway = how;
    const { text, error } = await read(reply());
    expect(text).toBe("partial");
    expect(error).toMatch(/^The response was cut short\./);
  });

  test("a caller that stops reading stops the provider", async () => {
    fake.reply = "partial";
    fake.failMidway = "endless";
    for await (const _ of reply()) break;
    for (let i = 0; i < 50 && !fake.hangups; i++) await Bun.sleep(20);
    expect(fake.hangups).toBe(1);
  });

  test("a failure while an identity is prepared is not swallowed", async () => {
    fake.status = 401;
    await expect(new Identity("SUMMARY", "hi").initialize(options())).rejects.toThrow(
      /rejected the credential/
    );
  });
});

/**
 * The prompts are the product, and an edit to one breaks nothing else. If this
 * fails on purpose, read the diff of the prompt and paste in the new hash.
 */
describe("prompts", () => {
  /** Every request an agent makes, as the provider receives it. */
  async function sent(run: () => Promise<unknown>) {
    fake.reply = "*nods* REPLY";
    await run();
    return createHash("sha256")
      .update(JSON.stringify(fake.calls.map((c) => c.messages)))
      .digest("hex")
      .slice(0, 16);
  }

  const agents: [string, string, () => Promise<unknown>][] = [
    ["searcher", "fbeb996685e42eb7", () => read(new GaslitClaude({ name: "Ada", insights: "INSIGHTS", history }).stream(options()))],
    ["simulator", "1082c8a98175fed3", () => read(reply())],
    ["constructor", "1377053e973fdcb0", () => read(new Constructor({ history }).stream(options()))],
    ["summary", "33137f9da49009f7", () => new Summary({ history }).generate(options())],
    ["follow-up", "840435a300c53f89", () => new SummaryFollowUp({ summary: "SUMMARY", agentMessage: "AGENT" }).generate(options())],
    [
      "identity",
      "e3c0126234d19a69",
      async () => {
        const identity = new Identity("SUMMARY", "hi");
        await identity.initialize(options());
        await read(identity.stream(options()));
      },
    ],
  ];

  test.each(agents)("%s", async (_name, hash, run) => {
    expect(await sent(run)).toBe(hash);
  });

  test("a streamed summary asks for the same thing as a generated one", async () => {
    await new Summary({ history }).generate(options());
    await read(new Summary({ history }).stream(options()));
    expect(fake.calls[1]!.messages).toEqual(fake.calls[0]!.messages);
  });

  test("a prompt kept by an older version does not repeat the first message", async () => {
    const kept = new Identity("SUMMARY", "").getPrompt();
    kept[6]!.content += "FIRST";
    const identity = new Identity("SUMMARY", "SECOND", kept);
    identity.history = [
      { role: "user", content: "FIRST" },
      { role: "assistant", content: "REPLY" },
    ];
    await read(identity.stream(options()));
    expect(JSON.stringify(fake.calls[0]!.messages).split("FIRST")).toHaveLength(2);
  });

  test("opening text", () => {
    const hash = createHash("sha256").update(INITIAL_PROMPT + INITIAL_RESPONSE).digest("hex");
    expect(hash.slice(0, 16)).toBe("b06dff8cebdafcea");
  });
});
