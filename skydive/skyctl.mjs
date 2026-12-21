// Node side of skyctl: builds the Swift helper once, runs its commands, streams
// `watch`, and holds the run settings (all overridable by environment variable).
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const DIR = import.meta.dirname;
export const SOURCE = path.join(DIR, "skyctl.swift");
export const BIN = path.join(DIR, ".bin", "skyctl");
const STATE = path.join(DIR, ".bin", "state.json");

// How `skyctl open` brings Skydive up: --manual, --shortcut X, or (no flag) open it like a Dock-icon click.
export const openMode = (config) => config.manualOpen ? ["--manual"] : config.shortcut ? ["--shortcut", config.shortcut] : [];

export function settings(env = process.env) {
  const state = readState();
  return {
    // Skydive's bundle id (also matches its helper, which skyctl skips in favour of the app).
    match: env.SKYDIVE_MATCH || "com.openai.sky.dive",
    // Skydive's hotkey, e.g. "ctrl+space". Empty (default): open the Skydive app like a Dock-icon click.
    shortcut: env.SKYDIVE_SHORTCUT || "",
    manualOpen: env.SKYDIVE_MANUAL_OPEN === "1",
    // Also read these apps' text (Skydive Helper draws Skydive's on-screen bubbles).
    also: env.SKYDIVE_ALSO ?? "com.openai.sky.dive",
    // Read "Final answer: ..." off the screen: "screen" = whole main display (Skydive's
    // bubble can appear outside the browser), or a region "x,y,w,h". Empty = off.
    ocrRegion: env.SKYDIVE_OCR_REGION ?? "screen",
    // Skydive ignored every automatic way of sending in testing; 1 = try them before asking you.
    autoSend: env.SKYDIVE_AUTO_SEND === "1",
    attemptMs: Number(env.WT_SKYDIVE_ATTEMPT_MS || 240_000),
    idleMs: Number(env.SKYDIVE_IDLE_MS || 30_000),
    // Quit Skydive after each attempt so the next one starts with no memory of it.
    // The doctor turns this off if Skydive cannot be reopened automatically.
    quitBetween: env.SKYDIVE_QUIT === "0" ? false : env.SKYDIVE_QUIT === "1" ? true : state.quitBetween !== false,
    usdPerCredit: Number(env.SKYDIVE_USD_PER_CREDIT || 0.04),
    headless: env.SKYDIVE_HEADLESS === "1",
    chrome: env.SKYDIVE_CHROME || env.WT_CHROME || undefined,
    bundlePath: env.SKYDIVE_BUNDLE_PATH || state.bundlePath || "",
  };
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; }
}

export function saveState(update) {
  try {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify({ ...readState(), ...update }, null, 2));
  } catch { /* best effort */ }
}

export const binary = () => process.env.SKYCTL || BIN;

// A test double (skydive/fake-skyctl.mjs) runs under node; the real helper runs directly.
const invocation = (args) => {
  const bin = binary();
  return bin.endsWith(".mjs") ? [process.execPath, [bin, ...args]] : [bin, args];
};

export function ensureBuilt({ log = () => {} } = {}) {
  if (process.env.SKYCTL) return binary();
  const fresh = fs.existsSync(BIN) && fs.statSync(BIN).mtimeMs >= fs.statSync(SOURCE).mtimeMs;
  if (fresh) return BIN;
  if (process.platform !== "darwin") throw new Error("skydive-infra: the Skydive helper only builds on macOS");
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  log("Building the Skydive helper (one time, about 30 seconds)...");
  try {
    execFileSync("xcrun", ["swiftc", "-O", SOURCE, "-o", BIN], { stdio: ["ignore", "inherit", "inherit"] });
  } catch (error) {
    throw new Error(`skydive-infra: could not build the Skydive helper. Run: xcode-select --install (${error.message})`);
  }
  return BIN;
}

// Run one skyctl command and return its JSON. {ok:false} rejects unless allowFail.
export function sky(command, args = [], { timeoutMs = 30_000, allowFail = false } = {}) {
  const [bin, argv] = invocation([command, ...args]);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(new Error(`skydive-infra: ${command}: ${error.message}`)); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
      let result;
      try { result = JSON.parse(line); }
      catch { result = { ok: false, error: (signal ? `killed by ${signal} after ${timeoutMs} ms` : (stderr || stdout || `exit ${code}`)).trim().slice(0, 400) }; }
      if (result.ok === false && !allowFail) {
        const error = new Error(`skydive-infra: ${command}: ${result.error}`);
        error.result = result;
        return reject(error);
      }
      resolve(result);
    });
  });
}

// Stream `skyctl watch`: onSnapshot gets one parsed snapshot per poll.
export function watch(args, onSnapshot, onError) {
  const [bin, argv] = invocation(["watch", ...args]);
  const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "", stopped = false;
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let snapshot;
    try { snapshot = JSON.parse(line); } catch { return; }
    if (!stopped) onSnapshot(snapshot);
  });
  child.on("error", (error) => { if (!stopped) onError?.(error); });
  child.on("close", (code) => {
    if (!stopped && code !== 0) onError?.(new Error(`watch exited ${code}: ${stderr.trim().slice(0, 300)}`));
  });
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
    },
  };
}
