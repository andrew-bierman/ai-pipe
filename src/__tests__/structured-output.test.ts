import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStructuredOutput } from "../structured-output.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const SCHEMA = {
  type: "object",
  properties: { count: { type: "integer" } },
  required: ["count"],
  additionalProperties: false,
};

async function load(schema: object) {
  const dir = await mkdtemp(join(tmpdir(), "ai-pipe-schema-"));
  try {
    const path = join(dir, "schema.json");
    await Bun.write(path, JSON.stringify(schema));
    return await loadStructuredOutput(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runStructured(schema: object, answer: string) {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-structured-"));
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        new URL(request.url).pathname !== "/v1/chat/completions" ||
        request.method !== "POST"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push(await request.json());
      return Response.json({
        id: "chatcmpl-structured",
        created: 1,
        model: "test-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  try {
    const schemaFile = join(testHome, "result.schema.json");
    await Bun.write(schemaFile, JSON.stringify(schema));
    const proc = Bun.spawn(
      [
        process.execPath,
        CLI,
        "--schema",
        schemaFile,
        "--no-update-check",
        "-m",
        "lmstudio/test-model",
        "Count the items",
      ],
      {
        cwd: testHome,
        env: {
          HOME: testHome,
          USERPROFILE: testHome,
          LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, requests };
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
}

test("--schema writes the validated object as compact JSON on stdout", async () => {
  const { stdout, exitCode, requests } = await runStructured(
    SCHEMA,
    '{\n  "count": 2\n}',
  );
  expect(exitCode).toBe(0);
  expect(stdout).toBe('{"count":2}\n');
  expect(requests).toHaveLength(1);
}, 20_000);

test("--schema rejects a response that violates the schema before writing stdout", async () => {
  const { stdout, stderr, exitCode, requests } = await runStructured(
    SCHEMA,
    '{"count": "two"}',
  );
  expect(exitCode).toBe(1);
  expect(stderr).toContain("/count");
  expect(stdout).toBe("");
  expect(requests).toHaveLength(1);
}, 20_000);

test("--schema rejects an array schema before contacting the endpoint", async () => {
  const { stdout, stderr, exitCode, requests } = await runStructured(
    { type: "array" },
    "[]",
  );
  expect(exitCode).toBe(1);
  expect(stderr).toContain('type "object"');
  expect(stdout).toBe("");
  expect(requests).toHaveLength(0);
}, 20_000);

const PREFIX_ITEMS = {
  properties: { pair: { prefixItems: [{ type: "string" }] } },
};
const ITEMS = { properties: { pair: { items: [{ type: "string" }] } } };
const DEPENDENT = { ...ITEMS, dependentRequired: { pair: ["other"] } };

// Each keyword set only works in its own dialect.
test.each([
  ["https://json-schema.org/draft/2020-12/schema", PREFIX_ITEMS, [1]],
  ["http://json-schema.org/draft/2020-12/schema#", PREFIX_ITEMS, [1]],
  ["https://json-schema.org/draft/2019-09/schema", DEPENDENT, ["a"]],
  ["http://json-schema.org/draft-07/schema#", ITEMS, [1]],
  ["https://json-schema.org/draft-07/schema", ITEMS, [1]],
  ["http://json-schema.org/schema#", ITEMS, [1]],
  ["http://www.json-schema.org/schema/", ITEMS, [1]],
  ["https://www.json-schema.org/draft/2020-12/schema/", PREFIX_ITEMS, [1]],
  ["", ITEMS, [1]],
])("validates with the dialect %s", async ($schema, keywords, invalid) => {
  const structured = await load({ $schema, type: "object", ...keywords });
  expect(structured.serialize('{"pair": ["a"], "other": 1}')).toBe(
    '{"pair":["a"],"other":1}',
  );
  expect(() => structured.serialize(JSON.stringify({ pair: invalid }))).toThrow(
    "does not match the schema",
  );
});

test("keeps a number too large for a double instead of printing null", async () => {
  const structured = await load({
    type: "object",
    properties: { n: { type: "number" } },
  });
  expect(structured.serialize('{"n": 1e999, "m": [-1e999]}')).toBe(
    '{"n":1e999,"m":[-1e999]}',
  );
});

test("rejects an unsupported schema dialect with the schema path", async () => {
  await expect(
    load({ ...SCHEMA, $schema: "http://json-schema.org/draft-04/schema#" }),
  ).rejects.toThrow(
    'Unsupported JSON Schema dialect "http://json-schema.org/draft-04/schema#". Use draft-07, 2019-09, or 2020-12.',
  );
});

test("reports the schema path when a JSON Schema is invalid", async () => {
  await expect(
    load({ type: "object", properties: { count: { type: "not-a-type" } } }),
  ).rejects.toThrow(/Invalid JSON Schema in .*schema\.json: /);
});

test("summarizes every validation issue in the error", async () => {
  const structured = await load({
    type: "object",
    properties: {
      count: { type: "integer" },
      name: { type: "string" },
    },
    required: ["count", "name"],
    additionalProperties: false,
  });
  let message = "";
  try {
    structured.serialize('{"count": "two", "name": 5}');
  } catch (err: unknown) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toContain("does not match the schema");
  expect(message).toContain("/count");
  expect(message).toContain("/name");
});

test("--schema accepts a 2020-12 schema with formats without warnings", async () => {
  const result = await runStructured(
    {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { email: { type: "string", format: "email" } },
      required: ["email"],
    },
    '{"email": "a@example.com"}',
  );
  expect(result).toMatchObject({
    stdout: '{"email":"a@example.com"}\n',
    stderr: "",
    exitCode: 0,
  });
  expect(result.requests).toHaveLength(1);
}, 20_000);
