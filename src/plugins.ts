import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

/**
 * Context passed to the beforeRequest plugin hook.
 */
export interface BeforeRequestContext {
  prompt: string;
  model: string;
  system?: string;
  options?: Record<string, unknown>;
}

/**
 * Context passed to the afterResponse plugin hook.
 */
export interface AfterResponseContext {
  text: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  options?: Record<string, unknown>;
}

type TransformResult =
  | Promise<string | null | undefined>
  | Promise<void>
  | string
  | null
  | undefined
  | void;

/**
 * Plugin hook interface — plugins can implement any of these hooks.
 *
 * At minimum, a plugin must export a `name` property.
 */
export interface Plugin {
  name: string;
  version?: string;

  /** Transform the prompt before sending to the model, or return nothing to keep it */
  beforeRequest?: (context: BeforeRequestContext) => TransformResult;

  /** Transform the response text after receiving it, or return nothing to keep it */
  afterResponse?: (context: AfterResponseContext) => TransformResult;

  /** Called when the plugin is loaded */
  init?: () => Promise<void> | void;

  /** Called when the CLI exits */
  cleanup?: () => Promise<void> | void;
}

/** Schema for plugin config in ~/.ai-pipe/plugins.json */
export const PluginConfigSchema = z.array(
  z.object({
    path: z.string(),
    enabled: z.boolean().default(true),
    options: z.record(z.string(), z.unknown()).optional(),
  }),
);

export type PluginConfig = z.infer<typeof PluginConfigSchema>;

const HOOKS = ["init", "beforeRequest", "afterResponse", "cleanup"] as const;

const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** The reason that a module did not load. Bun only counts syntax errors. */
function importErrorMessage(err: unknown): string {
  if (!(err instanceof AggregateError)) return errorMessage(err);
  return err.errors
    .map((error) => {
      const line = error?.position?.line;
      return `${line ? `line ${line}: ` : ""}${errorMessage(error)}`;
    })
    .join("; ");
}

function hookError(plugin: Plugin, hook: string, cause: unknown): Error {
  return new Error(
    `Plugin "${plugin.name}" failed in ${hook}: ${errorMessage(cause)}`,
    { cause },
  );
}

/** Run a transform hook, keeping `current` when the hook returns nothing. */
async function runTransform(
  { plugin, hook, current }: { plugin: Plugin; hook: string; current: string },
  run: () => TransformResult,
): Promise<string> {
  let result: unknown;
  try {
    result = await run();
  } catch (err: unknown) {
    throw hookError(plugin, hook, err);
  }
  if (result === undefined || result === null) return current;
  if (typeof result !== "string") {
    throw new Error(
      `Plugin "${plugin.name}" ${hook} must return a string or nothing, not ${typeof result}.`,
    );
  }
  return result;
}

/**
 * Plugin manager that loads and runs plugins.
 *
 * Plugins are loaded from a JSON config file and executed in order.
 * Each plugin can hook into the request/response lifecycle to transform
 * prompts and outputs.
 */
interface LoadedPlugin {
  plugin: Plugin;
  options?: Record<string, unknown>;
}

export class PluginManager {
  private plugins: LoadedPlugin[] = [];

  /**
   * Load plugins from a JSON config file.
   *
   * The config file should contain an array of plugin entries, each with
   * a `path` to the plugin module, an `enabled` flag, and optional `options`.
   * Disabled plugins are skipped. Each loaded plugin's `init` hook is called
   * if present.
   *
   * @param configPath - Absolute or relative path to the plugins config JSON file.
   * @throws If the config file does not exist or fails validation.
   * @throws If a plugin module does not export a `name` property, or a hook is
   * not a function.
   */
  async loadPlugins(configPath: string): Promise<void> {
    const resolvedConfigPath = resolve(configPath);
    const file = Bun.file(resolvedConfigPath);
    if (!(await file.exists())) {
      throw new Error(`Plugin config not found: ${configPath}`);
    }
    let raw: unknown;
    try {
      raw = await file.json();
    } catch (err: unknown) {
      throw new Error(
        `Invalid JSON in plugin config ${configPath}: ${errorMessage(err)}`,
      );
    }
    const result = PluginConfigSchema.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues
        .map(({ path, message }) =>
          path.length > 0 ? `${path.join(".")}: ${message}` : message,
        )
        .join("; ");
      throw new Error(`Invalid plugin config ${configPath}: ${issues}`);
    }
    const configs = result.data;
    const configDir = dirname(resolvedConfigPath);

    for (const config of configs) {
      if (!config.enabled) continue;
      // Resolve plugin paths relative to the config file, not the process cwd.
      const pluginPath = isAbsolute(config.path)
        ? config.path
        : resolve(configDir, config.path);
      const plugin = await import(pathToFileURL(pluginPath).href).catch(
        (err: unknown) => {
          throw new Error(
            `Plugin at ${config.path} failed to load: ${importErrorMessage(err)}`,
            { cause: err },
          );
        },
      );
      const p: Plugin = plugin.default || plugin;
      if (!p.name) {
        throw new Error(
          `Plugin at ${config.path} must export a 'name' property`,
        );
      }
      for (const hook of HOOKS) {
        if (p[hook] && typeof p[hook] !== "function") {
          throw new Error(`Plugin "${p.name}" ${hook} must be a function.`);
        }
      }
      try {
        if (p.init) await p.init();
      } catch (err: unknown) {
        throw hookError(p, "init", err);
      }
      this.plugins.push({ plugin: p, options: config.options });
    }
  }

  /**
   * Add a plugin instance directly (useful for testing).
   *
   * @param plugin - A plugin object conforming to the Plugin interface.
   * @param options - Optional plugin-specific options passed to hooks.
   */
  addPlugin(plugin: Plugin, options?: Record<string, unknown>): void {
    this.plugins.push({ plugin, options });
  }

  /**
   * Run all beforeRequest hooks in order, transforming the prompt.
   *
   * Each plugin's beforeRequest hook receives the current prompt and can
   * return a modified version. Plugins are called in the order they were loaded.
   *
   * @param context - The before-request context containing prompt, model, and system.
   * @returns The transformed prompt string.
   */
  async beforeRequest(context: BeforeRequestContext): Promise<string> {
    let prompt = context.prompt;
    for (const { plugin, options } of this.plugins) {
      if (plugin.beforeRequest) {
        const current = prompt;
        prompt = await runTransform(
          { plugin, hook: "beforeRequest", current },
          () =>
            plugin.beforeRequest?.({
              ...context,
              prompt: current,
              options: options ?? context.options,
            }),
        );
      }
    }
    return prompt;
  }

  /**
   * Run all afterResponse hooks in order, transforming the response text.
   *
   * Each plugin's afterResponse hook receives the current text and can
   * return a modified version. Plugins are called in the order they were loaded.
   *
   * @param context - The after-response context containing text, model, and usage.
   * @returns The transformed response text.
   */
  async afterResponse(context: AfterResponseContext): Promise<string> {
    let text = context.text;
    for (const { plugin, options } of this.plugins) {
      if (plugin.afterResponse) {
        const current = text;
        text = await runTransform(
          { plugin, hook: "afterResponse", current },
          () =>
            plugin.afterResponse?.({
              ...context,
              text: current,
              options: options ?? context.options,
            }),
        );
      }
    }
    return text;
  }

  /**
   * Whether any loaded plugin defines an afterResponse hook.
   *
   * Streaming output must be buffered when this returns true so the hook can
   * transform the complete response before anything is written to stdout.
   */
  hasAfterResponseHook(): boolean {
    return this.plugins.some(
      ({ plugin }) => typeof plugin.afterResponse === "function",
    );
  }

  /**
   * Call all plugin cleanup hooks.
   *
   * Should be called when the CLI exits to allow plugins to release resources.
   * Failures are only warned about, so they cannot skip other plugins or hide
   * the result of the request.
   */
  async cleanup(): Promise<void> {
    for (const { plugin } of this.plugins) {
      try {
        if (plugin.cleanup) await plugin.cleanup();
      } catch (err: unknown) {
        console.error(`Warning: ${hookError(plugin, "cleanup", err).message}`);
      }
    }
  }

  /**
   * Get a list of loaded plugin names with optional version info.
   *
   * @returns An array of strings like "my-plugin v1.0.0" or "my-plugin".
   */
  getLoadedPlugins(): string[] {
    return this.plugins.map(
      ({ plugin }) =>
        `${plugin.name}${plugin.version ? ` v${plugin.version}` : ""}`,
    );
  }
}
