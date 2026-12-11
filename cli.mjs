#!/usr/bin/env node
// cli.mjs - the package bin. Picks the agent bridge from the first argument:
//
//   npx opencode-annotate@latest claude-bridge [--install | --uninstall]
//   npx opencode-annotate@latest antigravity-bridge [--install | --uninstall]
//
// With no bridge named it runs the Claude Code bridge, as earlier versions did.
import { runBridge } from "./bridge-core.mjs";

const BRIDGES = {
  "claude-bridge": () => import("./claude-bridge.mjs"),
  "antigravity-bridge": () => import("./antigravity-bridge.mjs")
};

const args = process.argv.slice(2);
const named = BRIDGES[args[0]];
if (!named && args[0] !== undefined && !args[0].startsWith("--")) {
  console.error(`Usage: opencode-annotate <${Object.keys(BRIDGES).join(" | ")}> [--install | --uninstall]`);
  process.exit(2);
}
const { adapter } = await (named || BRIDGES["claude-bridge"])();
await runBridge(adapter, args);
