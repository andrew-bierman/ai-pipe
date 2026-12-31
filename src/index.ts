#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { join } from "node:path";
import type { ToolSet } from "ai";
import {
  defineCommand,
  type ParsedArgs,
  renderUsage,
  runMain,
  showUsage,
} from "citty";

import pkg from "../package.json";
import { buildCacheKey } from "./cache.ts";
import { type ChainStep, executeChain, loadChainConfig } from "./chain.ts";
import { startChat } from "./chat.ts";
import { CLI_ARGS, CLI_SUBCOMMANDS } from "./cli-meta.ts";
import { generateCompletions } from "./completions.ts";
import {
  type Config,
  DEFAULT_CONFIG_DIR,
  getGenerationSettings,
  listRoles,
  loadRole,
  resolveAlias,
} from "./config.ts";
import { handleConfigCommand } from "./config-commands.ts";
import { APP } from "./constants.ts";
import { parseModelString } from "./cost.ts";
import {
  formatConfigDiagnostics,
  formatModelDiagnostics,
  injectApiKeys,
} from "./diagnostics.ts";
import {
  type DiffOptions,
  formatDiffJson,
  formatDiffResults,
  runDiff,
} from "./diff.ts";
import { loadEnvFile } from "./env-file.ts";
import { reportCliError } from "./errors.ts";
import {
  type AnySource,
  buildJsonOutput,
  type ExecutePromptParams,
  executePrompt,
  extractSources,
  formatError,
  formatSourcesText,
  type JsonOutput,
  JsonOutputSchema,
} from "./execute.ts";
import { formatOutput } from "./formats.ts";
import { runInit } from "./init.ts";
import {
  type BuildPromptOptions,
  buildPrompt,
  loadAsDataUrl,
  readFiles,
  readImages,
  readStdin,
} from "./input.ts";
import {
  assertConfigDir,
  assertPriced,
  fail,
  handleOutputErrors,
  readOrFail,
  runInterruptible,
} from "./lifecycle.ts";
import { renderMarkdown } from "./markdown.ts";
import { loadMCPConfig, MCPManager } from "./mcp.ts";
import {
  buildPartPatches,
  createPartPatchFetch,
  getMediaType,
  listSlicingFlags,
  type MediaFile,
  type PartPatch,
  readMediaFiles,
  toFileParts,
} from "./media.ts";
import { GEMMA4_PRESETS, listModels } from "./models.ts";
import {
  type CLIOptions,
  CLIOptionsSchema,
  findFlagConflict,
  findMissingValues,
  findRepeatedSlicingFlags,
  findUnknownFlags,
  loadCliConfig,
  parseNumber,
  parseRepeatableFlag,
  type RequestOptions,
  resolveOptions,
  resolveRequestOptions,
} from "./options.ts";
import { PluginManager } from "./plugins.ts";
import {
  getModelCacheScope,
  printProviders,
  resolveModel,
} from "./provider.ts";
import {
  type HistoryMessage,
  HistoryMessageSchema,
  HistorySchema,
  loadHistory,
  type OpenSession,
  openSession,
  sanitizeSessionName,
  saveHistory,
} from "./session.ts";
import { handleSessionCommand } from "./session-commands.ts";
import { printResponseStats } from "./stats.ts";
import {
  loadStructuredOutput,
  type StructuredOutput,
} from "./structured-output.ts";
import {
  handleCacheCommand,
  handleModelsCommand,
  INIT_USAGE,
} from "./subcommands.ts";
import {
  listTemplates,
  loadTemplate,
  renderPromptTemplate,
} from "./templates.ts";
import { sanitizeForTerminal } from "./terminal.ts";
import { buildStaticTools, loadToolsConfig } from "./tools.ts";
import { checkForUpdates } from "./update.ts";

export {
  formatConfigDiagnostics,
  formatModelDiagnostics,
  injectApiKeys,
  type VerboseConfigDiagnosticsInput,
  type VerboseModelDiagnosticsInput,
} from "./diagnostics.ts";
export {
  CliError,
  type CliErrorCode,
  formatCliError,
  isCliError,
  reportCliError,
  toCliError,
} from "./errors.ts";
export {
  handleSessionCommand,
  type SessionCommandOptions,
} from "./session-commands.ts";
export {
  handleCacheCommand,
  handleModelsCommand,
} from "./subcommands.ts";
export {
  type AnySource,
  type BuildPromptOptions,
  buildJsonOutput,
  buildPrompt,
  type CLIOptions,
  CLIOptionsSchema,
  extractSources,
  formatSourcesText,
  type HistoryMessage,
  HistoryMessageSchema,
  HistorySchema,
  type JsonOutput,
  JsonOutputSchema,
  loadAsDataUrl,
  loadHistory,
  readFiles,
  readImages,
  resolveOptions,
  sanitizeSessionName,
  saveHistory,
};

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";

async function runAction(
  promptArgs: string[],
  rawOpts: Record<string, unknown>,
): Promise<void> {
  const parsed = CLIOptionsSchema.safeParse(rawOpts);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      fail(`Invalid option "${issue.path.join(".")}": ${issue.message}`);
    }
    fail("Invalid options.");
  }
  const opts = parsed.data;
  const allowedTools = opts.agentTools?.split(",").map((name) => name.trim());
  if (opts.agent) {
    if (!opts.mcp || !allowedTools?.length || allowedTools.includes("")) {
      fail(
        "--agent requires --mcp and a comma-separated --agent-tools allowlist.",
      );
    }
    if (opts.chat || opts.chain || opts.diff || opts.tools) {
      fail(
        "--agent is a one-shot mode and cannot be combined with --chat, --chain, --diff, or --tools.",
      );
    }
  } else if (opts.agentTools !== undefined || opts.agentSteps !== undefined) {
    fail("--agent-tools and --agent-steps require --agent.");
  } else if (opts.mcp) {
    fail(
      "--mcp requires --agent. Without --agent, there is no --agent-tools allowlist and every MCP tool would be exposed with execute().",
    );
  }

  const conflict = findFlagConflict(opts, promptArgs.length > 0);
  if (conflict) fail(conflict);

  const configDir = opts.config ?? DEFAULT_CONFIG_DIR;

  // Handle info flags first
  if (opts.providers) {
    let config: Config;
    try {
      config = await loadCliConfig(opts.config);
    } catch (err: unknown) {
      reportCliError(err);
    }
    injectApiKeys(config);
    printProviders(config.customProviders);
    return;
  }

  if (opts.completions) {
    try {
      process.stdout.write(`${generateCompletions(opts.completions)}\n`);
      return;
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  // List available roles
  if (opts.roles) {
    const roles = await listRoles(configDir);
    const rolesDir = join(configDir, "roles", "/");
    if (roles.length === 0) {
      console.log(`No roles found. Create role files in ${rolesDir}`);
      console.log(`Example: ${rolesDir}reviewer.md`);
    } else {
      console.log("Available roles:");
      for (const role of roles) {
        console.log(`  - ${role}`);
      }
    }
    return;
  }

  // List available templates
  if (opts.templates) {
    const templates = await listTemplates(configDir);
    const templatesDir = join(configDir, "templates", "/");
    if (templates.length === 0) {
      console.log(
        `No templates found. Create template files in ${templatesDir}`,
      );
      console.log(`Example: ${templatesDir}review.md`);
    } else {
      console.log("Available templates:");
      for (const template of templates) {
        console.log(`  - ${template}`);
      }
    }
    return;
  }

  let structuredOutput: StructuredOutput | undefined;
  if (opts.schema !== undefined) {
    if (
      opts.chat ||
      opts.diff ||
      opts.chain ||
      opts.json ||
      opts.raw ||
      opts.format ||
      opts.markdown
    ) {
      fail(
        "--schema is for single prompts and cannot be combined with --chat, --diff, --chain, --json, --raw, --format, or --markdown.",
      );
    }
    try {
      structuredOutput = await loadStructuredOutput(opts.schema);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  let config: Config;
  try {
    config = await loadCliConfig(opts.config);
  } catch (err: unknown) {
    reportCliError(err);
  }

  const apiKeyEnvVars = injectApiKeys(config);

  if (opts.verbose) {
    const [configLoaded, apiKeysLoaded] = await Promise.all([
      Bun.file(join(configDir, APP.configFile)).exists(),
      Bun.file(join(configDir, APP.apiKeysFile)).exists(),
    ]);
    process.stderr.write(
      formatConfigDiagnostics({ configDir, configLoaded, apiKeysLoaded }),
    );
  }

  // In chat mode, skip stdin/prompt reading — input comes from the REPL
  const hasStdin = !opts.chat && !process.stdin.isTTY;
  const argPrompt = promptArgs.length > 0 ? promptArgs.join(" ") : null;
  const stdinContent = hasStdin ? await readOrFail(readStdin()) : null;

  // Gemini reads PDFs, Office files, audio and video itself. Every other file
  // is added to the prompt as text.
  let readsMedia = false;
  if (!opts.chat && !opts.diff && !opts.chain) {
    try {
      const target = resolveAlias(
        config,
        opts.model ?? config.model ?? APP.defaultModel,
      );
      const { provider } = parseModelString(target);
      readsMedia =
        (provider === "google" || provider === "vertex") &&
        !Object.hasOwn(config.customProviders ?? {}, provider);
      const slicingFlags = listSlicingFlags(opts);
      if (slicingFlags.length > 0 && !readsMedia) {
        throw new Error(
          `${slicingFlags.join(", ")} can only be used with google/ and vertex/ models, not ${target}.`,
        );
      }
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }
  const isMedia = (path: string) =>
    readsMedia && getMediaType(path) !== undefined;
  const textPaths = opts.file?.filter((path) => !isMedia(path)) ?? [];

  let fileContent: string | null = null;
  let mediaFiles: MediaFile[] = [];
  try {
    fileContent = textPaths.length ? await readFiles(textPaths) : null;
    mediaFiles = await readMediaFiles(opts.file?.filter(isMedia) ?? []);
  } catch (err: unknown) {
    fail(formatError(err));
  }

  let images: { url: string }[] = [];
  try {
    images = opts.image?.length ? await readImages(opts.image) : [];
  } catch (err: unknown) {
    fail(formatError(err));
  }

  let partPatches: PartPatch[] = [];
  if (readsMedia) {
    try {
      partPatches = buildPartPatches(opts, mediaFiles, images);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  let prompt = buildPrompt({ prompt: argPrompt, fileContent, stdinContent });

  // Apply template if --template is set
  if (opts.template) {
    const templateContent = await readOrFail(
      loadTemplate(opts.template, configDir),
    );
    if (templateContent !== null) {
      prompt = renderPromptTemplate(templateContent, prompt);
    } else {
      const templateFilename = opts.template.endsWith(".md")
        ? opts.template
        : `${opts.template}.md`;
      fail(
        `Template "${opts.template}" not found. Create it at ${join(configDir, "templates", templateFilename)} or run "ai-pipe --templates" to see available templates.`,
      );
    }
  }

  if (
    !opts.chat &&
    !opts.diff &&
    !prompt &&
    images.length === 0 &&
    mediaFiles.length === 0
  ) {
    // Help text would be taken for the answer by whatever reads stdout.
    if (hasStdin) {
      fail(
        'No prompt: stdin was empty and none was given. Run "ai-pipe --help" for usage.',
      );
    }
    await showUsage(mainCommand);
    process.exit(0);
  }

  // --system takes precedence over --role. Both override configured prompts.
  let explicitSystem = opts.system;
  if (opts.role && opts.system === undefined) {
    const roleContent = await readOrFail(loadRole(opts.role, configDir));
    if (roleContent === null) {
      const roleFilename = opts.role.endsWith(".md")
        ? opts.role
        : `${opts.role}.md`;
      fail(
        `Role "${opts.role}" not found. Create it at ${join(configDir, "roles", roleFilename)} or run "ai-pipe --roles" to see available roles.`,
      );
    }
    explicitSystem = roleContent;
  }
  const requestOptionsFor = (model: string): RequestOptions =>
    resolveRequestOptions(model, { ...opts, system: explicitSystem }, config);

  // Handle --diff: compare multiple models for the same prompt
  if (opts.diff) {
    let models: string[];
    try {
      models = opts.diff
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
        .map((m) => resolveAlias(config, m));
    } catch (err: unknown) {
      fail(formatError(err));
    }

    if (models.length < 2) {
      fail(
        '--diff requires at least 2 comma-separated models (e.g., --diff "openai/gpt-4o,anthropic/claude-sonnet-4-5")',
      );
    }

    if (!prompt) {
      fail("--diff requires a prompt.");
    }

    const diffOptions: DiffOptions = {
      models,
      customProviders: config.customProviders,
      optionsForModel: requestOptionsFor,
      prompt,
      showCost: opts.cost,
    };

    if (opts.verbose) {
      const rawDiffModels = opts.diff
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      for (const rawModel of rawDiffModels) {
        const resolvedModel = resolveAlias(config, rawModel);
        process.stderr.write(
          formatModelDiagnostics({
            rawModel,
            resolvedModel,
            modelSource: "diff",
            aliasExpanded: resolvedModel !== rawModel,
            config,
            apiKeyEnvVars,
          }),
        );
      }
    }

    try {
      await runInterruptible(async (abortSignal) => {
        const results = await runDiff({ ...diffOptions, abortSignal });
        // Interrupted requests come back as failed results.
        abortSignal.throwIfAborted();
        if (opts.stats) {
          for (const result of results) {
            if (result.durationMs > 0) {
              printResponseStats({
                usage: result.usage,
                elapsedMs: result.durationMs,
                label: result.model,
              });
            }
          }
        }
        const output = opts.json
          ? formatDiffJson(results)
          : formatDiffResults(results);
        process.stdout.write(`${sanitizeForTerminal(output)}\n`);
        if (results.every((result) => result.error !== undefined)) {
          process.exitCode = 1;
        }
      });
    } catch (err: unknown) {
      fail(formatError(err));
    }
    return;
  }

  let resolved: ReturnType<typeof resolveOptions>;
  try {
    resolved = resolveOptions({ ...opts, system: explicitSystem }, config);
    if (opts.budget !== undefined) assertPriced(resolved.modelString);
  } catch (err: unknown) {
    fail(formatError(err));
  }
  const {
    modelString,
    system: systemPrompt,
    temperature,
    maxOutputTokens,
    markdown,
  } = resolved;

  let chainSteps: ChainStep[] | undefined;
  if (opts.chain) {
    try {
      chainSteps = await loadChainConfig(opts.chain);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  const resolveMainModel = () => {
    try {
      return resolveModel(
        modelString,
        config.customProviders,
        partPatches.length > 0 ? createPartPatchFetch(partPatches) : undefined,
      );
    } catch (err: unknown) {
      return fail(formatError(err, modelString));
    }
  };

  if (opts.verbose) {
    const rawModel = opts.model ?? config.model ?? APP.defaultModel;
    const modelSource = opts.model
      ? "cli"
      : config.model
        ? "config"
        : "default";
    process.stderr.write(
      formatModelDiagnostics({
        rawModel,
        resolvedModel: modelString,
        modelSource,
        aliasExpanded: modelString !== rawModel,
        config,
        apiKeyEnvVars,
      }),
    );
  }

  // If --chain is set, execute chain mode (non-streaming, sequential LLM calls)
  if (chainSteps) {
    const steps = chainSteps;
    // The default model needs credentials only when a step relies on it.
    const defaultModel = steps.some((step) => !step.model)
      ? resolveMainModel()
      : undefined;
    try {
      await runInterruptible(async (abortSignal) => {
        const result = await executeChain({
          steps,
          initialInput: prompt,
          defaultModel,
          defaultModelString: modelString,
          config,
          maxRetries: opts.retries,
          temperature: opts.temperature,
          maxOutputTokens: opts.maxOutputTokens,
          verbose: opts.verbose,
          showStats: opts.stats,
          abortSignal,
        });
        const text = sanitizeForTerminal(result.text);
        if (opts.format || opts.json) {
          const output: JsonOutput = { ...result };
          process.stdout.write(
            `${sanitizeForTerminal(formatOutput(output, opts.format ?? "json"))}\n`,
          );
        } else {
          process.stdout.write(markdown ? renderMarkdown(text) : `${text}\n`);
        }
      });
    } catch (err: unknown) {
      fail(formatError(err));
    }
    return;
  }

  const model = resolveMainModel();

  // If --chat is set, enter interactive chat mode instead of one-shot execution
  if (opts.chat) {
    let catalog:
      | { provider: string; expiresAt: number; models: Promise<string[]> }
      | undefined;
    await startChat({
      model,
      modelString,
      optionsForModel: requestOptionsFor,
      modelSuggestions: async (currentModel, query) => {
        const provider = query.includes("/")
          ? parseModelString(query).provider
          : parseModelString(currentModel).provider;
        const aliases = Object.keys(config.aliases ?? {});
        if (catalog?.provider !== provider || Date.now() >= catalog.expiresAt) {
          catalog = {
            provider,
            expiresAt: Date.now() + 15_000,
            models: listModels(provider, config).catch(() => []),
          };
        }
        const models = await catalog.models;
        const presets = Object.keys(GEMMA4_PRESETS);
        return [...new Set([...aliases, ...models, ...presets])]
          .filter((id) => id.toLowerCase().includes(query.toLowerCase()))
          .slice(0, 60);
      },
      resolveChatModel: (id) => {
        const selected = resolveAlias(config, id);
        if (opts.budget !== undefined) assertPriced(selected);
        return {
          model: resolveModel(selected, config.customProviders),
          modelString: selected,
        };
      },
      markdown:
        opts.markdown ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      showCost: opts.cost,
      showStats: opts.stats,
      budget: opts.budget,
    });
    return;
  }

  // Load tools from config file if --tools flag is provided
  let staticTools: ToolSet = {};
  try {
    const toolConfigs = await loadToolsConfig(opts.tools);
    staticTools = buildStaticTools(toolConfigs);
  } catch (err: unknown) {
    fail(formatError(err));
  }

  try {
    const finished = await runInterruptible(async (abortSignal) => {
      let mcpManager: MCPManager | undefined;
      let pluginManager: PluginManager | undefined;
      try {
        // Read the session and plugins first, so that a broken file is reported
        // before any MCP server starts.
        const sessionName = opts.session
          ? sanitizeSessionName(opts.session)
          : null;
        const session: OpenSession | undefined = sessionName
          ? await openSession(sessionName)
          : undefined;

        const defaultPluginsPath = join(HOME_DIR, ".ai-pipe", "plugins.json");
        const pluginsConfigPath = opts.plugins ?? defaultPluginsPath;
        try {
          // An explicitly supplied --plugins file must exist. Only the default
          // config path is optional.
          if (
            opts.plugins !== undefined ||
            (await Bun.file(pluginsConfigPath).exists())
          ) {
            pluginManager = new PluginManager();
            await pluginManager.loadPlugins(pluginsConfigPath);
          }
        } catch (err) {
          throw new Error(`Could not load plugins: ${formatError(err)}`);
        }

        const selectedNames = opts.agent ? new Set(allowedTools) : undefined;
        let mcpTools: ToolSet = {};
        if (opts.mcp) {
          try {
            const mcpConfig = await loadMCPConfig(opts.mcp);
            mcpManager = new MCPManager({ verbose: opts.verbose });
            // Each server has its own time limit, so a slow one can't end the rest.
            await mcpManager.connect(mcpConfig, abortSignal);
            mcpTools = await mcpManager.getTools(selectedNames, abortSignal);
          } catch (err) {
            throw new Error(`Could not load MCP config: ${formatError(err)}`);
          }
        }

        let agent: ExecutePromptParams["agent"];
        if (selectedNames) {
          for (const name of selectedNames) {
            if (!Object.hasOwn(mcpTools, name) || !mcpTools[name]?.execute) {
              throw new Error(
                `MCP tool "${name}" is unavailable or cannot execute.`,
              );
            }
          }
          agent = { tools: mcpTools, steps: opts.agentSteps ?? 5 };
        }

        const allTools = { ...staticTools, ...mcpTools };
        const tools = Object.keys(allTools).length > 0 ? allTools : undefined;

        if (pluginManager) {
          prompt = await pluginManager.beforeRequest({
            prompt,
            model: modelString,
            system: systemPrompt,
          });
        }

        if (structuredOutput) {
          prompt = `${prompt}\n\n${structuredOutput.instruction}`;
        }
        const messages = session?.messages ?? [];

        if (session) {
          const hasSystem = messages[0]?.role === "system";
          // A configured prompt only applies to new sessions. An explicit --system
          // or --role replaces the one the session started with.
          if (explicitSystem !== undefined && hasSystem) messages.shift();
          const newSystem =
            messages.length === 0 ? systemPrompt : explicitSystem;
          if (newSystem)
            messages.unshift({ role: "system", content: newSystem });
          // The files themselves are not saved, so name them in the history.
          const attached = mediaFiles.map(({ name }) => name).join(", ");
          messages.push({
            role: "user",
            content: buildPrompt({
              prompt,
              fileContent: attached && `[Attached: ${attached}]`,
            }),
          });
        }

        const generation = getGenerationSettings(
          config,
          modelString,
          opts.retries,
        );
        // Build cache key for non-session mode when caching is enabled
        const useCache =
          !agent &&
          !tools &&
          !sessionName &&
          !structuredOutput &&
          opts.cache &&
          !opts.raw &&
          (opts.json || opts.format || !opts.stream);
        const cacheKey = useCache
          ? buildCacheKey({
              model: modelString,
              ...getModelCacheScope(modelString, config.customProviders),
              system: systemPrompt,
              prompt,
              temperature,
              maxOutputTokens,
              generation,
              images,
              attachments: [...mediaFiles, ...partPatches],
            })
          : null;

        const activePluginManager = pluginManager;
        await executePrompt({
          model,
          modelString,
          messages: sessionName ? messages : undefined,
          prompt: sessionName ? undefined : prompt,
          system: sessionName ? undefined : systemPrompt,
          images,
          files: toFileParts(mediaFiles),
          temperature,
          maxOutputTokens,
          stream: opts.stream,
          json: opts.json,
          raw: opts.raw,
          format: opts.format,
          structuredOutput,
          markdown,
          showCost: opts.cost,
          showStats: opts.stats,
          session:
            session && sessionName
              ? {
                  name: sessionName,
                  messages,
                  saveHistory: (_name, turn) => session.save(turn),
                }
              : undefined,
          abortSignal,
          cacheKey,
          tools: agent ? undefined : tools,
          agent,
          budget: opts.budget,
          generation,
          afterResponseTransform: activePluginManager?.hasAfterResponseHook()
            ? async (text: string, usage) =>
                activePluginManager.afterResponse({
                  text,
                  model: modelString,
                  usage,
                })
            : undefined,
        });
      } finally {
        // Clean up MCP server connections on exit
        if (mcpManager) {
          await mcpManager.close();
        }
        // Clean up plugins on exit
        if (pluginManager) {
          await pluginManager.cleanup();
        }
      }
    });
    if (!finished) return;
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err, modelString)}`);
    process.exitCode = 1;
    return;
  }

  // Check for updates (bounded wait, printed to stderr)
  if (opts.updateCheck !== false) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const updateMessage = await checkForUpdates(undefined, controller.signal);
      if (updateMessage) {
        process.stderr.write(updateMessage);
      }
    } catch {
      // Timeout or abort — silently ignore
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * citty command definition for the CLI.
 *
 * All options are defined as citty args. Repeatable flags (-f, -i) are
 * handled separately via parseRepeatableFlag() since citty does not
 * support repeatable options natively.
 */
export const mainCommand = defineCommand({
  meta: {
    name: APP.name,
    version: pkg.version,
    description: APP.description,
  },
  args: CLI_ARGS,
  async run({ args, rawArgs }) {
    try {
      await runCommandBody(args, rawArgs);
    } catch (err: unknown) {
      reportCliError(err);
    }
  },
});

async function runCommandBody(
  args: ParsedArgs<typeof CLI_ARGS>,
  rawArgs: string[],
): Promise<void> {
  // Collect positional args (prompt words) from citty's _ array
  const promptArgs = args._ || [];

  const unknownFlags = findUnknownFlags(rawArgs, CLI_ARGS);
  if (unknownFlags.length > 0) {
    fail(
      `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.join(", ")}. Run "ai-pipe --help" for available options. To send text that starts with a dash, pipe it in.`,
    );
  }
  const repeatedFlags = findRepeatedSlicingFlags(rawArgs);
  if (repeatedFlags.length > 0) {
    fail(
      `${repeatedFlags.join(", ")} can only be given once and applies to every attached file of a matching type.`,
    );
  }
  // `session export` reports a missing format itself, with its own choices.
  const missingValues = findMissingValues(args).filter(
    (flag) => flag !== "--format" || promptArgs[0] !== "session",
  );
  if (missingValues.length > 0) {
    fail(`Missing value for ${missingValues.join(", ")}.`);
  }
  if (args.config !== undefined) await assertConfigDir(args.config);
  if (args.envFile !== undefined) {
    try {
      await loadEnvFile(args.envFile);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  // Detect subcommands before normal flag processing. Words after "--" are
  // always a prompt, even if the first one is the name of a command.
  const separator = rawArgs.indexOf("--");
  const isPrompt =
    separator !== -1 && promptArgs.length === rawArgs.length - separator - 1;
  const firstArg = isPrompt ? undefined : promptArgs[0];
  if (firstArg === "init") {
    if (
      promptArgs.slice(1).includes("--help") ||
      promptArgs.slice(1).includes("-h")
    ) {
      console.log(INIT_USAGE);
      return;
    }
    await runInit();
    return;
  }
  if (firstArg === "config") {
    try {
      await handleConfigCommand(promptArgs.slice(1), args.config);
    } catch (err: unknown) {
      reportCliError(err);
    }
    return;
  }
  if (firstArg === "session") {
    try {
      await handleSessionCommand(promptArgs.slice(1), {
        format: args.format,
        force: args.force,
        rawArgs,
      });
    } catch (err: unknown) {
      reportCliError(err);
    }
    return;
  }
  // Only the exact command: "cache" is also a likely first word of a prompt.
  if (
    firstArg === "cache" &&
    (promptArgs.length === 1 ||
      (promptArgs.length === 2 && promptArgs[1] === "clear") ||
      promptArgs.slice(1).includes("--help") ||
      promptArgs.slice(1).includes("-h"))
  ) {
    try {
      await handleCacheCommand(promptArgs.slice(1));
    } catch (err: unknown) {
      reportCliError(err);
    }
    return;
  }
  if (firstArg === "models") {
    try {
      await handleModelsCommand(promptArgs.slice(1), {
        detect: args.detect,
        config: args.config,
      });
    } catch (err: unknown) {
      reportCliError(err);
    }
    return;
  }

  // Parse repeatable flags manually (citty does not support repeatable options)
  const files = parseRepeatableFlag(rawArgs, "-f", "--file");
  const images = parseRepeatableFlag(rawArgs, "-i", "--image");

  // Map citty's parsed args to the CLIOptions shape
  const rawOpts: Record<string, unknown> = {
    model: args.model,
    system: args.system,
    role: args.role,
    file: files,
    image: images,
    pageRange: args.pageRange,
    sheet: args.sheet,
    cells: args.cells,
    timeRange: args.timeRange,
    fps: args.fps,
    resolution: args.resolution,
    layers: args.layers,
    json: args.json,
    raw: args.raw,
    schema: args.schema,
    format: args.format,
    stream: args.stream,
    cache: args.cache,
    markdown: args.markdown,
    cost: args.cost,
    stats: args.stats,
    chat: args.chat,
    temperature: parseNumber(args.temperature),
    maxOutputTokens: parseNumber(args.maxOutputTokens),
    config: args.config,
    envFile: args.envFile,
    session: args.session,
    providers: args.providers,
    roles: args.roles,
    template: args.template,
    templates: args.templates,
    completions: args.completions,
    retries: parseNumber(args.retries),
    tools: args.tools,
    mcp: args.mcp,
    agent: args.agent,
    agentTools: args.agentTools,
    agentSteps: parseNumber(args.agentSteps),
    budget: parseNumber(args.budget),
    chain: args.chain,
    verbose: args.verbose,
    plugins: args.plugins,
    diff: args.diff,
    updateCheck: args.updateCheck,
  };

  try {
    await runAction(promptArgs, rawOpts);
  } catch (err: unknown) {
    reportCliError(err);
  }
}

// Only run CLI when executed directly (Bun), not when imported
if (import.meta.main) {
  handleOutputErrors();

  globalThis.AI_SDK_LOG_WARNINGS = ({ provider, model, warnings }) => {
    for (const warning of warnings) {
      const detail =
        warning.type === "other"
          ? warning.message
          : (warning.details ?? `${warning.type}: ${warning.feature}`);
      console.warn(`AI SDK warning (${provider}/${model}): ${detail}`);
    }
  };

  // When stdin is a TTY (e.g. `ai-pipe "say hello"` without piping),
  // Bun keeps the process alive because the TTY stream holds an active
  // ref on the event loop. This prevents `process.exit()` from terminating
  // the process when called from within citty's async `runMain` handler.
  // Monkey-patching process.exit to destroy stdin first ensures clean exit.
  const originalExit = process.exit.bind(process);
  process.exit = ((code?: number) => {
    if (process.stdin.isTTY) {
      process.stdin.destroy();
    }
    originalExit(code);
  }) as typeof process.exit;

  // Intercept subcommand --help before citty processes it, since citty
  // treats --help globally and shows the main help instead of routing to
  // the subcommand handler.
  const argv = process.argv.slice(2);
  // citty only recognizes --version, because it reserves -v for its own alias.
  if (argv.length === 1 && argv[0] === "-V") {
    console.log(pkg.version);
    process.exit(0);
  }
  if (
    (argv[0] === "session" ||
      argv[0] === "config" ||
      argv[0] === "models" ||
      argv[0] === "cache" ||
      argv[0] === "init") &&
    (argv.includes("--help") || argv.includes("-h"))
  ) {
    if (argv[0] === "session") await handleSessionCommand(["--help"]);
    else if (argv[0] === "config") await handleConfigCommand(["--help"]);
    else if (argv[0] === "models") await handleModelsCommand(["--help"]);
    else if (argv[0] === "cache") await handleCacheCommand(["--help"]);
    else console.log(INIT_USAGE);
    process.exit(0);
  }

  runMain(mainCommand, {
    showUsage: async (cmd, parent) => {
      const usage = await renderUsage(cmd, parent);
      const maxName = Math.max(
        ...CLI_SUBCOMMANDS.map((subcommand) => subcommand.usageName.length),
      );
      const lines = CLI_SUBCOMMANDS.map(
        (subcommand) =>
          `  \x1b[36m${subcommand.usageName.padEnd(maxName)}\x1b[0m  ${subcommand.description}`,
      ).join("\n");
      console.log(
        `${usage}\n\n\x1b[1m\x1b[4mCOMMANDS\x1b[0m\n\n${lines}\n\n  Use \x1b[36m${APP.name} <command> --help\x1b[0m for more information about a command.\n`,
      );
    },
  });
}
