// bridge-service.mjs - `--install` / `--uninstall` for an agent bridge: keeps
// it running in the background, independent of any terminal or chat, and
// starts it again at every login.
//
//   macOS    LaunchAgent (launchd), logs to ~/Library/Logs/<name>.log
//   Windows  per-user Run entry (HKCU, no admin needed) pointing at a small
//            launcher .cmd that sets env and restarts the bridge if it
//            crashes; started now through WMI so it outlives the terminal that
//            ran the install. Logs to %LOCALAPPDATA%\opencode-annotate\<name>.log
//   Linux    systemd user service, logs to the journal
//
// npx runs the bridge from a cache folder npm may clear, so every platform
// runs a copy of the bridge files kept in installDir(), pinned to the node
// binary that ran the install (login services have no shell PATH: nvm, fnm,
// Homebrew). Run --install again after switching Node versions.
//
// A spec is a plain object:
//   name   CLI subcommand and file stem, e.g. "claude-bridge"
//   files  absolute paths to copy; files[0] is the script node runs
//   env    environment to pass through, e.g. { CLAUDE_CONFIG_DIR }
//   stopRunning()  stops a copy already running (say, one an agent started in
//                  its own shell), which would make the service exit at once
//   isRunning()    true once the bridge answers, so install can confirm it
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const APP_DIR = "opencode-annotate";

function definedEnv(env) {
  return Object.entries(env || {}).filter(([, value]) => value);
}

export function installDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "darwin")
    return join(home, "Library", "Application Support", APP_DIR);
  if (platform === "win32")
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), APP_DIR);
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), APP_DIR);
}

function copyFiles(spec, dir) {
  mkdirSync(dir, { recursive: true });
  for (const file of spec.files)
    copyFileSync(file, join(dir, basename(file)));
  return join(dir, basename(spec.files[0]));
}

// Only drop shared modules (files[1..]) once no other bridge scripts remain.
export function removeFiles(spec, dir) {
  rmSync(join(dir, basename(spec.files[0])), { force: true });
  let others = [];
  try {
    others = readdirSync(dir).filter((file) => file === "bridge.mjs" || file.endsWith("-bridge.mjs"));
  } catch {}
  if (others.length)
    return;
  for (const file of spec.files.slice(1))
    rmSync(join(dir, basename(file)), { force: true });
}

function run(command, args) {
  return spawnSync(command, args, { encoding: "utf-8" });
}

function output(result) {
  return (result.stderr || result.stdout || result.error?.message || "").trim();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- macOS: LaunchAgent -----------------------------------------------------

function launchLabel(spec) {
  return `com.opencode-annotate.${spec.name}`;
}

function launchAgentPath(spec) {
  return join(homedir(), "Library", "LaunchAgents", `${launchLabel(spec)}.plist`);
}

function xml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function launchdPlist({ label, args, env, logPath }) {
  const entries = definedEnv(env);
  let envBlock = "";
  if (entries.length) {
    const lines = entries.map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`);
    envBlock = `  <key>EnvironmentVariables</key>\n  <dict>\n${lines.join("\n")}\n  </dict>\n`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

async function installMac(spec) {
  const label = launchLabel(spec);
  const plistPath = launchAgentPath(spec);
  const logPath = join(homedir(), "Library", "Logs", `${spec.name}.log`);
  const scriptPath = copyFiles(spec, installDir());
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPath, launchdPlist({ label, args: [process.execPath, scriptPath], env: spec.env, logPath }));
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${label}`;
  run("launchctl", ["bootout", service]); // fails harmlessly when not loaded
  // bootout returns before the old job is gone; bootstrapping too soon fails
  // with "5: Input/output error", so wait for it to unload, then retry.
  for (let i = 0; i < 50 && run("launchctl", ["print", service]).status === 0; i++)
    await sleep(100);
  let result = run("launchctl", ["bootstrap", domain, plistPath]);
  for (let attempt = 0; attempt < 5 && result.status !== 0; attempt++) {
    await sleep(500);
    result = run("launchctl", ["bootstrap", domain, plistPath]);
  }
  if (result.status !== 0)
    throw new Error(`launchctl bootstrap failed: ${output(result)}`);
  return { entry: plistPath, scriptPath, log: logPath };
}

function uninstallMac(spec) {
  const plistPath = launchAgentPath(spec);
  run("launchctl", ["bootout", `gui/${process.getuid()}/${launchLabel(spec)}`]);
  rmSync(plistPath, { force: true });
  removeFiles(spec, installDir());
  return plistPath;
}

// ---- Windows: HKCU Run entry ------------------------------------------------

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function runValueName(spec) {
  return `opencode-annotate-${spec.name}`;
}

// conhost --headless (Windows 10 1809+) gives cmd a console without a window.
// The Run entry only names the launcher: Run values are capped at 260
// characters, which a long node path (nvm, fnm) plus the script would pass.
export function windowsCommandLine(launcherPath) {
  return `conhost.exe --headless cmd.exe /d /c "${launcherPath}"`;
}

// chcp 65001 reads the UTF-8 file correctly for non-ASCII user folders.
// cmd expands %VAR% even inside quotes, so literal % is doubled. A non-zero
// exit (crash) restarts after 5s; exit 0 (stopped, or another copy already
// running) ends the loop. ping is the wait because timeout needs console input.
export function windowsLauncher({ nodePath, scriptPath, logPath, env }) {
  const cmdValue = (value) => String(value).replace(/%/g, "%%");
  const setLines = definedEnv(env).map(([key, value]) => `set "${key}=${cmdValue(value)}"\r\n`).join("");
  return `@echo off\r\nchcp 65001 >nul\r\n${setLines}:run\r\n"${cmdValue(nodePath)}" "${cmdValue(scriptPath)}" >> "${cmdValue(logPath)}" 2>&1\r\nif errorlevel 1 (\r\n  ping -n 6 127.0.0.1 >nul\r\n  goto run\r\n)\r\n`;
}

function powershell(script) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);
}

function psString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Stops the launcher and bridge started from the installed copy for this
// bridge only, so a reinstall runs the new one without touching other bridges.
function stopWindowsBridge(dir, name) {
  const match = `*${join(dir, name)}*`;
  powershell(`Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe'" | Where-Object { $_.CommandLine -like ${psString(match)} } | Invoke-CimMethod -MethodName Terminate | Out-Null`);
}

// Win32_Process.Create starts it outside this terminal's process tree, so it
// keeps running when the terminal or the agent chat that ran --install closes.
function startWindowsBridge(commandLine) {
  const result = powershell(`$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psString(commandLine)} }; exit $r.ReturnValue`);
  if (result.status !== 0)
    throw new Error(`Could not start the bridge: ${output(result) || `exit ${result.status}`}`);
}

function launcherPath(spec, dir) {
  return join(dir, `${spec.name}.cmd`);
}

async function installWindows(spec) {
  const dir = installDir();
  stopWindowsBridge(dir, spec.name);
  const scriptPath = copyFiles(spec, dir);
  const logPath = join(dir, `${spec.name}.log`);
  const launcher = launcherPath(spec, dir);
  writeFileSync(launcher, windowsLauncher({ nodePath: process.execPath, scriptPath, logPath, env: spec.env }));
  const commandLine = windowsCommandLine(launcher);
  const result = run("reg.exe", ["add", RUN_KEY, "/v", runValueName(spec), "/t", "REG_SZ", "/d", commandLine, "/f"]);
  if (result.status !== 0)
    throw new Error(`Could not add the login entry: ${output(result)}`);
  startWindowsBridge(commandLine);
  return { entry: `${RUN_KEY}\\${runValueName(spec)}`, scriptPath, log: logPath };
}

function uninstallWindows(spec) {
  const dir = installDir();
  run("reg.exe", ["delete", RUN_KEY, "/v", runValueName(spec), "/f"]);
  stopWindowsBridge(dir, spec.name);
  removeFiles(spec, dir);
  rmSync(launcherPath(spec, dir), { force: true });
  return `${RUN_KEY}\\${runValueName(spec)}`;
}

// ---- Linux: systemd user service --------------------------------------------

function unitName(spec) {
  return `opencode-annotate-${spec.name}.service`;
}

function unitPath(spec) {
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "systemd", "user", unitName(spec));
}

// systemd expands % specifiers and splits on spaces, so double % and quote.
function systemdQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/%/g, "%%")}"`;
}

export function systemdUnit({ description, args, env }) {
  const envLines = definedEnv(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}\n`).join("");
  return `[Unit]
Description=${description}

[Service]
ExecStart=${args.map(systemdQuote).join(" ")}
${envLines}Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function systemctl(args) {
  return run("systemctl", ["--user", ...args]);
}

async function installLinux(spec) {
  const probe = systemctl(["show-environment"]);
  if (probe.status !== 0)
    throw new Error(`systemd user services aren't available here (${output(probe) || "systemctl not found"}). Run \`npx opencode-annotate@latest ${spec.name}\` from your login scripts instead.`);
  const scriptPath = copyFiles(spec, installDir());
  const path = unitPath(spec);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, systemdUnit({
    description: `opencode-annotate ${spec.name}`,
    args: [process.execPath, scriptPath],
    env: spec.env
  }));
  for (const args of [["daemon-reload"], ["enable", unitName(spec)], ["restart", unitName(spec)]]) {
    const result = systemctl(args);
    if (result.status !== 0)
      throw new Error(`systemctl --user ${args.join(" ")} failed: ${output(result)}`);
  }
  return { entry: path, scriptPath, log: `journalctl --user -u ${unitName(spec)}` };
}

function uninstallLinux(spec) {
  const path = unitPath(spec);
  systemctl(["disable", "--now", unitName(spec)]);
  rmSync(path, { force: true });
  systemctl(["daemon-reload"]);
  removeFiles(spec, installDir());
  return path;
}

// ---- entry points -----------------------------------------------------------

const PLATFORMS = {
  darwin: { install: installMac, uninstall: uninstallMac },
  win32: { install: installWindows, uninstall: uninstallWindows },
  linux: { install: installLinux, uninstall: uninstallLinux }
};

function platformService(spec) {
  const service = PLATFORMS[process.platform];
  if (!service)
    throw new Error(`--install doesn't support ${process.platform}. Run \`npx opencode-annotate@latest ${spec.name}\` from your login scripts instead.`);
  return service;
}

async function waitUntil(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check())
      return true;
    await sleep(250);
  }
  return false;
}

// Removes a superseded per-agent login entry (e.g. claude-bridge when moving
// to the unified bridge) without deleting script files the new bridge imports.
function uninstallLegacyEntry(name) {
  const spec = { name, files: [] };
  if (process.platform === "darwin") {
    const plistPath = launchAgentPath(spec);
    run("launchctl", ["bootout", `gui/${process.getuid()}/${launchLabel(spec)}`]);
    rmSync(plistPath, { force: true });
  } else if (process.platform === "win32") {
    const dir = installDir();
    run("reg.exe", ["delete", RUN_KEY, "/v", runValueName(spec), "/f"]);
    stopWindowsBridge(dir, name);
    rmSync(launcherPath(spec, dir), { force: true });
  } else if (process.platform === "linux") {
    const path = unitPath(spec);
    systemctl(["disable", "--now", unitName(spec)]);
    rmSync(path, { force: true });
    systemctl(["daemon-reload"]);
  }
}

export async function installService(spec) {
  const service = platformService(spec);
  for (const legacy of spec.replaces || [])
    uninstallLegacyEntry(legacy);
  await spec.stopRunning();
  const { entry, scriptPath, log } = await service.install(spec);
  if (!(await waitUntil(spec.isRunning, 10000)))
    throw new Error(`Installed ${entry}, but the bridge didn't start within 10s. Check the log: ${log}`);
  console.log(`Installed ${entry}`);
  console.log(`Runs ${scriptPath} with ${process.execPath}`);
  console.log(`The bridge is running and starts again at every login. Log: ${log}`);
  console.log(`Remove it with: npx opencode-annotate@latest ${spec.name} --uninstall`);
}

export function uninstallService(spec) {
  const service = platformService(spec);
  for (const legacy of spec.replaces || [])
    uninstallLegacyEntry(legacy);
  const entry = service.uninstall(spec);
  console.log(`Removed ${entry} and the installed bridge`);
}
