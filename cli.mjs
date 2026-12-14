#!/usr/bin/env node
// cli.mjs - the package bin.
//
//   npx opencode-annotate@latest bridge [--install | --uninstall]
//   npx opencode-annotate@latest [--install | --uninstall]          (same as bridge)
//
// Legacy single-agent subcommands (`claude-bridge`, `antigravity-bridge`) remain
// supported: `--install` upgrades cleanly to the unified bridge (removing old
// per-agent login entries so chats are never listed twice), while foreground
// runs and `--uninstall` target that specific bridge.
import { runBridge } from "./bridge-core.mjs";

const BRIDGES = {
  bridge: () => import("./bridge.mjs"),
  "claude-bridge": () => import("./claude-bridge.mjs"),
  "antigravity-bridge": () => import("./antigravity-bridge.mjs")
};

const args = process.argv.slice(2);
const subcommand = args[0] && !args[0].startsWith("--") ? args[0] : "bridge";
const loader = BRIDGES[subcommand];
if (!loader) {
  console.error(`Usage: opencode-annotate <${Object.keys(BRIDGES).join(" | ")}> [--install | --uninstall]`);
  process.exit(2);
}

// Forward legacy `<agent>-bridge --install` to the unified bridge so existing
// setup prompts and docs automatically migrate users to one background service.
const forwardArgs = subcommand === args[0] ? args.slice(1) : args;
if (subcommand !== "bridge" && forwardArgs[0] === "--install") {
  console.log("Installing the unified bridge (covers Claude Code, Antigravity, and future agents)...");
  const { adapter } = await BRIDGES.bridge();
  await runBridge(adapter, forwardArgs);
} else {
  const { adapter } = await loader();
  await runBridge(adapter, args);
}
