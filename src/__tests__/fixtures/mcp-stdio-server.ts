// A stdio MCP server: bun mcp-stdio-server.ts EVENTS_URL [MODE...]
const [eventsUrl, ...modes] = process.argv.slice(2);
const mode = (name: string) => modes.includes(name);
const notify = (event: string, pid = process.pid) =>
  fetch(`${eventsUrl}/${event}`, { method: "POST", body: `${pid}` });

if (mode("ignore-sigterm")) {
  process.on("SIGTERM", () => {});
  // Outlive stdin, but not a failed test run.
  setTimeout(() => process.exit(), 30_000);
}
if (mode("helper")) {
  // Holds stdout open after this process ends, but not after a failed test run.
  const helper = Bun.spawn(["sleep", "30"], {
    stdio: ["ignore", "inherit", "ignore"],
  });
  helper.unref();
  await notify("start", helper.pid);
}
await notify("start");

for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const send = (reply: object) =>
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`,
    );
  const result = (value: object) => send({ result: value });

  if (method === "initialize") {
    if (mode("hang-init")) {
      await notify("init");
      continue;
    }
    result({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    result({ tools: [{ name: "lookup", inputSchema: { type: "object" } }] });
  } else if (method === "tools/call") {
    await notify("call");
    if (mode("hang-call")) continue;
    if (mode("crash-call")) process.exit(9);
    if (mode("rpc-error")) {
      send({ error: { code: -32602, message: "bad params" } });
      continue;
    }
    const text = mode("is-error") ? "permission denied" : process.cwd();
    result({ isError: mode("is-error"), content: [{ type: "text", text }] });
  }
}
