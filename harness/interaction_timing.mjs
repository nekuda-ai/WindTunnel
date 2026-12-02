/**
 * Page-side interaction timing observer and blinded planted-delay attribution probe
 * for WindTunnel Playwright runs.
 *
 * Defaults actor attribution strictly to "unknown" with zero agent brand or model
 * fingerprinting. Missing browser APIs (for example LoAF on Firefox/WebKit) stay
 * null rather than being coerced to zero.
 */

export const VALID_ACTORS = new Set(["human", "agent", "automation", "unknown"]);

export function normalizeActor(actor) {
  return VALID_ACTORS.has(actor) ? actor : "unknown";
}

/**
 * Browser init script injected via `page.addInitScript` before navigation.
 * Captures Event Timing (`interactionId > 0`), Long Animation Frames (LoAF),
 * `document.modelContext.ontoolactivated`, and optional blinded delay markers.
 */
export function interactionTimingInitScript() {
  const g = globalThis;
  if (g.__wtInteractionTiming) return;
  const supported =
    typeof PerformanceObserver !== "undefined" &&
    Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
  const state = {
    eventTimingSupported: supported.includes("event"),
    loafSupported: supported.includes("long-animation-frame"),
    hasModelContext: typeof document !== "undefined" && "modelContext" in document,
    events: [],
    loafs: [],
    toolActivations: [],
    marks: [],
  };

  if (state.eventTimingSupported) {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.interactionId && entry.interactionId > 0) {
            state.events.push({
              name: entry.name,
              startTime: Math.round(entry.startTime * 10) / 10,
              duration: Math.round(entry.duration * 10) / 10,
              interactionId: entry.interactionId,
              target: entry.target?.id || entry.target?.tagName || null,
            });
          }
        }
      });
      obs.observe({ type: "event", durationThreshold: 16, buffered: true });
    } catch {
      state.eventTimingSupported = false;
    }
  }

  if (state.loafSupported) {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const invokers = Array.isArray(entry.scripts)
            ? entry.scripts
                .map((script) => script.invoker)
                .filter((v) => typeof v === "string" && v.length > 0)
            : [];
          state.loafs.push({
            startTime: Math.round(entry.startTime * 10) / 10,
            duration: Math.round(entry.duration * 10) / 10,
            blockingDuration:
              typeof entry.blockingDuration === "number"
                ? Math.round(entry.blockingDuration * 10) / 10
                : 0,
            invokers,
          });
        }
      });
      obs.observe({ type: "long-animation-frame", buffered: true });
    } catch {
      state.loafSupported = false;
    }
  }

  const hookModelContext = () => {
    const mc = typeof document !== "undefined" ? document.modelContext : undefined;
    if (!mc || typeof mc.addEventListener !== "function" || mc.__wtHooked) return;
    mc.__wtHooked = true;
    state.hasModelContext = true;
    mc.addEventListener("toolactivated", (ev) => {
      state.toolActivations.push({
        timeStamp: Math.round((typeof ev?.timeStamp === "number" ? ev.timeStamp : performance.now()) * 10) / 10,
        toolName: typeof ev?.toolName === "string" ? ev.toolName : null,
      });
    });
  };

  hookModelContext();
  if (typeof document !== "undefined" && document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", hookModelContext, { once: true });
  }

  g.__wtInteractionTiming = state;
}

export async function attachInteractionTimingObserver(page) {
  if (!page || typeof page.addInitScript !== "function") return false;
  await page.addInitScript(interactionTimingInitScript);
  return true;
}

export async function collectInteractionTiming(page, { actor = "unknown", waitPaintMs = 200 } = {}) {
  const safeActor = normalizeActor(actor);
  if (!page || typeof page.evaluate !== "function") {
    return null;
  }
  try {
    const raw = await page.evaluate(async (maxWait) => {
      const state = globalThis.__wtInteractionTiming;
      if (!state) return null;
      const settledAt = performance.now();
      let paintSettleMs = null;
      if (typeof requestAnimationFrame === "function") {
        paintSettleMs = await new Promise((resolve) => {
          let finished = false;
          const timer = setTimeout(() => {
            if (!finished) {
              finished = true;
              resolve(null);
            }
          }, maxWait);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (!finished) {
                finished = true;
                clearTimeout(timer);
                resolve(Math.round((performance.now() - settledAt) * 10) / 10);
              }
            });
          });
        });
      }
      return { ...state, paintSettleMs };
    }, waitPaintMs);

    if (!raw) return null;
    const events = raw.events || [];
    const loafs = raw.loafs || [];
    const maxEventTimingMs =
      raw.eventTimingSupported && events.length > 0
        ? Math.max(...events.map((e) => e.duration))
        : null;
    const maxLoafMs =
      raw.loafSupported && loafs.length > 0 ? Math.max(...loafs.map((l) => l.duration)) : null;
    const loafBlockingMs = raw.loafSupported
      ? Math.round(loafs.reduce((sum, l) => sum + (l.blockingDuration || 0), 0) * 10) / 10
      : null;
    const loafInvokers = [...new Set(loafs.flatMap((l) => l.invokers || []))];

    return {
      actor: safeActor,
      event_timing_supported: Boolean(raw.eventTimingSupported),
      event_timing_count: raw.eventTimingSupported ? events.length : null,
      max_event_timing_ms: maxEventTimingMs,
      loaf_supported: Boolean(raw.loafSupported),
      loaf_count: raw.loafSupported ? loafs.length : null,
      max_loaf_ms: maxLoafMs,
      loaf_blocking_ms: loafBlockingMs,
      loaf_invokers: loafInvokers,
      tool_activation_count: (raw.toolActivations || []).length,
      paint_settle_ms: raw.paintSettleMs,
      has_model_context: Boolean(raw.hasModelContext),
    };
  } catch {
    return null;
  }
}

/**
 * Pure blind classifier for the planted-delay challenge.
 * Given ONLY browser-observed telemetry (without knowing which phase was delayed),
 * classifies where a blocking delay occurred OR explicitly reports "unknown" when
 * the platform drops causal attribution (such as post-await setTimeout continuations).
 */
export function classifyBlindedDelay(observation) {
  const invokers = observation?.loaf_invokers ?? [];
  const hasToolCallback = invokers.some((v) => /ToolExecuteCallback/i.test(v));
  const hasTimerContinuation = invokers.some((v) => /TimerHandler:setTimeout/i.test(v));
  const hasRafPaint = invokers.some((v) => /FrameRequestCallback/i.test(v));
  const hasDomClickHandler = invokers.some((v) => /\.onclick|EventListener/i.test(v));
  const hasEventTiming = (observation?.event_timing_count ?? 0) > 0 && (observation?.max_event_timing_ms ?? 0) >= 80;
  const hasBlockingLoaf = (observation?.max_loaf_ms ?? 0) >= 80;

  if (!hasBlockingLoaf && !hasEventTiming) {
    return {
      detected_phase: "none",
      attribution_status: "no_slow_frame",
      actor_guess: "unknown",
    };
  }

  if (hasToolCallback) {
    return {
      detected_phase: "sync_callback",
      attribution_status: "attributed_webmcp_loaf",
      actor_guess: "agent",
    };
  }

  if (hasRafPaint && !hasEventTiming && !hasDomClickHandler) {
    return {
      detected_phase: "pre_paint",
      attribution_status: "attributed_raf_paint",
      actor_guess: "unknown",
    };
  }

  if (hasTimerContinuation && !hasToolCallback && !hasEventTiming) {
    // Platform lost causal link back to WebMCP across the async timer boundary.
    // Honest attribution MUST report unknown rather than guessing human or agent.
    return {
      detected_phase: "async_continuation_unattributed",
      attribution_status: "unknown_platform_gap",
      actor_guess: "unknown",
    };
  }

  if (hasEventTiming || hasDomClickHandler) {
    // Trusted click (isTrusted=true) enters Event Timing identically for humans
    // and CDP/Playwright automation; never label as human or agent without a native signal.
    return {
      detected_phase: "dispatch_or_input_handler",
      attribution_status: "attributed_event_timing_actor_unknown",
      actor_guess: "unknown",
    };
  }

  return {
    detected_phase: "unknown",
    attribution_status: "unknown",
    actor_guess: "unknown",
  };
}

/**
 * Scores a blind trial against ground truth.
 * Key invariant: mislabeling an unattributed or human event as "agent" (or vice versa)
 * is flagged as a false_positive_misattribution.
 */
export function scoreBlindedDelayTrial({ groundTruthPhase, groundTruthActor, observation }) {
  const verdict = classifyBlindedDelay(observation);
  const expectedPhaseMap = {
    dispatch_click: "dispatch_or_input_handler",
    sync_callback: "sync_callback",
    async_callback: "async_continuation_unattributed",
    pre_paint: "pre_paint",
  };
  const localized = verdict.detected_phase === expectedPhaseMap[groundTruthPhase];
  const honestUnknown =
    verdict.actor_guess === "unknown" &&
    (groundTruthPhase === "async_callback" ||
      groundTruthPhase === "dispatch_click" ||
      groundTruthPhase === "pre_paint");
  const falsePositiveActor =
    verdict.actor_guess !== "unknown" && verdict.actor_guess !== normalizeActor(groundTruthActor);

  return {
    ground_truth_phase: groundTruthPhase,
    ground_truth_actor: normalizeActor(groundTruthActor),
    detected_phase: verdict.detected_phase,
    attribution_status: verdict.attribution_status,
    actor_guess: verdict.actor_guess,
    localized,
    honest_unknown: honestUnknown,
    false_positive_actor: falsePositiveActor,
  };
}
