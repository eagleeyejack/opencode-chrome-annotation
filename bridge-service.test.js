// Checks the login-service files --install writes on each platform. These are
// pure builders, so every platform's output is checked on any OS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDir, launchdPlist, removeFiles, systemdUnit, windowsCommandLine, windowsLauncher } from "./bridge-service.mjs";

test("installDir picks the per-platform data folder", () => {
  assert.equal(installDir("darwin", {}, "/Users/a"), "/Users/a/Library/Application Support/opencode-annotate");
  assert.equal(installDir("linux", {}, "/home/a"), "/home/a/.local/share/opencode-annotate");
  assert.equal(installDir("linux", { XDG_DATA_HOME: "/data" }, "/home/a"), "/data/opencode-annotate");
  assert.match(installDir("win32", { LOCALAPPDATA: "C:/Users/a/AppData/Local" }, "C:/Users/a"), /AppData\/Local\/opencode-annotate$/);
});

test("launchd plist pins node, keeps the job alive and passes env", () => {
  const plist = launchdPlist({
    label: "com.opencode-annotate.claude-bridge",
    args: ["/opt/node & co/bin/node", "/x/claude-bridge.mjs"],
    env: { CLAUDE_CONFIG_DIR: "/cfg", EMPTY: undefined },
    logPath: "/x/claude-bridge.log"
  });
  assert.match(plist, /<string>\/opt\/node &amp; co\/bin\/node<\/string>/);
  assert.match(plist, /<key>CLAUDE_CONFIG_DIR<\/key>\n\s*<string>\/cfg<\/string>/);
  assert.doesNotMatch(plist, /EMPTY/);
  assert.match(plist, /<key>RunAtLoad<\/key>\n\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\n\s*<false\/>/);
});

test("launchd plist leaves out EnvironmentVariables when there is no env", () => {
  const plist = launchdPlist({ label: "l", args: ["n", "s"], env: {}, logPath: "/l" });
  assert.doesNotMatch(plist, /EnvironmentVariables/);
});

test("Windows Run entry only names the launcher, so it stays short", () => {
  const launcher = "C:\\Users\\A B\\AppData\\Local\\opencode-annotate\\claude-bridge.cmd";
  const line = windowsCommandLine(launcher);
  assert.equal(line, `conhost.exe --headless cmd.exe /d /c "${launcher}"`);
  assert.ok(line.length < 260);
});

test("Windows launcher sets env, logs, and restarts only after a crash", () => {
  const text = windowsLauncher({
    nodePath: "C:\\Users\\A\\AppData\\Roaming\\fnm\\node-versions\\v22\\installation\\node.exe",
    scriptPath: "C:\\Users\\A\\AppData\\Local\\opencode-annotate\\claude-bridge.mjs",
    logPath: "C:\\Users\\A\\AppData\\Local\\opencode-annotate\\claude-bridge.log",
    env: { CLAUDE_CONFIG_DIR: "C:\\cfg 100%", EMPTY: "" }
  });
  const lines = text.split("\r\n");
  assert.equal(lines[0], "@echo off");
  assert.ok(lines.includes('set "CLAUDE_CONFIG_DIR=C:\\cfg 100%%"'));
  assert.ok(!text.includes("EMPTY"));
  assert.ok(lines.includes('"C:\\Users\\A\\AppData\\Roaming\\fnm\\node-versions\\v22\\installation\\node.exe" "C:\\Users\\A\\AppData\\Local\\opencode-annotate\\claude-bridge.mjs" >> "C:\\Users\\A\\AppData\\Local\\opencode-annotate\\claude-bridge.log" 2>&1'));
  assert.ok(lines.includes("if errorlevel 1 ("));
  assert.ok(lines.includes("  goto run"));
});

test("systemd unit quotes paths, escapes % and restarts on failure", () => {
  const unit = systemdUnit({
    description: "opencode-annotate claude-bridge",
    args: ["/home/a/.nvm/versions/node/v22/bin/node", "/home/a/my 100% dir/claude-bridge.mjs"],
    env: { CLAUDE_CONFIG_DIR: "/home/a/.claude-work" }
  });
  assert.match(unit, /^ExecStart="\/home\/a\/\.nvm\/versions\/node\/v22\/bin\/node" "\/home\/a\/my 100%% dir\/claude-bridge\.mjs"$/m);
  assert.match(unit, /^Environment="CLAUDE_CONFIG_DIR=\/home\/a\/\.claude-work"$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("removeFiles keeps shared core/service while another bridge is installed", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-svc-"));
  try {
    for (const file of ["bridge.mjs", "claude-bridge.mjs", "antigravity-bridge.mjs", "bridge-core.mjs", "bridge-service.mjs"])
      writeFileSync(join(dir, file), "");
    removeFiles({ files: ["/src/antigravity-bridge.mjs", "/src/bridge-core.mjs", "/src/bridge-service.mjs"] }, dir);
    assert.equal(existsSync(join(dir, "antigravity-bridge.mjs")), false);
    assert.equal(existsSync(join(dir, "bridge.mjs")), true);
    assert.equal(existsSync(join(dir, "bridge-core.mjs")), true);
    assert.equal(existsSync(join(dir, "bridge-service.mjs")), true);
    removeFiles({ files: ["/src/claude-bridge.mjs", "/src/bridge-core.mjs", "/src/bridge-service.mjs"] }, dir);
    assert.equal(existsSync(join(dir, "claude-bridge.mjs")), false);
    assert.equal(existsSync(join(dir, "bridge.mjs")), true);
    assert.equal(existsSync(join(dir, "bridge-core.mjs")), true);
    assert.equal(existsSync(join(dir, "bridge-service.mjs")), true);
    removeFiles({ files: ["/src/bridge.mjs", "/src/bridge-core.mjs", "/src/bridge-service.mjs"] }, dir);
    assert.equal(existsSync(join(dir, "bridge.mjs")), false);
    assert.equal(existsSync(join(dir, "bridge-core.mjs")), false);
    assert.equal(existsSync(join(dir, "bridge-service.mjs")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
