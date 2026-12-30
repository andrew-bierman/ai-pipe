import { jsonSchema, Output } from "ai";
import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";

const DIALECTS: Record<string, typeof Ajv | typeof Ajv2019 | typeof Ajv2020> = {
  "": Ajv,
  "json-schema.org/schema": Ajv,
  "json-schema.org/draft-07/schema": Ajv,
  "json-schema.org/draft/2019-09/schema": Ajv2019,
  "json-schema.org/draft/2020-12/schema": Ajv2020,
};

function normalizeDialect($schema: unknown): string {
  return String($schema)
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[#/]+$/g, "")
    .toLowerCase();
}

function compileSchema(definition: object, path: string) {
  const { $schema, ...schema } = definition as { $schema?: unknown };
  const Validator =
    $schema === undefined ? Ajv : DIALECTS[normalizeDialect($schema)];
  if (!Validator) {
    throw new Error(
      `Invalid JSON Schema in ${path}: Unsupported JSON Schema dialect ${JSON.stringify($schema)}. Use draft-07, 2019-09, or 2020-12.`,
    );
  }
  try {
    // Ajv has no built-in formats, so checking them would only print warnings.
    return new Validator({
      strict: false,
      validateFormats: false,
      allErrors: true,
    }).compile(schema);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON Schema in ${path}: ${message}`, {
      cause: err,
    });
  }
}

/** Rewrite JSON compactly, keeping numbers that do not fit in a double. */
function compactJson(text: string): string {
  // Not in TypeScript's library types yet.
  const { parse, rawJSON } = JSON as unknown as {
    parse(
      text: string,
      reviver: (
        key: string,
        value: unknown,
        ctx: { source: string },
      ) => unknown,
    ): unknown;
    rawJSON(text: string): unknown;
  };
  return JSON.stringify(
    parse(text, (_key, value, { source }) =>
      value === Infinity ||
      value === -Infinity ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
        ? rawJSON(source)
        : value,
    ),
  );
}

export async function loadStructuredOutput(path: string) {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`Schema file not found: ${path}`);

  let definition: unknown;
  try {
    definition = await file.json();
  } catch {
    throw new Error(`Schema file must contain valid JSON: ${path}`);
  }
  if (
    !definition ||
    typeof definition !== "object" ||
    !("type" in definition) ||
    definition.type !== "object" ||
    "$async" in definition
  ) {
    throw new Error(
      'Schema must be a synchronous JSON Schema with type "object".',
    );
  }

  const validate = compileSchema(definition, path);
  const schema = definition as Parameters<typeof jsonSchema>[0];
  return {
    output: {
      ...Output.object({ schema: jsonSchema(schema) }),
      // The SDK would throw on invalid JSON, which loses the token usage and
      // skips afterResponse plugins. `serialize` validates the final text.
      parseCompleteOutput: async ({ text }: { text: string }) => text,
    },
    instruction: `Return only a JSON object matching this JSON Schema:\n${JSON.stringify(schema)}`,
    serialize(text: string): string {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error("Model output is not valid JSON.");
      }
      if (!validate(value)) {
        const issues = validate.errors ?? [];
        const summary = issues
          .slice(0, 5)
          .map(
            (issue) =>
              `${issue.instancePath || "/"} (${issue.message ?? "invalid"})`,
          )
          .join("; ");
        const more = issues.length > 5 ? `; and ${issues.length - 5} more` : "";
        throw new Error(
          issues.length > 0
            ? `Model output does not match the schema at ${summary}${more}.`
            : "Model output does not match the schema.",
        );
      }
      return compactJson(text);
    },
  };
}

export type StructuredOutput = Awaited<ReturnType<typeof loadStructuredOutput>>;
