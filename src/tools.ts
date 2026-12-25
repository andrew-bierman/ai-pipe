import { jsonSchema, type ToolSet, tool } from "ai";
import { z } from "zod";

export interface ToolConfig {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface ToolsConfig {
  tools?: ToolConfig[];
}

/**
 * The union of what major providers accept: OpenAI allows 64 characters without
 * dots or colons, Anthropic allows 128, and Gemini allows dots and colons.
 */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;

export const ToolsConfigSchema = z
  .looseObject({
    tools: z.optional(
      z
        .array(
          z.object({
            name: z
              .string()
              .regex(
                TOOL_NAME_PATTERN,
                "must be 1-128 letters, digits, or _ . : - characters",
              ),
            description: z.optional(z.string()),
            parameters: z
              .record(z.string(), z.unknown())
              // Some providers reject a schema without a type or properties.
              .transform((parameters) => ({
                type: "object",
                properties: {},
                ...parameters,
              }))
              .refine(({ type }) => type === "object", {
                path: ["type"],
                message: 'must be "object"',
              }),
          }),
        )
        .superRefine((tools, ctx) => {
          const seen = new Set<string>();
          for (const [index, { name }] of tools.entries()) {
            if (seen.has(name)) {
              ctx.addIssue({
                code: "custom",
                path: [index, "name"],
                message: `duplicate tool name "${name}"`,
              });
            }
            seen.add(name);
          }
        }),
    ),
  })
  .superRefine((config, ctx) => {
    // Extra keys are fine next to "tools". Without it they suggest a typo that
    // would otherwise send no tools.
    const keys = Object.keys(config).filter((key) => key !== "$schema");
    if (config.tools === undefined && keys.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `missing "tools" (found ${keys.map((key) => JSON.stringify(key)).join(", ")})`,
      });
    }
  });

/**
 * Convert tool configs into AI SDK v6 tools.
 *
 * AI SDK v6 expects `inputSchema` (wrapped with `jsonSchema()`) instead of the
 * legacy `parameters` field.
 */
export function buildStaticTools(configs: ToolConfig[]): ToolSet {
  return Object.fromEntries(
    configs.map((config) => [
      config.name,
      tool({
        description: config.description,
        inputSchema: jsonSchema(
          config.parameters as Parameters<typeof jsonSchema>[0],
        ),
      }),
    ]),
  );
}

export async function loadToolsConfig(
  configPath?: string,
): Promise<ToolConfig[]> {
  if (configPath === undefined) return [];
  if (!configPath) throw new Error("Tools config path is empty.");

  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    throw new Error(`Tools config file not found: ${configPath}`);
  }

  const content = await file.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in tools config ${configPath}: ${message}`);
  }

  const result = ToolsConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map(({ path, message }) =>
        path.length > 0 ? `${path.join(".")}: ${message}` : message,
      )
      .join("; ");
    throw new Error(`Invalid tools config ${configPath}: ${issues}`);
  }

  return result.data.tools ?? [];
}
