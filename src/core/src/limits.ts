/** Identity names are spliced into every prompt, so they stay short. */
export const MAX_NAME_LENGTH = 200;

/** One command, message or pasted summary: roughly 8k tokens. */
export const MAX_INPUT_LENGTH = 32_000;

/**
 * Why this text cannot be sent, or undefined when it can.
 *
 * Refused rather than truncated: a cut-off paste still costs a model call and
 * answers something the user did not write.
 */
export function tooLong(kind: "name" | "input", text: string): string | undefined {
  const max = kind === "name" ? MAX_NAME_LENGTH : MAX_INPUT_LENGTH;
  if (text.length <= max) return undefined;
  return `That ${kind} is too long: ${text.length} characters, and the limit is ${max}.`;
}
