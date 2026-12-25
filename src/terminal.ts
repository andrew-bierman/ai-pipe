type State = "text" | "escape" | "csi" | "string" | "stringEscape";

const ESC = 0x1b;
const BEL = 0x07;
const NEWLINE = 0x0a;
const TAB = 0x09;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
/** DCS, SOS, OSC, PM and APC: sequences that run until a terminator. */
const C1_STRINGS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
const ESC_STRINGS = new Set(["P", "X", "]", "^", "_"]);

/**
 * Removes terminal control sequences from untrusted model text.
 *
 * State is kept between writes, so a sequence split across stream chunks is
 * still removed. Newlines and tabs are kept.
 */
export class TerminalSanitizer {
  private state: State = "text";

  write(chunk: string): string {
    let output = "";
    for (const char of chunk) {
      const code = char.codePointAt(0) ?? 0;

      // A newline or a new escape always ends an unfinished sequence, so a
      // malformed one cannot swallow the rest of the response.
      if (code === NEWLINE) {
        this.state = "text";
        output += char;
        continue;
      }
      if (code === ESC) {
        this.state = this.state === "string" ? "stringEscape" : "escape";
        continue;
      }

      switch (this.state) {
        case "text":
          if (code === C1_CSI) this.state = "csi";
          else if (C1_STRINGS.has(code)) this.state = "string";
          else if (
            code === TAB ||
            (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
          )
            output += char;
          break;
        case "stringEscape":
        case "escape":
          if (char === "[") this.state = "csi";
          else if (ESC_STRINGS.has(char)) this.state = "string";
          // Intermediate bytes (0x20-0x2f) continue the sequence.
          else if (code < 0x20 || code > 0x2f) this.state = "text";
          break;
        case "csi":
          if (code >= 0x40 && code <= 0x7e) this.state = "text";
          break;
        case "string":
          if (code === BEL || code === C1_ST) this.state = "text";
          break;
      }
    }
    return output;
  }
}

interface OutputStream {
  isTTY?: boolean;
}

/** Strip control sequences when writing to a terminal; leave pipes unchanged. */
export function sanitizeForTerminal(
  text: string,
  stream: OutputStream = process.stdout,
): string {
  return stream.isTTY ? new TerminalSanitizer().write(text) : text;
}

/**
 * Chunk-by-chunk version of {@link sanitizeForTerminal}.
 *
 * A character split across two chunks is held back until it is complete,
 * because writing each half on its own would print two replacement characters.
 */
export function createTerminalFilter(
  stream: OutputStream = process.stdout,
): (chunk: string) => string {
  const sanitizer = stream.isTTY ? new TerminalSanitizer() : undefined;
  let held = "";
  return (chunk) => {
    let text = held + chunk;
    held = /[\ud800-\udbff]$/.exec(text)?.[0] ?? "";
    if (held) text = text.slice(0, -1);
    return sanitizer ? sanitizer.write(text) : text;
  };
}
