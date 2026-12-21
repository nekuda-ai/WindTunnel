// cu-skydive — runs a WindTunnel task through OpenAI's Skydive desktop agent.
//
// Skydive has no API, so this arm drives the real app on a Mac: it opens the
// task's start page in a visible browser, pastes the task into Skydive, watches
// Skydive's panel until it gives a final answer, then stops it. Grading, resets
// and the results files are the harness's, exactly as for every other arm.
//
// Time: agent time runs from pressing Return in Skydive to Skydive's last reply.
// Cost: Skydive bills by the second, so cost = billed seconds x credits/minute
// x $/credit (Default 50, Fastest 500 credits a minute). Billed seconds run from
// the paste until Skydive is stopped. Tokens are not available.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startUrl } from "../harness/tasks.mjs";
import { buildPrompt, costUsd, createDetector, FINAL_ANSWER, speedFor, summarizeActions } from "../skydive/detect.mjs";
import { ensureBuilt, openMode, saveState, settings, sky, watch } from "../skydive/skyctl.mjs";

export const TOOL_VERSION = "skydive-app";
export const MODEL = "skydive-default";

// Extra per-attempt measurements the harness row has no column for; the
// Skydive runner (skydive/run.mjs) picks them up after each attempt.
let lastAttempt = null;
export const takeLastAttempt = () => {
  const value = lastAttempt;
  lastAttempt = null;
  return value;
};

const say = (message) => console.log(`  [skydive] ${message}`);
const AX_DIR = path.resolve(import.meta.dirname, "..", "results", "skydive", "ax");

// Skydive's own text plus any "Final answer: ..." read off the screen.
const withScreenAnswer = (snapshot) => ({
  ...snapshot,
  texts: [...(snapshot.texts ?? []), ...(snapshot.ocr ?? []).filter((line) => FINAL_ANSWER.test(line)).map((line) => `[screen] ${line}`)],
});

export async function run({ task, capsule, model = MODEL }) {
  const config = settings();
  const started = performance.now();
  const epochToPerf = (epoch) => performance.now() - (Date.now() - epoch);
  const metrics = {
    task_id: task.id, model, speed: speedFor(model), reason: "", answer: "", reply: "",
    agent_s: null, billed_s: null, until_stop_s: null, cost_upper_usd: null, session_s: null, first_action_s: null, last_action_s: null, actions: 0,
    stop_method: "", quit: false, viewport: "", paste_verified: "", sent_by: "", operator_wait_s: null, skydive_app: "",
    answer_source: "",
  };
  const events = [];
  let server, browser, watcher;
  let failure = "", finalText = "", transcript = [], cost = 0;
  let submitPerf = null, donePerf = null, pidArgs = null, pasteAt = null, sendAt = null, stoppedAt = null, started_task = false;

  const stopSkydive = async () => {
    if (!pidArgs || stoppedAt) return;
    const stopped = await sky("stop", pidArgs, { allowFail: true, timeoutMs: 10_000 });
    stoppedAt = Date.now();
    metrics.stop_method = stopped.method ?? stopped.error ?? "";
    if (config.quitBetween) {
      const quit = await sky("quit", pidArgs, { allowFail: true, timeoutMs: 12_000 });
      metrics.quit = quit.terminated === true;
    }
  };

  try {
    ensureBuilt({ log: say });

    // 1. The task's start page, in a visible browser window at the top-left of the screen.
    server = await chromium.launchServer({
      headless: config.headless,
      ...(config.chrome ? { executablePath: config.chrome } : {}),
      args: ["--window-position=0,0", "--window-size=1280,900", "--no-first-run", "--no-default-browser-check"],
    });
    browser = await chromium.connect(server.wsEndpoint());
    const context = await browser.newContext({ viewport: null });
    // Count Skydive's real clicks, keys and scrolls on the page (trusted events only).
    await context.exposeBinding("__wtSkydiveEvent", (_source, event) => { events.push({ ...event, t: Date.now() }); });
    await context.addInitScript(() => {
      const report = (event) => {
        if (!event.isTrusted) return;
        try { window.__wtSkydiveEvent({ type: event.type }); } catch { /* page unloading */ }
      };
      for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, report, { capture: true, passive: true });
    });
    const page = await context.newPage();
    await page.goto(startUrl(task, capsule), { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(1_500);
    metrics.viewport = await page.evaluate(() => `${innerWidth}x${innerHeight}`);
    await sky("front", ["--app-pid", String(server.process().pid)]);

    // 2. Skydive's text box, focused. Falls back to asking the operator once.
    const openArgs = ["--match", config.match, "--timeout", "12", ...(config.bundlePath ? ["--bundle-path", config.bundlePath] : [])];
    let opened;
    try {
      opened = await sky("open", [...openArgs, ...openMode(config)], { timeoutMs: 25_000 });
    } catch {
      process.stdout.write("\x07");
      say("Skydive did not open by itself. Open Skydive now and click into its text box. Waiting 45 seconds...");
      opened = await sky("open", ["--match", config.match, "--manual", "--timeout", "45"], { timeoutMs: 55_000 });
    }
    metrics.skydive_app = `${opened.app?.name ?? ""} ${opened.app?.bundleId ?? ""}`.trim();
    if (opened.app?.path) saveState({ bundlePath: opened.app.path });
    pidArgs = ["--pid", String(opened.app.pid)];

    // 3. Paste the task and press Return. The clock starts at Return.
    const seeArgs = [...(config.also ? ["--also", config.also] : []), ...(config.ocrRegion ? ["--ocr-region", config.ocrRegion] : [])];
    const baseline = withScreenAnswer(await sky("snapshot", [...pidArgs, ...seeArgs], { allowFail: true }));
    const prompt = buildPrompt(task);
    const promptFile = path.join(os.tmpdir(), `wt-skydive-${process.pid}.txt`);
    fs.writeFileSync(promptFile, prompt);
    say(`${task.id}: task pasted into Skydive. When you hear the beep, click at the end of its text and press Return.`);
    const submitted = await sky("submit", [...pidArgs, "--text-file", promptFile,
      ...(config.autoSend ? ["--auto-send"] : []),
      ...(process.env.SKYDIVE_NO_OPERATOR === "1" ? [] : ["--ask-operator"])], { timeoutMs: 120_000 });
    pasteAt = submitted.t_paste;
    const submitAt = submitted.t_return;
    sendAt = submitAt;
    started_task = true;
    submitPerf = epochToPerf(submitAt);
    metrics.paste_verified = submitted.verified;
    metrics.sent_by = submitted.sent_by ?? "";
    metrics.operator_wait_s = Number(((submitAt - pasteAt) / 1000).toFixed(2));
    const detector = createDetector({ prompt, baselineTexts: baseline.texts ?? [], since: submitAt, idleMs: config.idleMs });
    say(`${task.id}: sent. Hands off the mouse and keyboard...`);

    // 4. Watch Skydive's panel until it is done (or the attempt runs out of time).
    const verdict = await new Promise((resolve) => {
      let timer;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolve(value);
      };
      watcher = watch([...pidArgs, "--interval", "0.2", ...seeArgs], (raw) => {
        const snapshot = withScreenAnswer(raw);
        const lastEvent = events.at(-1)?.t ?? 0;
        const result = detector.push(snapshot, { lastActivityAt: Math.max(lastEvent, submitAt) });
        if (result.done) finish(result);
      }, (error) => finish({ done: true, reason: "watch-error", error: error.message, t: Date.now(), ...detector.current() }));
      timer = setInterval(() => {
        if (Date.now() - submitAt > config.attemptMs) finish({ done: true, reason: "timeout", t: Date.now(), ...detector.current() });
      }, 500);
    });
    watcher.stop();
    donePerf = epochToPerf(verdict.t ?? Date.now());

    // Save what Skydive exposed at the end (its app and helper), to see where replies live.
    if (!process.env.SKYCTL) try {
      fs.mkdirSync(AX_DIR, { recursive: true });
      const dumps = {};
      for (const match of ["com.openai.sky.dive", "com.openai.sky.dive.agent"]) {
        dumps[match] = await sky("dump", ["--match", match], { allowFail: true, timeoutMs: 20_000 });
      }
      const stamp = `${task.id}-${Date.now()}`;
      const screen = config.ocrRegion
        ? await sky("snapshot", [...pidArgs, "--ocr-region", config.ocrRegion, "--ocr-save", path.join(AX_DIR, `${stamp}.png`)], { allowFail: true, timeoutMs: 20_000 })
        : null;
      fs.writeFileSync(path.join(AX_DIR, `${stamp}.json`), JSON.stringify({ verdict, screen: screen && { ocr: screen.ocr, screenCapture: screen.screenCapture }, dumps }, null, 2));
    } catch { /* diagnostics only */ }

    // 5. Stop Skydive (and quit it, so the next attempt starts with no memory of this one).
    await stopSkydive();

    metrics.reason = verdict.reason;
    metrics.answer = verdict.answer ?? "";
    metrics.answer_source = !verdict.answer ? "" : String(verdict.finalText ?? "").startsWith("[screen]") ? "screen" : "skydive-text";
    metrics.reply = String(verdict.reply ?? "").slice(0, 4000);
    metrics.agent_s = Number(((verdict.t - submitAt) / 1000).toFixed(2));
    finalText = verdict.finalText ?? "";
    transcript = summarizeActions(events, submitAt);
    if (verdict.reason === "timeout") failure = `attempt timeout: ${config.attemptMs / 1000}s agent budget`;
    else if (verdict.reason === "usage-pause") failure = "skydive-infra: Skydive paused for a usage check. Accept it in Skydive, then run again.";
    else if (verdict.reason === "did-not-start") failure = "skydive-infra: Skydive did not start the task within 20 seconds of sending it";
    else if (verdict.reason === "watch-error") failure = `skydive-infra: watching Skydive failed: ${verdict.error}`;
    else if (verdict.reason === "skydive-closed" && !finalText) failure = "skydive-infra: Skydive closed during the attempt";
  } catch (error) {
    failure = error.message.startsWith("skydive-infra:") ? error.message : `skydive-infra: ${error.message}`;
    if (error.result) metrics.diagnostics = error.result;
  } finally {
    watcher?.stop();
    await stopSkydive().catch(() => {});
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
  }

  // Cost = the time Skydive worked (it took the task -> it answered), at its per-second
  // rate. The time until this script stopped it adds our own checking and is kept as
  // an upper bound. An attempt that was never sent did not run and costs nothing.
  if (started_task && sendAt && stoppedAt) {
    const workedMs = donePerf !== null && submitPerf !== null ? Math.max(0, donePerf - submitPerf) : stoppedAt - sendAt;
    metrics.billed_s = Number((workedMs / 1000).toFixed(2));
    metrics.until_stop_s = Number(((stoppedAt - sendAt) / 1000).toFixed(2));
    metrics.session_s = Number(((Date.now() - pasteAt) / 1000).toFixed(2));
    cost = costUsd(workedMs, { model, usdPerCredit: config.usdPerCredit });
    metrics.cost_upper_usd = Number(costUsd(stoppedAt - sendAt, { model, usdPerCredit: config.usdPerCredit }).toFixed(4));
  }
  metrics.actions = transcript.length;
  metrics.first_action_s = transcript[0]?.t_s ?? null;
  metrics.last_action_s = transcript.at(-1)?.t_s ?? null;
  lastAttempt = { ...metrics, failure, cost_usd: cost };

  // The harness computes agent time as (attempt time - setupMs); everything that
  // is not Return -> last reply (page load, opening Skydive, stopping it) goes here.
  const totalMs = performance.now() - started;
  const agentMs = submitPerf !== null && donePerf !== null ? Math.max(0, donePerf - submitPerf) : 0;
  return {
    finalText, transcript, turns: 0, cost, cost_estimated: true,
    setupMs: Math.max(0, totalMs - agentMs),
    model_snapshot: `skydive-${metrics.speed}`, failure, caching: "unsupported",
  };
}
