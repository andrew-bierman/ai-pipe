/** Thrown when a response ended before the model finished it. */
export class IncompleteResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteResponseError";
  }
}

export interface FinishInfo {
  finishReason: string;
  /** The reason as sent by the provider, or undefined when it sent none. */
  rawFinishReason?: string;
  /** Whether the response was streamed, so a missing reason means it was cut off. */
  streamed?: boolean;
  /** Prefix that identifies the request, such as a chain step or model. */
  label?: string;
}

/**
 * Reject responses that failed or were cut off.
 *
 * The AI SDK reports `other` both for a reason it does not recognize and for a
 * stream that ended without a finish chunk. Only the second is a failure, and
 * it is the one without a raw provider reason. Some providers, such as
 * OpenRouter, send a raw reason of `error`, which the SDK also maps to `other`.
 */
export function assertComplete({
  finishReason,
  rawFinishReason,
  streamed = false,
  label,
}: FinishInfo): void {
  const prefix = label ? `${label}: ` : "";
  if (finishReason === "error" || rawFinishReason === "error") {
    throw new IncompleteResponseError(
      `${prefix}The provider reported an error before finishing the response.`,
    );
  }
  if (streamed && finishReason === "other" && !rawFinishReason) {
    throw new IncompleteResponseError(
      `${prefix}The response ended before the model finished it.`,
    );
  }
}

/** A warning for a response that is usable but was truncated or filtered. */
export function finishWarning({
  finishReason,
  label,
}: Pick<FinishInfo, "finishReason" | "label">): string | undefined {
  const prefix = label ? `${label}: ` : "";
  if (finishReason === "length") {
    return `Warning: ${prefix}The response was cut off at the output token limit.`;
  }
  if (finishReason === "content-filter") {
    return `Warning: ${prefix}The provider's content filter stopped the response.`;
  }
  return undefined;
}

/** Validate a finished response, and print any warning to stderr. */
export function checkCompletion(info: FinishInfo): void {
  assertComplete(info);
  const warning = finishWarning(info);
  if (warning) console.error(warning);
}
