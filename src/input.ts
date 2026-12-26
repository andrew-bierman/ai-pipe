import type { ImagePart, TextPart } from "ai";

/**
 * Build user message content from prompt text and images.
 *
 * Returns the plain text prompt when no images are attached, preserving the
 * string content shape expected by text-only requests and session history.
 * When images are present, returns an array of text and image parts with the
 * prompt text first (omitted when empty) followed by each image data URL.
 */
export function buildUserContent(
  prompt: string,
  images?: { url: string }[],
): string | (TextPart | ImagePart)[] {
  if (!images || images.length === 0) return prompt;
  const parts: (TextPart | ImagePart)[] = [];
  if (prompt) parts.push({ type: "text", text: prompt });
  for (const image of images) {
    parts.push({ type: "image", image: image.url });
  }
  return parts;
}

/**
 * Load a file's content as a Data URL (base64 encoded).
 * Used for images and other binary attachments.
 */
export async function loadAsDataUrl(
  path: string,
  mimeType: string,
): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`File not found: ${path}`);
  }
  const arrayBuffer = await file.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString("base64");
  return `data:${mimeType};base64,${base64}`;
}

/**
 * Options for the loadOrExit helper function.
 */
interface LoadOrExitOptions<T> {
  label: string;
  fn: (path: string) => Promise<T>;
  paths: string[];
}

/**
 * Helper to reduce duplication between readFiles and readImages.
 * Validates file exists, then applies the processing function.
 * Throws with label-prefixed error message on failure.
 */
async function loadOrExit<T>({
  label,
  fn,
  paths,
}: LoadOrExitOptions<T>): Promise<T[]> {
  const results: T[] = [];
  for (const path of paths) {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      throw new Error(`${label} not found: ${path}`);
    }
    results.push(await fn(path));
  }
  return results;
}

/**
 * Read one or more files and return their contents formatted as markdown
 * code blocks, each prefixed with the file path as a heading.
 *
 * @param paths - Array of file paths to read.
 * @returns A single string with all file contents, separated by double newlines.
 * @throws If any file does not exist.
 */
export async function readFiles(paths: string[]): Promise<string> {
  const parts = await loadOrExit({
    label: "File",
    fn: async (path: string) => {
      const text = await Bun.file(path).text();
      // A fence longer than any in the file keeps the file from closing it.
      let fence = "```";
      for (const [ticks] of text.matchAll(/`{3,}/g)) {
        if (ticks.length >= fence.length) fence = `${ticks}\``;
      }
      return `# ${path}\n${fence}\n${text}\n${fence}`;
    },
    paths,
  });
  return parts.join("\n\n");
}

/** Detect an image type from its first bytes, defaulting to PNG. */
async function sniffImageType(file: Blob): Promise<string> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const startsWith = (bytes: number[], offset = 0) =>
    bytes.every((byte, i) => head[offset + i] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    startsWith([0x52, 0x49, 0x46, 0x46]) &&
    startsWith([0x57, 0x45, 0x42, 0x50], 8)
  )
    return "image/webp";
  return "image/png";
}

/**
 * Read one or more image files and return them as base64-encoded data URLs.
 *
 * The MIME type is detected from each file's content. Used for vision model
 * support with the `-i` / `--image` CLI flag.
 *
 * @param paths - Array of image file paths to read.
 * @returns An array of objects with `url` properties containing data URLs.
 * @throws If any image file does not exist or is empty.
 */
export async function readImages(paths: string[]): Promise<{ url: string }[]> {
  return loadOrExit({
    label: "Image",
    fn: async (path: string) => {
      const file = Bun.file(path);
      // Bun reports unknown extensions as octet-stream, never as empty.
      const mimeType =
        !file.type || file.type === "application/octet-stream"
          ? await sniffImageType(file)
          : file.type;
      // The SDK turns a text type into prompt text, hiding the mistake.
      if (mimeType.startsWith("text/")) {
        throw new Error(
          `Not an image (${mimeType.split(";")[0]}): ${path}. Use --file to include a text file.`,
        );
      }
      const dataUrl = await loadAsDataUrl(path, mimeType);
      if (dataUrl.endsWith(",")) throw new Error(`Image is empty: ${path}`);
      return { url: dataUrl };
    },
    paths,
  });
}

export interface BuildPromptOptions {
  prompt: string | null;
  fileContent?: string | null;
  stdinContent?: string | null;
}

/**
 * Build the final prompt string from argument text, file contents, and stdin.
 *
 * Non-null parts are joined with double newlines. The order is:
 * argument prompt, file content, stdin content.
 * Breaking change (pre-1.0): signature changed from positional args to object param.
 *
 * @param options - Object containing prompt, fileContent, and stdinContent.
 * @returns The combined prompt string (may be empty if all inputs are null).
 */
export function buildPrompt({
  prompt,
  fileContent = null,
  stdinContent = null,
}: BuildPromptOptions): string {
  const parts: string[] = [];
  if (prompt) parts.push(prompt);
  if (fileContent) parts.push(fileContent);
  if (stdinContent) parts.push(stdinContent);
  return parts.join("\n\n");
}

/**
 * Read all remaining data from standard input as text.
 *
 * @returns The stdin content with trailing whitespace trimmed.
 */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(Buffer.from(chunk));
  }
  // Like Bun.file().text(), this removes a byte order mark and decodes UTF-16.
  return (await new Blob(chunks).text()).trimEnd();
}
