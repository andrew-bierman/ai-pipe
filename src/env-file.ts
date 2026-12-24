import { parseEnv } from "node:util";

/**
 * Load variables from an explicitly chosen env file into `env`.
 *
 * Variables that are already set win, so a file cannot replace credentials or
 * endpoints from the caller's environment.
 */
export async function loadEnvFile(
  path: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`Env file not found: ${path}`);
  for (const [name, value] of Object.entries(parseEnv(await file.text()))) {
    if (env[name] === undefined) env[name] = value;
  }
}
