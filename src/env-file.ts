import { parseEnv } from "node:util";

/**
 * Load variables from an explicitly chosen env file into `env`.
 *
 * Variables that are already set win, so a file cannot replace credentials or
 * endpoints from the caller's environment. A blank value counts as unset, as it
 * does everywhere else credentials are read: CI that exports `KEY=` for a
 * missing secret would otherwise hide the key in the file.
 */
export async function loadEnvFile(
  path: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`Env file not found: ${path}`);
  for (const [name, value] of Object.entries(parseEnv(await file.text()))) {
    if (!env[name]?.trim()) env[name] = value;
  }
}
