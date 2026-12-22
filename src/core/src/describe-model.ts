import { listCredentials } from "./credentials";
import { MODEL_PRESETS, checkModelId } from "./models";
import type { Provider } from "./model";

/** What `model` prints, in the CLI and on the web page. */
export function describeModel(provider: Provider, model: string): string {
  const baseUrl = process.env.OPENAI_BASE_URL;
  const endpoint = provider === "openai" && baseUrl ? baseUrl : provider;
  const notes: string[] = [];

  // MODEL is global while ids are provider-namespaced, so a name set
  // for one provider leaks to another and fails opaquely at request
  // time. Surfaced here rather than at startup: this is where someone
  // is actually asking about the model.
  const check = checkModelId(provider, model);
  if (!check.ok) notes.push(`  warning: ${check.reason}`);

  const connected = listCredentials().map((c) => c.provider);
  if (process.env.PROVIDER && connected.length && !connected.includes(provider)) {
    notes.push(
      `  note: connected to ${connected.join(", ")}, but PROVIDER=${provider} is set.` +
        ` Run "yousim config" to see which layer won.`
    );
  }

  return [
    `provider: ${provider}`,
    `model:    ${model}`,
    `endpoint: ${endpoint}`,
    ...notes,
    "",
    `presets for ${provider}:`,
    ...(MODEL_PRESETS[provider] ?? []).map(
      (m) => `  ${m.id === model ? "*" : " "} ${m.id}` + `\n      ${m.note}`
    ),
    "",
    "switch with: model <id>",
  ].join("\n");
}
