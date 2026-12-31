import { clearCache } from "./cache.ts";
import { resolveAlias } from "./config.ts";
import { APP } from "./constants.ts";
import { parseModelString } from "./cost.ts";
import { CliError } from "./errors.ts";
import { detectLocalModels, listModels } from "./models.ts";
import { loadCliConfig } from "./options.ts";

export const MODELS_USAGE = `Usage: ai-pipe models [provider]

List advertised model IDs for a provider. With no provider, the
default model's provider is used.

Options:
  --detect  Probe configured and local endpoints and skip unreachable ones.
            Use without a provider argument.`;

export const CACHE_USAGE = `Usage: ai-pipe cache clear

Delete all cached responses.`;

export const INIT_USAGE = `Usage: ai-pipe init

Run the interactive setup wizard. It asks which providers to
configure, collects API keys, and writes config.json and
apiKeys.json under ~/.ai-pipe/.`;

/** Handle `models [provider]`. Throws `CliError` for usage errors. */
export async function handleModelsCommand(
  args: string[],
  options: { detect?: boolean; config?: string } = {},
): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(MODELS_USAGE);
    return;
  }
  const config = await loadCliConfig(options.config);
  const defaultModel = resolveAlias(config, config.model ?? APP.defaultModel);
  const provider = args[0] ?? parseModelString(defaultModel).provider;
  if (args.length > 1) {
    throw new CliError("Usage: ai-pipe models [provider]", { code: "usage" });
  }
  if (options.detect && args[0]) {
    throw new CliError("Use models --detect without a provider.", {
      code: "usage",
    });
  }
  const models = options.detect
    ? await detectLocalModels(config)
    : await listModels(provider, config);
  if (models.length > 0) process.stdout.write(`${models.join("\n")}\n`);
}

/** Handle `cache clear`. Throws `CliError` for usage errors. */
export async function handleCacheCommand(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(CACHE_USAGE);
    return;
  }
  if (args.length !== 1 || args[0] !== "clear") {
    throw new CliError("Usage: ai-pipe cache clear", { code: "usage" });
  }
  const removed = await clearCache();
  console.log(`Removed ${removed} cached response${removed === 1 ? "" : "s"}.`);
}
