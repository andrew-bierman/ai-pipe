import { z } from "zod";
import type { JsonOutput } from "./execute.ts";

/** Zod schema for validating output format values. */
export const OutputFormatSchema = z.enum(["json", "yaml", "csv", "text"]);

/** Supported output format types. */
export type OutputFormat = z.infer<typeof OutputFormatSchema>;

/**
 * Format the response in the specified output format.
 *
 * Dispatches to the appropriate serializer based on the format string.
 *
 * @param data - The structured JSON output from the LLM call.
 * @param format - The desired output format (json, yaml, csv, text).
 * @returns The formatted string representation of the data.
 */
export function formatOutput(data: JsonOutput, format: OutputFormat): string {
  switch (format) {
    case "json":
      return JSON.stringify(data, null, 2);
    case "yaml":
      return toYaml(data);
    case "csv":
      return toCsv(data);
    case "text":
      return data.text;
  }
}

/**
 * Convert to YAML format.
 *
 * @param data - The structured JSON output to serialize.
 * @returns A YAML-formatted string.
 */
function toYaml(data: JsonOutput): string {
  const { inputTokens, outputTokens, totalTokens } = data.usage;
  const usage = {
    inputTokens: inputTokens ?? null,
    outputTokens: outputTokens ?? null,
    totalTokens: totalTokens ?? null,
    ...(data.usage.inputTokenDetails !== undefined
      ? { inputTokenDetails: data.usage.inputTokenDetails }
      : {}),
    ...(data.usage.outputTokenDetails !== undefined
      ? { outputTokenDetails: data.usage.outputTokenDetails }
      : {}),
    ...(data.usage.raw !== undefined ? { raw: data.usage.raw } : {}),
  };
  return Bun.YAML.stringify(
    {
      text: data.text,
      model: data.model,
      usage,
      finishReason: data.finishReason,
      ...(data.sources !== undefined ? { sources: data.sources } : {}),
      ...(data.reasoning !== undefined ? { reasoning: data.reasoning } : {}),
      ...(data.toolCalls !== undefined ? { toolCalls: data.toolCalls } : {}),
      ...(data.providerMetadata !== undefined
        ? { providerMetadata: data.providerMetadata }
        : {}),
      ...(data.response !== undefined ? { response: data.response } : {}),
    },
    null,
    2,
  );
}

/**
 * Convert to CSV format (headers + single row).
 *
 * Produces a two-line CSV with headers and one data row.
 * Headers: text,model,inputTokens,outputTokens,totalTokens,finishReason
 *
 * Values are properly escaped per RFC 4180:
 * - Fields containing commas, quotes, or newlines are wrapped in double quotes
 * - Double quotes within fields are escaped by doubling them
 *
 * @param data - The structured JSON output to serialize.
 * @returns A CSV-formatted string with headers and one data row.
 */
function toCsv(data: JsonOutput): string {
  const headers = [
    "text",
    "model",
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "finishReason",
  ];

  const values = [
    csvEscapeField(data.text),
    csvEscapeField(data.model),
    csvEscapeField(String(data.usage.inputTokens ?? "")),
    csvEscapeField(String(data.usage.outputTokens ?? "")),
    csvEscapeField(String(data.usage.totalTokens ?? "")),
    csvEscapeField(data.finishReason),
  ];

  return `${headers.join(",")}\n${values.join(",")}`;
}

/**
 * Escape a field value for safe CSV output per RFC 4180.
 *
 * If the field contains commas, double quotes, or line breaks, it is wrapped
 * in double quotes. Any internal double quotes are escaped by doubling them.
 *
 * @param field - The field value to escape.
 * @returns The escaped CSV field.
 */
function csvEscapeField(field: string): string {
  if (/[",\r\n]/.test(field)) {
    const escaped = field.replace(/"/g, '""');
    return `"${escaped}"`;
  }
  return field;
}
