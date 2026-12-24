import { describe, expect, test } from "bun:test";
import { assertComplete, finishWarning } from "../completion.ts";
import {
  createTerminalFilter,
  sanitizeForTerminal,
  TerminalSanitizer,
} from "../terminal.ts";

const TTY = { isTTY: true };

describe("terminal output filter", () => {
  test.each([
    ["clipboard write", "a\x1b]52;c;aGk=\x07b", "ab"],
    ["title change ended by ST", "a\x1b]0;title\x1b\\b", "ab"],
    ["color and cursor codes", "a\x1b[31mred\x1b[2Jb", "aredb"],
    ["8-bit CSI", "a\x9b31mb", "ab"],
    ["device control string", "a\x1bPpayload\x1b\\b", "ab"],
    ["charset selection", "a\x1b(Bb", "ab"],
    ["carriage return, backspace and bell", "a\r\b\x07b", "ab"],
  ])("removes a %s", (_name, input, expected) => {
    expect(sanitizeForTerminal(input, TTY)).toBe(expected);
  });

  test("removes sequences split at any chunk boundary", () => {
    const input = "a\x1b]52;c;aGk=\x1b\\b\x1b[1mc";
    for (let i = 1; i < input.length; i++) {
      const sanitizer = new TerminalSanitizer();
      expect(
        sanitizer.write(input.slice(0, i)) + sanitizer.write(input.slice(i)),
      ).toBe("abc");
    }
  });

  test("an unterminated sequence cannot hide later lines", () => {
    expect(sanitizeForTerminal("a\x1b]0;never closed\nnext", TTY)).toBe(
      "a\nnext",
    );
  });

  test("keeps ordinary text, and leaves piped output unchanged", () => {
    const text = "héllo\t世界 🎉\n";
    expect(sanitizeForTerminal(text, TTY)).toBe(text);
    const colored = "\x1b[31mred\x1b[0m";
    expect(sanitizeForTerminal(colored, { isTTY: false })).toBe(colored);
    expect(createTerminalFilter({})(colored)).toBe(colored);
  });
});

describe("response completion", () => {
  test("only an unexplained `other` in a stream means it was cut off", () => {
    expect(() =>
      assertComplete({ finishReason: "other", streamed: true }),
    ).toThrow("ended before");
    // A local server may send a reason the SDK does not recognize.
    expect(() =>
      assertComplete({
        finishReason: "other",
        rawFinishReason: "eos_token",
        streamed: true,
      }),
    ).not.toThrow();
    expect(() => assertComplete({ finishReason: "other" })).not.toThrow();
    expect(() => assertComplete({ finishReason: "error" })).toThrow();
  });

  test("warns about truncated and filtered answers", () => {
    expect(finishWarning({ finishReason: "length" })).toContain("cut off");
    expect(finishWarning({ finishReason: "content-filter" })).toContain(
      "filter",
    );
    expect(finishWarning({ finishReason: "stop" })).toBeUndefined();
  });
});
