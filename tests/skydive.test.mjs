import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildPrompt, costUsd, createDetector, FINAL_ANSWER, summarizeActions } from "../skydive/detect.mjs";

const PROMPT = buildPrompt({ prompt: "Search the directory for a design tool and report its name." });
const at = (t, texts, extra = {}) => ({ t, running: true, texts, buttons: [], stop: false, ...extra });

test("the pasted prompt never contains the final-answer marker itself", () => {
  assert.ok(PROMPT.startsWith("Search the directory for a design tool"));
  assert.match(PROMPT, /Today's date is \d{4}-\d{2}-\d{2}\./);
  assert.doesNotMatch(PROMPT, FINAL_ANSWER);
});

test("cost is billed seconds at 50 credits/min (Default) or 500 (Fastest), $0.04 a credit", () => {
  assert.equal(costUsd(60_000, { model: "skydive-default" }).toFixed(2), "2.00");
  assert.equal(costUsd(60_000, { model: "skydive-fastest" }).toFixed(2), "20.00");
  assert.equal(costUsd(30_000).toFixed(2), "1.00");
  assert.equal(costUsd(-5), 0);
});

test("done when a Final answer line stays unchanged; time is when it appeared", () => {
  const detector = createDetector({ prompt: PROMPT, baselineTexts: ["Ask Skydive"] });
  assert.equal(detector.push(at(0, ["Ask Skydive", PROMPT], { stop: true })).done, false);
  assert.equal(detector.push(at(1_000, ["Ask Skydive", "Looking at the page"], { stop: true })).done, false);
  assert.equal(detector.push(at(2_000, ["Ask Skydive", "Found it. Final answer: Figma"])).done, false);
  const verdict = detector.push(at(3_600, ["Ask Skydive", "Found it. Final answer: Figma"]));
  assert.equal(verdict.done, true);
  assert.equal(verdict.reason, "final-answer");
  assert.equal(verdict.t, 2_000);
  assert.equal(verdict.answer, "Figma");
  assert.equal(verdict.finalText, "Found it. Final answer: Figma");
});

test("the end is when the answer first appeared, even if other text changes later", () => {
  const detector = createDetector({ prompt: PROMPT });
  detector.push(at(0, ["Working"]));
  detector.push(at(2_000, ["Working", "Final answer: Figma"]));
  detector.push(at(3_000, ["Done", "Final answer: Figma"]));
  assert.equal(detector.push(at(4_600, ["Done", "Final answer: Figma"])).t, 2_000);
});

test("an answer read off the screen is timed from when that screenshot was taken", () => {
  const detector = createDetector({ prompt: PROMPT });
  detector.push(at(0, []));
  detector.push({ t: 2_700, ocrAt: 2_350, running: true, texts: ["[screen] Final answer: Figma"], buttons: [] });
  assert.equal(detector.push({ t: 4_300, ocrAt: 4_000, running: true, texts: ["[screen] Final answer: Figma"], buttons: [] }).t, 2_350);
});

test("an answer that flickers out of some screen frames still counts", () => {
  const detector = createDetector({ prompt: PROMPT, since: 0 });
  const screen = (t, ocrAt, seen) => ({ t, ocrAt, running: true, texts: seen ? ["[screen] Final answer: Figma"] : [], buttons: [] });
  detector.push(screen(500, 400, false), { lastActivityAt: 3_000 });
  detector.push(screen(5_000, 4_800, true), { lastActivityAt: 3_000 });
  detector.push(screen(5_600, 5_400, false), { lastActivityAt: 3_000 });
  detector.push(screen(6_200, 6_000, true), { lastActivityAt: 3_000 });
  const verdict = detector.push(screen(6_900, 6_700, false), { lastActivityAt: 3_000 });
  assert.equal(verdict.reason, "final-answer");
  assert.equal(verdict.t, 4_800);
  assert.equal(verdict.answer, "Figma");
});

test("text already on screen before the task (e.g. an old bubble) is ignored despite reading noise", () => {
  const detector = createDetector({ prompt: PROMPT, baselineTexts: ["[screen] Final answer: Figma"], since: 0 });
  assert.equal(detector.push(at(1_000, ["[screen] Final answer; Figma."]), { lastActivityAt: 500 }).done, false);
  assert.equal(detector.push(at(3_000, ["[screen] Final answer; Figma."]), { lastActivityAt: 500 }).done, false);
});

test("our own prompt echoed in the panel and older text are ignored", () => {
  const detector = createDetector({ prompt: PROMPT, baselineTexts: ["Final answer: Dribbble"] });
  assert.equal(detector.push(at(0, ["Final answer: Dribbble", PROMPT])).done, false);
  assert.equal(detector.push(at(5_000, ["Final answer: Dribbble", PROMPT])).done, false);
});

test("waits while Stop is visible, but not forever", () => {
  const detector = createDetector({ prompt: PROMPT });
  assert.equal(detector.push(at(0, ["Final answer: Figma"], { stop: true })).done, false);
  assert.equal(detector.push(at(2_000, ["Final answer: Figma"], { stop: true })).done, false);
  assert.equal(detector.push(at(6_100, ["Final answer: Figma"], { stop: true })).done, true);
});

test("without the marker: done once Stop is gone and nothing moves", () => {
  const detector = createDetector({ prompt: PROMPT });
  detector.push(at(0, ["Working"], { stop: true }));
  detector.push(at(1_000, ["The tool is Figma."]));
  assert.equal(detector.push(at(4_000, ["The tool is Figma."]), { lastActivityAt: 900 }).done, false);
  const verdict = detector.push(at(6_100, ["The tool is Figma."]), { lastActivityAt: 900 });
  assert.equal(verdict.reason, "finished-without-marker");
  assert.equal(verdict.finalText, "The tool is Figma.");
});

test("Skydive's always-on Stop Skydive / Stop and hide composer buttons don't count as working", () => {
  const detector = createDetector({ prompt: PROMPT });
  const buttons = ["Stop and hide composer | Stop and hide composer", "Stop Skydive"];
  detector.push({ t: 0, running: true, texts: ["Final answer: Figma"], buttons });
  assert.equal(detector.push({ t: 1_600, running: true, texts: ["Final answer: Figma"], buttons }).reason, "final-answer");
});

test("gives up fast when Skydive never starts the task", () => {
  const detector = createDetector({ prompt: PROMPT, baselineTexts: ["Ask Skydive"], since: 0 });
  assert.equal(detector.push(at(10_000, ["Ask Skydive"])).done, false);
  assert.equal(detector.push(at(20_100, ["Ask Skydive"])).reason, "did-not-start");
  const working = createDetector({ prompt: PROMPT, since: 0 });
  working.push(at(1_000, ["Looking at the page"]));
  assert.notEqual(working.push(at(20_100, ["Looking at the page"]), { lastActivityAt: 19_000 }).reason, "did-not-start");
});

test("ends when Skydive stopped acting on the page and no answer appeared", () => {
  const detector = createDetector({ prompt: PROMPT, since: 0 });
  detector.push(at(1_000, []));
  assert.equal(detector.push(at(30_000, []), { lastActivityAt: 5_000 }).done, false);
  const verdict = detector.push(at(50_100, []), { lastActivityAt: 5_000 });
  assert.equal(verdict.reason, "page-idle");
  assert.equal(verdict.t, 5_000);
});

test("a question back to the user ends the attempt early", () => {
  const detector = createDetector({ prompt: PROMPT });
  detector.push(at(0, ["Which listing do you mean?"]));
  assert.equal(detector.push(at(9_000, ["Which listing do you mean?"])).reason, "asked-a-question");
});

test("a usage notice alone does not stop the attempt; a Continue prompt does", () => {
  const detector = createDetector({ prompt: PROMPT });
  assert.equal(detector.push(at(0, ["You've used 20% of your weekly allowance"])).done, false);
  const paused = detector.push(at(500, ["You've used 50% of your weekly usage"], { buttons: ["Continue"] }));
  assert.equal(paused.reason, "usage-pause");
});

test("page events become click/type/scroll actions", () => {
  const events = [
    { type: "pointerdown", t: 1_000 }, { type: "keydown", t: 1_200 }, { type: "keydown", t: 1_300 },
    { type: "keydown", t: 1_400 }, { type: "wheel", t: 4_000 }, { type: "wheel", t: 4_100 }, { type: "pointerdown", t: 5_000 },
  ];
  assert.deepEqual(summarizeActions(events, 500).map(({ action, count }) => [action, count]),
    [["click", 1], ["type", 3], ["scroll", 2], ["click", 1]]);
  assert.equal(summarizeActions(events, 500)[0].t_s, 0.5);
});

// End to end through the real harness with a fake Skydive and a local page.
const chrome = ["/usr/bin/google-chrome", process.env.WT_CHROME].find((file) => file && fs.existsSync(file));

test("harness runs a task through the Skydive arm and scores Skydive's answer", { skip: !chrome && "no Chrome on this machine" }, async () => {
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end("<h1>Directory</h1><input type=search>"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wt-skydive-"));
  Object.assign(process.env, {
    SKYCTL: path.resolve(import.meta.dirname, "../skydive/fake-skyctl.mjs"),
    SKYDIVE_HEADLESS: "1", SKYDIVE_CHROME: chrome, FAKE_SKYDIVE_SESSION: String(process.pid),
  });
  const { runBenchmark } = await import("../harness/cli.mjs");
  const { takeLastAttempt } = await import("../arms/cu-skydive.mjs");
  const env = { ...process.env, WT_MANUAL_BASEURL: baseUrl, WT_CHROME: chrome };
  const argv = ["--arms", "cu-skydive", "--sites", "directory-9d8", "--task-ids", "directory-search", "--n", "1"];
  try {
    const extras = [];
    const passed = await runBenchmark(argv, { env, outputRoot, log: () => {}, onAttempt: () => extras.push(takeLastAttempt()) });
    const [row] = passed.rows;
    assert.equal(row.pass, true, row.failure_category);
    assert.equal(row.arm, "cu-skydive");
    assert.ok(Number(row.agent_s) > 1 && Number(row.agent_s) < 15, `agent_s ${row.agent_s}`);
    assert.ok(Number(row.est_cost_usd) > 0, "cost is recorded");
    assert.equal(extras[0].answer, "Figma");
    assert.equal(extras[0].reason, "final-answer");
    assert.equal(extras[0].sent_by, "return");
    assert.ok(Math.abs(extras[0].billed_s - Number(row.agent_s)) < 0.5, "cost is based on Skydive's working time");
    assert.ok(extras[0].until_stop_s >= extras[0].billed_s, "time until stopped is the upper bound");

    process.env.FAKE_SKYDIVE_MODE = "usage-pause";
    const paused = await runBenchmark(argv, { env: { ...env, FAKE_SKYDIVE_MODE: "usage-pause" }, outputRoot, log: () => {} });
    assert.match(paused.rows[0].failure_category, /^harness-infra: skydive-infra:/);
  } finally {
    delete process.env.FAKE_SKYDIVE_MODE;
    server.close();
  }
});
