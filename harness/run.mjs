import { bootCapsule } from "./capsule.mjs";
import { classifyFailure, newRunId, verdictFor } from "./lib.mjs";
import { attachInteractionTimingObserver, collectInteractionTiming, isExternalBrowserArm } from "./interaction_timing.mjs";
import { score } from "../scoring/predicates.mjs";
import { routerAccounting, routerUsage } from "./openrouter.mjs";
import { costFor } from "./lib.mjs";

export const majority = (passes) => passes.filter(Boolean).length > passes.length / 2;

export async function runBatch({
  siteId,
  method,
  tasks,
  n = 3,
  seed = 1,
  port,
  model = method.model ?? "none",
  perturbed = false,
  boot = bootCapsule,
  bootOptions = {},
  page,
  browser,
  onResult,
  onStart,
  resumeRows = [],
  shouldStop = () => false,
  captureInteractionTiming = false,
}) {
  const capsule = await boot(siteId, { seed, port, ...bootOptions });
  const rows = [];
  try {
    runs: for (const task of tasks) {
      for (let repeat = 0; repeat < n; repeat++) {
        const prior = resumeRows.find(row => row.site === siteId && row.arm === method.id && row.model === model && row.task_id === task.id && row.attempt_index === repeat);
        if (prior) { rows.push(prior); continue; }
        if (shouldStop()) break runs;
        let resetMs = 0;
        // An arm blowing up (API overload, browser crash, missing tools) is a
        // failed attempt, not a failed run — record it and keep going, so paid
        // rows already collected still make it into the report.
        let result = {}, verdict, context;
        const receipts = [], progress = {};
        let started;
        try {
          const resetStarted = performance.now();
          await capsule.reset();
          resetMs = performance.now() - resetStarted;
          if (shouldStop()) break runs;
          if (browser) {
            context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            page = await context.newPage();
          }
          if (captureInteractionTiming && page && !isExternalBrowserArm(method.id)) {
            await attachInteractionTimingObserver(page);
          }
          started = performance.now();
          await onStart?.({ site: siteId, arm: method.id, model, task_id: task.id, attempt_index: repeat });
          result = await method.run({ task, capsule, page, model, transport: method.transport ?? "direct", toolVersion: method.version, receipts, progress });
          result.attemptMs = performance.now() - started;
          if (captureInteractionTiming && (page || isExternalBrowserArm(method.id))) {
            result.interaction_timing = await collectInteractionTiming(page, { actor: "unknown", armId: method.id });
          }
          verdict = result.failure
            ? { pass: false, detail: `harness-${classifyFailure(result.failure)}: ${result.failure}` }
            : await score(task.predicate, capsule, result.finalText);
        } catch (error) {
          result = { ...progress, ...result, attemptMs: started ? performance.now() - started : 0 };
          if (receipts.length) {
            const usage = routerUsage(receipts);
            result = { ...result, usage, model_snapshot: receipts.at(-1).model, ...routerAccounting(receipts, costFor(model, usage)) };
          }
          const msg = result.failure?.startsWith("provider-accounting:") ? result.failure : error.message;
          verdict = { pass: false, detail: `harness-${classifyFailure(msg)}: ${msg}` };
        } finally {
          try { await context?.close(); }
          catch (error) { verdict = { pass: false, detail: `harness-infra: browser context close: ${error.message}` }; }
        }
        const attemptMs = result.attemptMs ?? 0;
        const setupMs = result.setupMs ?? 0;
        const agentMs = Math.max(0, attemptMs - setupMs);
        const ms = Math.round(resetMs + attemptMs);
        const usage = result.usage ?? {};
        const row = {
          run_id: newRunId(task.id, method.id),
          task_id: task.id,
          attempt_index: repeat,
          arm: method.id,
          method: method.id,
          model,
          model_snapshot: result.model_snapshot ?? "",
          tool_version: result.tool_version ?? method.version ?? "local",
          transport: result.transport ?? method.transport ?? "direct",
          provider: result.provider ?? "", provider_pin: result.provider_pin ?? "",
          billed_cost_usd: result.billed_cost_usd ?? "",
          generation_ids: JSON.stringify(result.generation_ids ?? []),
          site: siteId,
          start_url: capsule.baseUrl,
          success: verdict.pass,
          pass: verdict.pass,
          failure_category: verdict.pass ? "" : verdict.detail.startsWith("probe-error:") ? `harness-${classifyFailure(verdict.detail)}: ${verdict.detail}` : verdict.detail,
          wall_clock_s: (ms / 1000).toFixed(3),
          reset_s: (resetMs / 1000).toFixed(3),
          setup_s: (setupMs / 1000).toFixed(3),
          agent_s: (agentMs / 1000).toFixed(3),
          ms,
          model_turns: result.turns ?? 0,
          actions_or_tool_calls: result.transcript?.length ?? 0,
          input_tokens: usage.input_tokens ?? 0,
          output_tokens: usage.output_tokens ?? 0,
          cached_tokens: usage.cached_input_tokens ?? 0,
          cache_write_tokens: usage.cache_creation_tokens ?? 0,
          // Compatibility signals the pre-flight smoke gate checks: a run that
          // truncates or is refused is not a measurement of task ability.
          snapshot_source: result.snapshot_source ?? (result.model_snapshot ? "provider-response" : ""),
          stop_reason: result.stop_reason ?? "",
          refusal: result.refusal ?? false,
          truncated: result.truncated ?? false,
          effort: result.effort ?? "",
          caching: result.caching ?? "unsupported",
          tokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
          est_cost_usd: result.cost ?? 0,
          cost_estimated: result.cost_estimated ?? (method.paid ? true : ""),
          retries: result.retries ?? 0,
          retry_wait_ms: result.retry_wait_ms ?? 0,
          budget_exhausted: result.budget_exhausted ?? false,
          temperature: result.temperature ?? "default",
          perturbation_id: perturbed ? "enabled" : "none",
          spec_shape: "none",
          timestamp: new Date().toISOString(),
          transcript: result.transcript ?? [],
          final_text: String(result.finalText ?? "").slice(0, 4000),
          ...(result.interaction_timing ? { interaction_timing: result.interaction_timing } : {}),
        };
        rows.push(row);
        if (await onResult?.(row) === false) break runs;
      }
    }
  } finally {
    // A failed teardown is recorded, not thrown: throwing here made cli.mjs
    // drop every finished row of the batch (hi-events, 2026-09-05).
    var teardown_error = await capsule.down().then(() => "", (error) => { console.warn(`teardown failed for ${siteId}: ${error.message}`); return error.message; });
  }
  const verdicts = tasks.map((task) => {
    const attempts = rows.filter((row) => row.task_id === task.id);
    return { site: siteId, taskId: task.id, tier: task.tier, method: method.id, ...verdictFor(attempts) };
  });
  return { rows, verdicts, teardown_error, capsule: capsule.meta };
}
