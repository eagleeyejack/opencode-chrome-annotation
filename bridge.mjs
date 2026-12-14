#!/usr/bin/env node
// bridge.mjs - unified local bridge exposing all supported coding agents
// (Claude Code, Antigravity, and future adapters) to the Chrome extension over
// a single HTTP server and login service.
//
//   npx opencode-annotate@latest bridge --install    run in the background and at login
//   npx opencode-annotate@latest bridge --uninstall  remove it again
//   npx opencode-annotate@latest bridge              run in the foreground
//
// From a checkout, `node bridge.mjs [--install | --uninstall]` does the same.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapter as antigravityAdapter } from "./antigravity-bridge.mjs";
import { adapter as claudeAdapter } from "./claude-bridge.mjs";
import { createLogger, isMain, runBridge } from "./bridge-core.mjs";

const ADAPTERS = [claudeAdapter, antigravityAdapter];
const BY_AGENT = new Map(ADAPTERS.map((item) => [item.agent, item]));
const log = createLogger("bridge");

async function listSessions() {
  const settled = await Promise.allSettled(
    ADAPTERS.map(async (item) => {
      const sessions = await item.listSessions();
      return sessions.map((session) => ({ ...session, agent: item.agent }));
    })
  );
  const all = [];
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i];
    if (result.status === "fulfilled") {
      all.push(...result.value);
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      log(`${ADAPTERS[i].agent} listSessions failed: ${message}`);
    }
  }
  return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

async function resolveAdapter(sessionId, agentHint) {
  if (agentHint && BY_AGENT.has(agentHint))
    return BY_AGENT.get(agentHint);
  const checks = await Promise.all(
    ADAPTERS.map(async (item) => {
      try {
        await item.checkSession(sessionId);
        return { item, ok: true };
      } catch (error) {
        return { item, ok: false, error };
      }
    })
  );
  const owner = checks.find((entry) => entry.ok);
  if (owner)
    return owner.item;
  // Prefer a specific non-generic reason (e.g. "hasn't started yet" or 503).
  const specific = checks.find((entry) => /hasn't started/i.test(entry.error?.message || ""));
  if (specific)
    throw specific.error;
  const allUnavailable = checks.every((entry) => entry.error?.status === 503);
  if (allUnavailable)
    throw checks[0].error;
  throw new Error("That chat is no longer active. Pick a running chat and try again.");
}

async function checkSession(sessionId, agentHint) {
  if (agentHint && BY_AGENT.has(agentHint)) {
    await BY_AGENT.get(agentHint).checkSession(sessionId);
    return;
  }
  await resolveAdapter(sessionId);
}

async function deliver(sessionId, text, agentHint) {
  const target = await resolveAdapter(sessionId, agentHint);
  await target.deliver(sessionId, text);
  return target.transport;
}

async function closeSession(sessionId, agentHint) {
  const target = await resolveAdapter(sessionId, agentHint);
  await target.closeSession(sessionId);
}

export const adapter = {
  name: "bridge",
  agent: "bridge",
  agents: ADAPTERS.map((item) => item.agent),
  label: "Agent Bridge",
  version: "bridge/2.4.0",
  identity: Object.assign({}, ...ADAPTERS.map((item) => item.identity)),
  transport: "unified-bridge",
  screenshotDir: join(tmpdir(), "opencode-annotate-bridge", "annotations"),
  scriptPath: fileURLToPath(import.meta.url),
  extraFiles: ADAPTERS.map((item) => item.scriptPath),
  replaces: ADAPTERS.map((item) => item.name),
  installEnv: Object.assign({}, ...ADAPTERS.map((item) => item.installEnv)),
  listSessions,
  checkSession,
  deliver,
  closeSession
};

if (isMain(import.meta.url))
  await runBridge(adapter, process.argv.slice(2));
