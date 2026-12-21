// Runs WindTunnel with the Skydive arm and prints a plain table as it goes.
//
//   node skydive/run.mjs [any harness/cli.mjs options]
//
// Defaults: --arms cu-skydive. Everything the harness normally writes
// (results/<date>-<label>/results.csv, report.md) is still written; this adds
// results/skydive/<timestamp>.csv and .jsonl with the Skydive-only measurements
// (billed seconds, first action, Skydive's final answer).
import fs from "node:fs";
import path from "node:path";
import { runBenchmark } from "../harness/cli.mjs";
import { takeLastAttempt } from "../arms/cu-skydive.mjs";
import { median } from "./detect.mjs";
import { ensureBuilt, sky } from "./skyctl.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "results", "skydive");

const argv = process.argv.slice(2);
if (!argv.includes("--arms")) argv.push("--arms", "cu-skydive");

const seconds = (value) => (Number.isFinite(value) ? value.toFixed(1) : "-").padStart(6);
const dollars = (value) => `$${(Number(value) || 0).toFixed(2)}`.padStart(7);
const clip = (text, size) => String(text ?? "").replace(/\s+/g, " ").slice(0, size);

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
fs.mkdirSync(OUT, { recursive: true });
const jsonlPath = path.join(OUT, `${stamp}.jsonl`);
const csvPath = path.join(OUT, `${stamp}.csv`);

console.log("\nWindTunnel x Skydive");
console.log("The test sites start first (the first time this takes several minutes).");
console.log("For each task: when you hear a beep, click at the end of the text in Skydive's box and press Return.");
console.log("Otherwise do not touch the mouse or keyboard until you see DONE.\n");

// Remember which app is in front (Terminal) so it gets the keyboard back at the end.
let terminal = null;
try { ensureBuilt({ log: (message) => console.log(`  ${message}`) }); terminal = await sky("frontmost", [], { allowFail: true }); }
catch (error) { console.log(`  ${error.message}`); }

const lines = [];
let printedHeader = false;
let result;
try {
result = await runBenchmark(argv, {
  log: (message) => console.log(`  ${message}`),
  onAttempt: (row) => {
    const extra = takeLastAttempt() ?? {};
    const line = {
      task_id: row.task_id,
      site: row.site,
      pass: row.pass === true,
      infra: /^harness-infra:/.test(String(row.failure_category ?? "")),
      agent_s: Number(row.agent_s),
      billed_s: extra.billed_s ?? null,
      until_stop_s: extra.until_stop_s ?? null,
      cost_upper_usd: extra.cost_upper_usd ?? null,
      cost_usd: Number(row.est_cost_usd || 0),
      first_action_s: extra.first_action_s ?? null,
      actions: extra.actions ?? 0,
      done_by: extra.reason ?? "",
      answer: extra.answer ?? "",
      problem: row.failure_category ?? "",
      paste_verified: extra.paste_verified ?? "",
      sent_by: extra.sent_by ?? "",
      operator_wait_s: extra.operator_wait_s ?? null,
      answer_source: extra.answer_source ?? "",
      stop_method: extra.stop_method ?? "",
      skydive_app: extra.skydive_app ?? "",
      viewport: extra.viewport ?? "",
    };
    lines.push(line);
    fs.appendFileSync(jsonlPath, JSON.stringify({ ...line, reply: extra.reply ?? "", final_text: row.final_text ?? "", diagnostics: extra.diagnostics ?? null }) + "\n");
    if (!printedHeader) {
      printedHeader = true;
      console.log("\nRESULT  TASK                     AGENT s  BILLED s    COST  ANSWER / PROBLEM");
    }
    const verdict = line.infra ? "SKIP" : line.pass ? "PASS" : "FAIL";
    const note = line.answer ? `"${clip(line.answer, 50)}"` : clip(line.problem || line.done_by, 70);
    console.log(`${verdict.padEnd(6)}  ${clip(row.task_id, 22).padEnd(22)} ${seconds(line.agent_s)}   ${seconds(line.billed_s)} ${dollars(line.cost_usd)}  ${note}`);
  },
});
} catch (error) {
  console.log(`\nSTOPPED: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (terminal?.app?.pid) await sky("front", ["--app-pid", String(terminal.app.pid)], { allowFail: true }).catch(() => {});
}

if (result?.options && !result.options.help) {
  const scored = lines.filter((line) => !line.infra);
  const passed = scored.filter((line) => line.pass).length;
  const total = lines.reduce((sum, line) => sum + line.cost_usd, 0);
  const columns = Object.keys(lines[0] ?? { task_id: "" });
  const csvCell = (value) => { const text = String(value ?? ""); return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; };
  fs.writeFileSync(csvPath, [columns.join(","), ...lines.map((line) => columns.map((key) => csvCell(line[key])).join(","))].join("\n") + "\n");

  console.log("\nDONE");
  console.log(`Passed:               ${passed} of ${scored.length}${lines.length > scored.length ? ` (${lines.length - scored.length} skipped: Skydive could not be driven)` : ""}`);
  console.log(`Median agent time:    ${seconds(median(scored.map((line) => line.agent_s))).trim()} s`);
  console.log(`Median billed time:   ${seconds(median(scored.map((line) => line.billed_s))).trim()} s`);
  console.log(`Median cost per task: ${dollars(median(scored.map((line) => line.cost_usd))).trim()}`);
  console.log(`Total cost:           ${dollars(total).trim()}  (Skydive's working time at credit rates; $0 extra inside your plan's included usage)`);
  const upper = lines.reduce((sum, line) => sum + (Number(line.cost_upper_usd) || 0), 0);
  console.log(`Upper bound:          ${dollars(upper).trim()}  (if Skydive also bills the seconds until this script stopped it)`);
  console.log(`Saved:                ${path.relative(ROOT, csvPath)}`);
}
