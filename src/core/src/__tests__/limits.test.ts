import { expect, test } from "bun:test";
import { MAX_INPUT_LENGTH, MAX_NAME_LENGTH, tooLong } from "../limits";

test("text exactly at the limit is accepted, one more character is not", () => {
  for (const [kind, max] of [["name", MAX_NAME_LENGTH], ["input", MAX_INPUT_LENGTH]] as const) {
    expect(tooLong(kind, "x".repeat(max))).toBeUndefined();
    expect(tooLong(kind, "x".repeat(max + 1))).toBeDefined();
  }
});

test("the refusal states the limit and the actual length", () => {
  const reason = tooLong("name", "x".repeat(146_854));
  expect(reason).toContain("146854");
  expect(reason).toContain(String(MAX_NAME_LENGTH));
});
