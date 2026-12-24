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

export const ToolsConfigSchema = z.object({
  tools: z.optional(
    z.array(
      z.object({
        name: z.string().min(1),
        description: z.optional(z.string()),
        parameters: z.record(z.string(), z.unknown()),
      }),
    ),
  ),
});

/**
 * Convert tool configs into AI SDK v6 tools.
 *
 * AI SDK v6 expects `inputSchema` (wrapped with `jsonSchema()`) instead of the
 * legacy `parameters` field; tools without `inputSchema` are sent without a
 * parameter schema.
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
  if (!configPath) return [];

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
      .map((issue) => `${issue.path.join(".") || "tools"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid tools config ${configPath}: ${issues}`);
  }

  return result.data.tools ?? [];
}
