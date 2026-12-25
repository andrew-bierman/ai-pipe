import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadMCPConfig,
  MCP_PRESETS,
  MCPConfigSchema,
  MCPManager,
  ServerConfigSchema,
  StdioServerConfigSchema,
  URLServerConfigSchema,
} from "../mcp.ts";

const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe("MCPConfigSchema", () => {
  test("accepts valid stdio server config", () => {
    const config = {
      servers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
      },
    };
    const result = MCPConfigSchema.parse(config);
    expect(result.servers.filesystem).toBeDefined();
    expect((result.servers.filesystem as { command: string }).command).toBe(
      "npx",
    );
  });

  test("accepts valid URL server config", () => {
    const config = {
      servers: {
        web: {
          url: "http://localhost:3001/mcp",
        },
      },
    };
    const result = MCPConfigSchema.parse(config);
    expect(result.servers.web).toBeDefined();
    expect((result.servers.web as { url: string }).url).toBe(
      "http://localhost:3001/mcp",
    );
  });

  test("accepts config with multiple servers", () => {
    const config = {
      servers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
        web: {
          url: "http://localhost:3001/mcp",
        },
      },
    };
    const result = MCPConfigSchema.parse(config);
    expect(Object.keys(result.servers)).toHaveLength(2);
  });

  test("accepts config with empty servers", () => {
    const config = { servers: {} };
    const result = MCPConfigSchema.parse(config);
    expect(Object.keys(result.servers)).toHaveLength(0);
  });

  test("rejects config without servers key", () => {
    expect(() => MCPConfigSchema.parse({})).toThrow();
  });

  test("rejects invalid URL in URL server config", () => {
    const config = {
      servers: {
        web: {
          url: "not-a-url",
        },
      },
    };
    expect(() => MCPConfigSchema.parse(config)).toThrow();
  });

  test("accepts stdio config with optional env", () => {
    const config = {
      servers: {
        myserver: {
          command: "node",
          args: ["server.js"],
          env: { NODE_ENV: "production" },
        },
      },
    };
    const result = MCPConfigSchema.parse(config);
    expect(
      (result.servers.myserver as { env: Record<string, string> }).env.NODE_ENV,
    ).toBe("production");
  });
});

describe("StdioServerConfigSchema", () => {
  test("accepts minimal stdio config", () => {
    const result = StdioServerConfigSchema.parse({ command: "node" });
    expect(result.command).toBe("node");
    expect(result.args).toBeUndefined();
  });

  test("accepts stdio config with args", () => {
    const result = StdioServerConfigSchema.parse({
      command: "npx",
      args: ["-y", "some-package"],
    });
    expect(result.args).toEqual(["-y", "some-package"]);
  });

  test("rejects config without command", () => {
    expect(() => StdioServerConfigSchema.parse({})).toThrow();
  });
});

describe("URLServerConfigSchema", () => {
  test("accepts valid URL config", () => {
    const result = URLServerConfigSchema.parse({
      url: "https://example.com/mcp",
    });
    expect(result.url).toBe("https://example.com/mcp");
  });

  test("rejects invalid URL", () => {
    expect(() => URLServerConfigSchema.parse({ url: "not-valid" })).toThrow();
  });

  test("rejects missing URL", () => {
    expect(() => URLServerConfigSchema.parse({})).toThrow();
  });
});

describe("ServerConfigSchema", () => {
  test("accepts stdio config", () => {
    const result = ServerConfigSchema.parse({ command: "node", args: [] });
    expect("command" in result).toBe(true);
  });

  test("accepts URL config", () => {
    const result = ServerConfigSchema.parse({
      url: "http://localhost:3000/mcp",
    });
    expect("url" in result).toBe(true);
  });
});

describe("loadMCPConfig", () => {
  test("throws when file does not exist", async () => {
    await expect(loadMCPConfig("/nonexistent/path/mcp.json")).rejects.toThrow(
      "MCP config file not found",
    );
  });

  test("loads valid config from file", async () => {
    const configPath = join(tmpDir, `ai-mcp-${uid()}.json`);
    const config = {
      servers: {
        test: {
          command: "echo",
          args: ["hello"],
        },
      },
    };
    await Bun.write(configPath, JSON.stringify(config));

    const result = await loadMCPConfig(configPath);
    expect(result.servers.test).toBeDefined();
    expect((result.servers.test as { command: string }).command).toBe("echo");

    rmSync(configPath);
  });

  async function load(content: unknown) {
    const path = join(tmpDir, `ai-mcp-${uid()}.json`);
    await Bun.write(
      path,
      typeof content === "string" ? content : JSON.stringify(content),
    );
    try {
      return await loadMCPConfig(path);
    } catch (err) {
      return (err as Error).message.replace(path, "PATH");
    } finally {
      rmSync(path);
    }
  }

  test("names the file when the JSON is invalid", async () => {
    expect(await load('{"servers": }')).toStartWith("Invalid JSON in PATH: ");
  });

  test.each([
    [{ notServers: {} }, "servers: .*expected record"],
    [[], ".*expected object, received array"],
    [
      { servers: { a: { command: 5 } } },
      "servers\\.a\\.command: .*expected string, received number",
    ],
    [
      { servers: { a: { command: "x", disabled: "yes" } } },
      "servers\\.a\\.disabled: .*expected boolean",
    ],
    [{ servers: { a: { url: "nope" } } }, "servers\\.a\\.url: Invalid URL"],
    [
      { servers: { a: { url: "http://x", type: "ws" } } },
      'servers\\.a\\.type: .*"http"\\|"streamable-http"\\|"sse"',
    ],
    [
      { servers: { a: { command: "x", url: "http://x" } } },
      'servers\\.a: set either "command" or "url", not both',
    ],
    [{ servers: { a: {} } }, 'servers\\.a: needs a "command" or a "url"'],
    [
      { mcpServers: { a: { command: 5 } } },
      "mcpServers\\.a\\.command: .*expected string",
    ],
  ])("reports %j on one line", async (config, expected) => {
    expect(await load(config)).toMatch(
      new RegExp(`^Invalid MCP config PATH: ${expected}[^\n]*$`),
    );
  });

  test("warns once per server about unknown keys and ignores them", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await load({
        $schema: "x",
        mcpServers: {
          a: { command: "x", disabled: false, envv: {}, autoApprove: [] },
          b: { url: "http://x", header: { A: "sekret" } },
          c: { command: "x" },
        },
      });
      expect(result).toEqual({
        servers: {
          a: { command: "x", disabled: false },
          b: { url: "http://x" },
          c: { command: "x" },
        },
      } as never);
      expect(warn.mock.calls.flat()).toEqual([
        expect.stringMatching(/unknown keys in MCP config .*: "\$schema"$/),
        'Warning: Ignoring unknown keys in MCP server "a": "envv", "autoApprove"',
        'Warning: Ignoring unknown keys in MCP server "b": "header"',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  const web = { url: "http://x" };
  const skipped = {
    "blank command": [{ command: " " }, '"command" is empty'],
    "file URL": [
      { type: "http", url: "file:///etc/passwd" },
      '"url" must start with http:// or https://',
    ],
    "WebSocket URL": [
      { url: "wss://x/mcp" },
      '"url" must start with http:// or https://',
    ],
    "whole header as a name": [
      { ...web, headers: { "Authorization: Bearer sekret": "" } },
      '"headers" has an invalid name. Names cannot be empty or contain spaces or colons',
    ],
    "empty header name": [
      { ...web, headers: { "": "sekret" } },
      '"headers" has an invalid name. Names cannot be empty or contain spaces or colons',
    ],
    "null character in env": [
      { command: "x", env: { TOKEN: "sekret\0" } },
      '"args" or "env" contains a null character',
    ],
    "null character in args": [
      { command: "x", args: ["sekret\0"] },
      '"args" or "env" contains a null character',
    ],
    "missing relative cwd": [
      { command: "x", cwd: "no-such-dir" },
      `"cwd" is not an accessible directory: ${join(process.cwd(), "no-such-dir")}`,
    ],
    "cwd that is a file": [
      { command: "x", cwd: import.meta.path },
      `"cwd" is not an accessible directory: ${import.meta.path}`,
    ],
  } satisfies Record<string, [object, string]>;

  test.each(Object.entries(skipped))(
    "skips only the server with a %s",
    async (_name, [bad, problem]) => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const off = { ...bad, disabled: true };
        expect(await load({ servers: { bad, off, web } })).toEqual({
          servers: { off, web },
        } as never);
        expect(warn.mock.calls.flat()).toEqual([
          `Warning: Skipping MCP server "bad": ${problem}`,
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("keeps unusual settings that work", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const servers = {
      a: { url: "localhost:3000/mcp?next=ws://x" },
      b: { url: "HTTPS://x/mcp", headers: { "x_!#$%&'*+.^`|~-1": "" } },
      c: { command: "x", cwd: "", args: [""], env: { A: "" } },
      d: { command: "x", cwd: "." },
    };
    try {
      expect(await load({ servers })).toEqual({ servers } as never);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("accepts streamable-http as an alias of http", async () => {
    const a = { type: "streamable-http", url: "http://x" };
    expect(await load({ servers: { a } })).toEqual({
      servers: { a: { ...a, type: "http" } },
    } as never);
  });

  test("accepts mcpServers as an alias, and every documented key", async () => {
    const servers = {
      local: { type: "stdio", command: "x", args: ["y"], env: {}, cwd: "/" },
      remote: { type: "http", url: "http://x", headers: { A: "b" } },
    };
    expect(await load({ mcpServers: servers })).toEqual({ servers } as never);
  });

  describe("presets", () => {
    const geminiDocs = {
      servers: {
        "gemini-docs": {
          type: "http" as const,
          url: "https://gemini-api-docs-mcp.dev",
        },
      },
    };

    test("resolves gemini-docs", async () => {
      expect(await loadMCPConfig("gemini-docs")).toEqual(geminiDocs);
    });

    test.each(Object.entries(MCP_PRESETS))("%s is valid", (_name, preset) => {
      expect(MCPConfigSchema.parse(preset)).toEqual(preset);
    });

    test("a file with the same name wins", async () => {
      const dir = mkdtempSync(join(tmpDir, "ai-mcp-"));
      const cwd = process.cwd();
      const config = { servers: { local: { command: "echo" } } };
      try {
        await Bun.write(join(dir, "gemini-docs"), JSON.stringify(config));
        process.chdir(dir);
        expect(await loadMCPConfig("gemini-docs")).toEqual(config);
      } finally {
        process.chdir(cwd);
        rmSync(dir, { recursive: true });
      }
    });

    test("a directory with the same name does not hide it", async () => {
      const dir = mkdtempSync(join(tmpDir, "ai-mcp-"));
      const cwd = process.cwd();
      try {
        mkdirSync(join(dir, "gemini-docs"));
        process.chdir(dir);
        expect(await loadMCPConfig("gemini-docs")).toEqual(geminiDocs);
      } finally {
        process.chdir(cwd);
        rmSync(dir, { recursive: true });
      }
    });

    test.each(["gemini-doc", "toString", "__proto__"])(
      "%s is not a preset",
      async (name) => {
        await expect(loadMCPConfig(name)).rejects.toThrow(
          `MCP config file not found: ${name} (available presets: gemini-docs)`,
        );
      },
    );

    test("returns a copy", async () => {
      const config = await loadMCPConfig("gemini-docs");
      Object.assign(config.servers["gemini-docs"] ?? {}, { url: "http://x" });
      config.servers.extra = { command: "echo" };
      expect(await loadMCPConfig("gemini-docs")).toEqual(geminiDocs);
    });
  });
});

describe("MCPManager", () => {
  test("starts with zero servers", () => {
    const manager = new MCPManager();
    expect(manager.serverCount).toBe(0);
  });

  test("getTools returns empty record when no servers connected", async () => {
    const manager = new MCPManager();
    const tools = await manager.getTools();
    expect(Object.keys(tools)).toHaveLength(0);
  });

  test("close succeeds with no servers", async () => {
    const manager = new MCPManager();
    await manager.close();
    expect(manager.serverCount).toBe(0);
  });

  test("connect warns on failed server connection", async () => {
    const manager = new MCPManager();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => warnings.push(msg);

    try {
      await manager.connect({
        servers: {
          broken: {
            command: "nonexistent-command-that-does-not-exist",
            args: [],
          },
        },
      });

      // The manager should have warned about the failure
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings[0]).toContain("Failed to connect to MCP server");
      expect(manager.serverCount).toBe(0);
    } finally {
      console.warn = originalWarn;
      await manager.close();
    }
  });
});
