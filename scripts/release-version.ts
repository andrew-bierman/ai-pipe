// Prints the version in package.json, or fails when it is not stable SemVer.
async function main() {
  const [mode] = Bun.argv.slice(2);
  if (mode !== "current") throw new Error("Expected current.");

  const { version } = await Bun.file("package.json").json();
  const part = "(0|[1-9]\\d*)";
  if (
    typeof version !== "string" ||
    !new RegExp(`^${part}\\.${part}\\.${part}$`).test(version)
  ) {
    throw new Error("package.json version must use stable SemVer (X.Y.Z).");
  }
  console.log(version);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
