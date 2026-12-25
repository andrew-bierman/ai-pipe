import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStaticTools,
  loadToolsConfig,
  ToolsConfigSchema,
} from "../tools.ts";

const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe("ToolsConfigSchema", () => {
  test("accepts valid tools config", () => {
    const config = {
      tools: [
        {
          name: "getWeather",
          description: "Get weather for a location",
          parameters: {
            type: "object",
            properties: { location: { type: "string" } },
            required: ["location"],
          },
        },
      ],
    };
    const result = ToolsConfigSchema.parse(config);
    expect(result.tools).toHaveLength(1);
    expect(result.tools?.[0]?.name).toBe("getWeather");
  });

  test("accepts empty tools array", () => {
    const config = { tools: [] };
    const result = ToolsConfigSchema.parse(config);
    expect(result.tools).toEqual([]);
  });

  test("accepts config without tools", () => {
    const result = ToolsConfigSchema.parse({});
    expect(result.tools).toBeUndefined();
  });
});

describe("loadToolsConfig", () => {
  test("returns empty array when no config path", async () => {
    const result = await loadToolsConfig(undefined);
    expect(result).toEqual([]);
  });

  test("throws when file doesn't exist", async () => {
    await expect(
      loadToolsConfig("/nonexistent/path/tools.json"),
    ).rejects.toThrow("Tools config file not found");
  });

  test("loads tools from valid JSON config", async () => {
    const configPath = join(tmpDir, `ai-tools-${uid()}.json`);
    const config = {
      tools: [
        {
          name: "getWeather",
          parameters: {
            type: "object",
            properties: { location: { type: "string" } },
          },
        },
      ],
    };
    await Bun.write(configPath, JSON.stringify(config));

    const result = await loadToolsConfig(configPath);
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe("getWeather");

    rmSync(configPath);
  });

  test("throws for invalid JSON", async () => {
    const configPath = join(tmpDir, `ai-tools-invalid-${uid()}.json`);
    await Bun.write(configPath, "not valid json");

    await expect(loadToolsConfig(configPath)).rejects.toThrow(
      "Invalid JSON in tools config",
    );

    rmSync(configPath);
  });

  test("throws for schema-invalid tools config", async () => {
    const configPath = join(tmpDir, `ai-tools-schema-invalid-${uid()}.json`);
    await Bun.write(
      configPath,
      JSON.stringify({ tools: [{ name: "missingParameters" }] }),
    );

    await expect(loadToolsConfig(configPath)).rejects.toThrow(
      "Invalid tools config",
    );

    rmSync(configPath);
  });
});

describe("tools config validation", () => {
  const load = async (config: unknown) => {
    const configPath = join(tmpDir, `ai-tools-${uid()}.json`);
    await Bun.write(configPath, JSON.stringify(config));
    try {
      return { configPath, tools: await loadToolsConfig(configPath) };
    } catch (err) {
      return { configPath, message: (err as Error).message };
    } finally {
      rmSync(configPath);
    }
  };
  const parameters = { type: "object", properties: {} };

  test.each([
    [
      "duplicate names",
      {
        tools: [
          { name: "a", parameters },
          { name: "a", parameters },
        ],
      },
      'tools.1.name: duplicate tool name "a"',
    ],
    [
      "a name with spaces",
      { tools: [{ name: "bad name", parameters }] },
      "tools.0.name: must be 1-128",
    ],
    [
      "a name that is too long",
      { tools: [{ name: "a".repeat(129), parameters }] },
      "tools.0.name: must be 1-128",
    ],
    [
      "non-object parameters",
      { tools: [{ name: "a", parameters: { type: "string" } }] },
      'tools.0.parameters.type: must be "object"',
    ],
    [
      "a misspelled tools key",
      { tool: [{ name: "a", parameters }] },
      'missing "tools" (found "tool")',
    ],
  ])(
    "rejects %s on one line with the path",
    async (_label, config, expected) => {
      const { configPath, message } = await load(config);
      expect(message).toStartWith(`Invalid tools config ${configPath}: `);
      expect(message).toContain(expected);
      expect(message).not.toContain("\n");
    },
  );

  test("accepts names that only some providers allow, and $schema", async () => {
    const names = ["ns.tool:run-it_1", "a".repeat(128)];
    const { tools } = await load({
      $schema: "./tools.schema.json",
      tools: names.map((name) => ({ name, parameters })),
    });
    expect(tools?.map(({ name }) => name)).toEqual(names);
  });

  test("fills in a missing type and properties", async () => {
    const properties = { q: { type: "string" } };
    const { tools } = await load({
      tools: [
        { name: "empty", parameters: {} },
        { name: "untyped", parameters: { properties, required: ["q"] } },
      ],
    });
    expect(tools?.map((entry) => entry.parameters)).toEqual([
      { type: "object", properties: {} },
      { type: "object", properties, required: ["q"] },
    ]);
  });

  test("rejects an empty path", async () => {
    await expect(loadToolsConfig("")).rejects.toThrow("path is empty");
  });
});

describe("buildStaticTools", () => {
  test("wires parameters as an AI SDK v6 inputSchema", () => {
    const parameters = {
      type: "object",
      properties: { location: { type: "string" } },
      required: ["location"],
    };
    const tools = buildStaticTools([
      {
        name: "getWeather",
        description: "Get weather for a location",
        parameters,
      },
    ]);

    const getWeather = tools.getWeather as
      | {
          description?: string;
          inputSchema?: unknown;
          parameters?: unknown;
        }
      | undefined;
    expect(getWeather?.description).toBe("Get weather for a location");
    expect(getWeather?.parameters).toBeUndefined();
    expect(
      (getWeather?.inputSchema as { jsonSchema?: unknown } | undefined)
        ?.jsonSchema,
    ).toEqual(parameters);
  });
});
