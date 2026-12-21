// Checks this Mac is ready to run WindTunnel with Skydive, and says exactly what
// to fix. Opens Skydive once (without typing anything, so nothing is billed).
//
//   npm run skydive:doctor
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ensureBuilt, openMode, saveState, settings, sky } from "./skyctl.mjs";

const results = [];
const check = (ok, name, fix = "") => {
  results.push({ ok, name, fix });
  console.log(`${ok ? "OK  " : "FIX "} ${name}${ok || !fix ? "" : `\n       -> ${fix}`}`);
  return ok;
};
const output = (file, args) => {
  try { return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { return null; }
};
const has = (tool) => output("/bin/sh", ["-c", `command -v ${tool}`]) !== null;
const config = settings();

console.log("\nChecking this Mac for the Skydive experiment...\n");

const mac = process.platform === "darwin";
const version = mac ? output("sw_vers", ["-productVersion"]) ?? "" : "";
check(mac && Number(version.split(".")[0]) >= 26, `macOS 26 or later (found ${mac ? version || "unknown" : process.platform})`,
  "Skydive needs macOS 26. Update macOS in System Settings > General > Software Update.");
check(os.arch() === "arm64", "Apple silicon Mac", "The test sites need an Apple silicon Mac (M1 or later).");

const [major, minor] = process.versions.node.split(".").map(Number);
check(major > 20 || (major === 20 && minor >= 11), `Node.js 20.11 or later (found ${process.versions.node})`, "Run: brew install node");

check(has("docker") && output("docker", ["info", "--format", "{{.ServerVersion}}"]) !== null, "Docker Desktop is running",
  "Install Docker Desktop from docker.com, open it, wait until it says it is running.");
for (const [tool, formula] of [["jq", "jq"], ["flock", "flock"], ["git", "git"]]) {
  check(has(tool), `${tool} is installed`, `Run: brew install ${formula}`);
}
const gnu = (tool, needle) => (output(tool, ["--version"]) ?? "").includes(needle);
check(gnu("realpath", "GNU coreutils") && gnu("tar", "GNU tar") && gnu("find", "GNU findutils"), "GNU coreutils, tar and find are first on PATH",
  "Run: brew install coreutils gnu-tar findutils — then always start with npm run (it sets PATH for you).");

check(fs.existsSync(config.chrome ?? chromium.executablePath()), "Test browser is installed", "Run: npx playwright install chromium");

let built = false;
try { ensureBuilt({ log: (message) => console.log(`     ${message}`) }); built = true; }
catch (error) { check(false, "Skydive helper builds", error.message.replace(/^skydive-infra: /, "")); }
if (built) check(true, "Skydive helper builds");

let trusted = false;
const terminal = built ? await sky("frontmost", [], { allowFail: true }) : null;
if (built) {
  const report = await sky("doctor", ["--prompt", "--match", config.match], { allowFail: true });
  trusted = report.trusted === true;
  const terminalName = terminal?.app?.name || "Terminal";
  const permissionFix = `System Settings > Privacy & Security > System & App Protection Override (older macOS: Accessibility): `
    + `turn on ${terminalName}, with "Control Your Mac, Apps, and Settings" and "Read and Monitor Everything" allowed. `
    + `Then quit ${terminalName} completely (Cmd+Q), reopen it, and run this again.`;
  check(trusted, `${terminalName} may read and control other apps`, permissionFix);
  if (!trusted || report.postEvents !== true) {
    console.log(`       (details: trust flag ${report.axApi}, app access ${report.axWorks}, keystrokes ${report.postEvents}, `
      + `run from ${terminalName})`);
  }
  if (trusted) check(report.postEvents === true, `${terminalName} may send keystrokes`, permissionFix);
  if (trusted) check(report.screenCapture === true, `${terminalName} may read text on screen (Skydive shows its answer only on screen)`,
    `System Settings > Privacy & Security > Screen & System Audio Recording: turn on ${terminalName}. `
    + `Then quit ${terminalName} completely (Cmd+Q), reopen it, and run this again.`);
  trusted = trusted && report.postEvents === true;
}

if (trusted) {
  let opened = null;
  try {
    opened = await sky("open", ["--match", config.match, ...openMode(config), "--timeout", "12",
      ...(config.bundlePath ? ["--bundle-path", config.bundlePath] : [])], { timeoutMs: 25_000 });
  } catch (error) {
    check(false, "Skydive opens and its text box is ready",
      "Open Skydive from the bottom of the ChatGPT sidebar and leave it open. "
      + "If it is listening, press Command+D to switch it to Typing. Then run this again.");
    const dump = await sky("doctor", ["--match", config.match], { allowFail: true });
    fs.mkdirSync(path.join(import.meta.dirname, ".bin"), { recursive: true });
    fs.writeFileSync(path.join(import.meta.dirname, ".bin", "doctor.json"), JSON.stringify({ error: error.result ?? error.message, dump }, null, 2));
    console.log("       (details saved to skydive/.bin/doctor.json)");
    await sky("stop", ["--match", config.match], { allowFail: true });
  }
  if (opened) {
    check(true, `Skydive opens and its text box is ready (${opened.app?.name ?? "?"})`);
    if (opened.app?.path) saveState({ bundlePath: opened.app.path });
    const snapshot = await sky("snapshot", ["--pid", String(opened.app.pid)], { allowFail: true });
    check((snapshot.texts ?? []).length > 0, "Skydive's on-screen text is readable",
      "Send skydive/.bin/doctor.json to Claude: Skydive's text could not be read.");
    fs.mkdirSync(path.join(import.meta.dirname, ".bin"), { recursive: true });
    fs.writeFileSync(path.join(import.meta.dirname, ".bin", "doctor.json"), JSON.stringify({ opened, snapshot }, null, 2));
    await sky("stop", ["--pid", String(opened.app.pid)], { allowFail: true });

    // Can we quit Skydive between attempts and get it back? If not, keep it open instead.
    const quit = await sky("quit", ["--pid", String(opened.app.pid)], { allowFail: true });
    let reopened = null;
    if (quit.ok && quit.terminated) {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      reopened = await sky("open", ["--match", config.match, ...openMode(config), "--timeout", "15",
        ...(opened.app?.path ? ["--bundle-path", opened.app.path] : [])], { allowFail: true, timeoutMs: 25_000 });
    }
    const canQuit = reopened?.ok === true;
    saveState({ quitBetween: canQuit });
    check(true, canQuit
      ? "Skydive restarts between tasks (fresh memory each task)"
      : "Skydive stays open between tasks (it could not be restarted automatically; that is fine)");
    // Leave Skydive closed (or dismissed) so your next typing goes to Terminal, not Skydive.
    if (canQuit) await sky("quit", ["--pid", String(reopened.app.pid)], { allowFail: true });
    else if (!quit.terminated) await sky("stop", ["--pid", String(opened.app.pid)], { allowFail: true });
  }
}
if (terminal?.app?.pid) await sky("front", ["--app-pid", String(terminal.app.pid)], { allowFail: true });

const ready = results.every((result) => result.ok);
console.log(ready
  ? "\nREADY. Next: npm run skydive:try"
  : "\nNOT READY. Fix the FIX lines above, then run: npm run skydive:doctor");
process.exitCode = ready ? 0 : 1;
