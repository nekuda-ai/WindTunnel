// Pure logic for the Skydive arm: the prompt we paste, how we decide Skydive is
// done, how page events become actions, and what an attempt costs. No I/O here,
// so it is unit-tested on any OS (tests/skydive.test.mjs).
import { withToday } from "../harness/tasks.mjs";

// Skydive bills by the second once included usage runs out: 50 credits a minute
// at Default speed, 500 at Fastest (OpenAI Help Center, "Using Skydive").
// A credit costs $0.04 at the 1,000-credit pack price.
export const CREDITS_PER_MINUTE = { default: 50, fastest: 500 };
export const USD_PER_CREDIT = 0.04;

export const speedFor = (model = "") => /fastest/i.test(String(model)) ? "fastest" : "default";
export const creditsPerMinute = (model = "") => CREDITS_PER_MINUTE[speedFor(model)];
export const costUsd = (billedMs, { model = "", usdPerCredit = USD_PER_CREDIT } = {}) =>
  Math.max(0, Number(billedMs) || 0) / 60_000 * creditsPerMinute(model) * usdPerCredit;

export const normalize = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
// Looser key for "was this already on screen?": screen reading varies punctuation and spacing.
const sameText = (text) => normalize(text).toLowerCase().replace(/^\[screen\]\s*/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Same contract as the other arms' system prompt (end with "Final answer: ..."),
// worded so the marker itself never appears in what we paste: the detector looks
// for "Final answer:" and must not match our own prompt echoed in Skydive's panel.
export const INSTRUCTIONS = "Use the website that is open in the browser window on screen, and stay in that window. "
  + "Work on your own without asking me anything. "
  + "When you are done, reply with one line that starts with \"Final answer\" followed by a colon and the result.";

export const buildPrompt = (task) => withToday(`${normalize(task.prompt)} ${INSTRUCTIONS}`);

// A colon, or what screen reading sometimes makes of one.
export const FINAL_ANSWER = /final answer\s*[:：;]\s*(.+)/i;
const STOP = /\bstop\b/i;
const CONTINUE = /\bcontinue\b/i;
const USAGE = /\b(usage|allowance|limit)\b/i;
const OUT_OF_USAGE = /\bout of usage\b/i;

// Decides when an attempt is over from Skydive's on-screen text, polled by
// `skyctl watch`. Only text that is new since the attempt started counts, and
// our own prompt echoed back is ignored.
//
// Done when, in order of preference:
//   final-answer             a "Final answer:" line, unchanged for stableMs
//   finished-without-marker  Skydive's Stop button went away and nothing changed for noMarkerMs
//   asked-a-question         its last line ends in "?" and nothing happened for questionMs
//   idle                     nothing changed on screen or on the page for idleMs
//   usage-pause              Skydive stopped to ask about usage (an infrastructure stop)
//   did-not-start            no sign of Skydive working within startMs of sending (infrastructure)
//   page-idle                Skydive acted on the page, then nothing moved for pageIdleMs and no answer was read
// `t` in a done verdict is when Skydive's text last changed — the moment it
// finished replying — not when we noticed.
export function createDetector({ prompt = "", baselineTexts = [], since = null, stableMs = 1_500, noMarkerMs = 5_000, questionMs = 8_000, idleMs = 30_000, startMs = 20_000, pageIdleMs = 45_000 } = {}) {
  const baseline = new Set(baselineTexts.map(sameText));
  const promptText = normalize(prompt).toLowerCase();
  const promptHead = promptText.slice(0, 48);
  const isPromptEcho = (text) => {
    const lower = text.toLowerCase();
    return (promptHead.length > 0 && lower.includes(promptHead)) || (lower.length >= 24 && promptText.includes(lower));
  };
  let signature = null, changedAt = 0, sawStop = false, stopClearedAt = 0, fresh = [], active = false, start = since;
  // The final answer as first seen; kept even if it flickers out of a frame.
  let best = null;

  const marker = () => {
    for (let i = fresh.length - 1; i >= 0; i--) {
      const match = FINAL_ANSWER.exec(fresh[i]);
      if (match) return { text: fresh[i], answer: normalize(match[1]) };
    }
    return null;
  };
  const current = () => {
    const found = marker();
    return { finalText: found?.text ?? fresh.at(-1) ?? "", answer: found?.answer ?? "", reply: fresh.join("\n") };
  };

  return {
    current,
    push(snapshot, { lastActivityAt = 0 } = {}) {
      const now = Number(snapshot?.t ?? Date.now());
      if (start === null) start = now;
      if (snapshot?.running === false) return { done: true, reason: "skydive-closed", t: changedAt || now, ...current() };
      fresh = (snapshot?.texts ?? []).map(normalize).filter((text) => text && !baseline.has(sameText(text)) && !isPromptEcho(text));
      const nextSignature = fresh.join("\n");
      if (nextSignature !== signature) { signature = nextSignature; changedAt = now; }

      const buttons = snapshot?.buttons ?? [];
      const stopVisible = typeof snapshot?.stop === "boolean"
        ? snapshot.stop
        : buttons.some((label) => STOP.test(label) && !/skydive|composer/i.test(label));
      if (stopVisible) { sawStop = true; stopClearedAt = 0; }
      else if (sawStop && !stopClearedAt) stopClearedAt = now;

      const asksToContinue = buttons.some((label) => CONTINUE.test(label)) && fresh.some((text) => USAGE.test(text));
      if (asksToContinue || fresh.some((text) => OUT_OF_USAGE.test(text))) return { done: true, reason: "usage-pause", t: now, ...current() };
      if (fresh.length || stopVisible || lastActivityAt > start) active = true;
      if (!active && now - start >= startMs) return { done: true, reason: "did-not-start", t: now, ...current() };
      if (lastActivityAt > start && !marker() && !best && now - Math.max(changedAt, lastActivityAt) >= pageIdleMs) {
        return { done: true, reason: "page-idle", t: lastActivityAt, ...current() };
      }

      // When did the final answer first show? For text read off the screen, the
      // moment that screenshot was taken (snapshot.ocrAt), not when we got to it.
      // Done once the same answer was seen twice and Skydive has been still on the
      // page for stableMs; the answer may flicker out of single frames.
      const found = marker();
      if (found) {
        const stamp = found.text.startsWith("[screen]") && Number(snapshot?.ocrAt) > 0 ? Number(snapshot.ocrAt) : now;
        if (!best || best.answer !== found.answer) best = { ...found, since: stamp, seen: 1 };
        else best.seen += 1;
      }
      const pageQuiet = now - Math.max(lastActivityAt, start ?? 0);
      if (best && best.seen >= 2 && now - best.since >= stableMs && pageQuiet >= stableMs
          && (!stopVisible || now - best.since >= stableMs * 4)) {
        return { done: true, reason: "final-answer", t: best.since, finalText: best.text, answer: best.answer, reply: fresh.join("\n") };
      }
      const quiet = now - changedAt;
      if (!fresh.length) return { done: false };

      const idleFor = now - Math.max(changedAt, lastActivityAt);
      if (sawStop && !stopVisible && now - stopClearedAt >= noMarkerMs && idleFor >= noMarkerMs) return { done: true, reason: "finished-without-marker", t: changedAt, ...current() };
      if (/\?\s*$/.test(fresh.at(-1)) && !stopVisible && idleFor >= questionMs) return { done: true, reason: "asked-a-question", t: changedAt, ...current() };
      if (idleFor >= idleMs) return { done: true, reason: "idle", t: changedAt, ...current() };
      return { done: false };
    },
  };
}

// Trusted page events (clicks, keys, wheel) -> agent actions. A burst of keys
// is one "type" action and a burst of wheel ticks one "scroll", so the count is
// comparable to the other arms' actions per attempt.
export function summarizeActions(events = [], since = 0, burstMs = 1_500) {
  const actions = [];
  for (const event of events) {
    if (event.t < since) continue;
    const action = { pointerdown: "click", keydown: "type", wheel: "scroll" }[event.type] ?? event.type;
    const last = actions.at(-1);
    if (last && last.action === action && (action === "type" || action === "scroll") && event.t - last.end <= burstMs) {
      last.end = event.t;
      last.count += 1;
      continue;
    }
    actions.push({ action, start: event.t, end: event.t, count: 1 });
  }
  return actions.map(({ action, start, count }) => ({ action, t_s: Number(((start - since) / 1000).toFixed(2)), count }));
}

export const median = (values) => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
