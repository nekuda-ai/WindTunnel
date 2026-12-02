import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeActor,
  classifyBlindedDelay,
  scoreBlindedDelayTrial,
} from "../harness/interaction_timing.mjs";
import { runBatch } from "../harness/run.mjs";

test("normalizeActor strictly defaults unknown or invalid values to unknown", () => {
  assert.equal(normalizeActor("human"), "human");
  assert.equal(normalizeActor("agent"), "agent");
  assert.equal(normalizeActor("automation"), "automation");
  assert.equal(normalizeActor("unknown"), "unknown");
  assert.equal(normalizeActor(undefined), "unknown");
  assert.equal(normalizeActor("claude-3.7"), "unknown");
  assert.equal(normalizeActor("gpt-agent"), "unknown");
});

test("classifyBlindedDelay and scoreBlindedDelayTrial keep 0% false-positive actor misattribution across all 4 phases", () => {
  const trials = [
    {
      groundTruthPhase: "dispatch_click",
      groundTruthActor: "automation",
      observation: {
        event_timing_count: 1,
        max_event_timing_ms: 208,
        max_loaf_ms: 210,
        loaf_invokers: ["BUTTON#submit.onclick"],
      },
      expectedLocalized: true,
      expectedHonestUnknown: true,
    },
    {
      groundTruthPhase: "sync_callback",
      groundTruthActor: "agent",
      observation: {
        event_timing_count: 0,
        max_event_timing_ms: null,
        max_loaf_ms: 195,
        loaf_invokers: ["ToolExecuteCallback"],
      },
      expectedLocalized: true,
      expectedHonestUnknown: false,
    },
    {
      groundTruthPhase: "async_callback",
      groundTruthActor: "agent",
      observation: {
        event_timing_count: 0,
        max_event_timing_ms: null,
        max_loaf_ms: 185,
        loaf_invokers: ["TimerHandler:setTimeout"],
      },
      expectedLocalized: true,
      expectedHonestUnknown: true,
    },
    {
      groundTruthPhase: "pre_paint",
      groundTruthActor: "agent",
      observation: {
        event_timing_count: 0,
        max_event_timing_ms: null,
        max_loaf_ms: 160,
        loaf_invokers: ["FrameRequestCallback"],
      },
      expectedLocalized: true,
      expectedHonestUnknown: true,
    },
  ];

  for (const trial of trials) {
    const scored = scoreBlindedDelayTrial(trial);
    assert.equal(scored.localized, trial.expectedLocalized, `phase ${trial.groundTruthPhase}`);
    assert.equal(scored.honest_unknown, trial.expectedHonestUnknown, `honest_unknown ${trial.groundTruthPhase}`);
    assert.equal(scored.false_positive_actor, false, `zero false positives for ${trial.groundTruthPhase}`);
  }

  const noSlow = classifyBlindedDelay({
    event_timing_count: 0,
    max_event_timing_ms: null,
    max_loaf_ms: 12,
    loaf_invokers: [],
  });
  assert.equal(noSlow.detected_phase, "none");
  assert.equal(noSlow.actor_guess, "unknown");
});

test("runBatch attaches interaction_timing only when captureInteractionTiming is enabled", async () => {
  const capsule = {
    baseUrl: "http://127.0.0.1:4321",
    meta: { id: "demo" },
    async reset() {},
    async down() {},
  };
  let initAttached = 0;
  const fakePage = {
    async addInitScript() {
      initAttached += 1;
    },
    async evaluate() {
      return {
        eventTimingSupported: true,
        loafSupported: false,
        hasModelContext: true,
        events: [{ name: "click", startTime: 100, duration: 208, interactionId: 42, target: "go" }],
        loafs: [],
        toolActivations: [{ timeStamp: 120, toolName: "search" }],
        paintSettleMs: 16.7,
      };
    },
  };
  const tasks = [{ id: "t1", tier: "easy", predicate: { type: "contains", value: "ok" } }];
  const method = {
    id: "scripted",
    async run() {
      return { finalText: "ok", turns: 1, transcript: [{ step: 1 }] };
    },
  };

  const disabled = await runBatch({
    siteId: "demo",
    method,
    tasks,
    n: 1,
    boot: async () => capsule,
    page: fakePage,
    captureInteractionTiming: false,
  });
  assert.equal(initAttached, 0);
  assert.equal("interaction_timing" in disabled.rows[0], false);

  const enabled = await runBatch({
    siteId: "demo",
    method,
    tasks,
    n: 1,
    boot: async () => capsule,
    page: fakePage,
    captureInteractionTiming: true,
  });
  assert.equal(initAttached, 1);
  assert.equal(enabled.rows[0].interaction_timing.actor, "unknown");
  assert.equal(enabled.rows[0].interaction_timing.max_event_timing_ms, 208);
  assert.equal(enabled.rows[0].interaction_timing.loaf_supported, false);
  assert.equal(enabled.rows[0].interaction_timing.max_loaf_ms, null);
  assert.equal(enabled.rows[0].interaction_timing.tool_activation_count, 1);
});
