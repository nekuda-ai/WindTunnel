#!/usr/bin/env node
/**
 * Live Chrome 158 interaction timing and 4-phase blinded planted-delay probe
 * for WindTunnel. Runs entirely locally against an ephemeral loopback fixture
 * and prints a Markdown summary table plus JSON receipt.
 */
import http from "node:http";
import fs from "node:fs";
import { chromium } from "playwright";
import {
  attachInteractionTimingObserver,
  collectInteractionTiming,
  scoreBlindedDelayTrial,
} from "../harness/interaction_timing.mjs";

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>WindTunnel Interaction Timing Probe</title></head>
<body>
  <h1 id="status">idle</h1>
  <button id="dom-action" type="button">Run Automated DOM Click</button>
  <script>
    function busyWait(ms) {
      const end = performance.now() + ms;
      while (performance.now() < end) {}
    }

    document.getElementById("dom-action").addEventListener("click", () => {
      busyWait(180);
      document.getElementById("status").textContent = "dom-click-done";
    });

    const mc = document.modelContext || navigator.modelContext;
    if (mc && typeof mc.registerTool === "function") {
      mc.registerTool({
        name: "probe_sync_tool",
        description: "Planted synchronous callback delay",
        inputSchema: { type: "object", properties: {} },
        execute: () => {
          busyWait(180);
          document.getElementById("status").textContent = "sync-tool-done";
          return { content: [{ type: "text", text: "ok-sync" }] };
        },
      });

      mc.registerTool({
        name: "probe_async_tool",
        description: "Planted async post-timer delay",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          await new Promise((resolve) => {
            setTimeout(() => {
              busyWait(180);
              document.getElementById("status").textContent = "async-tool-done";
              resolve();
            }, 25);
          });
          return { content: [{ type: "text", text: "ok-async" }] };
        },
      });

      mc.registerTool({
        name: "probe_prepaint_tool",
        description: "Planted pre-paint requestAnimationFrame delay",
        inputSchema: { type: "object", properties: {} },
        execute: () => {
          requestAnimationFrame(() => {
            busyWait(180);
            document.getElementById("status").textContent = "prepaint-tool-done";
          });
          return { content: [{ type: "text", text: "ok-prepaint" }] };
        },
      });
    }
  </script>
</body>
</html>`;

async function runTrial(browser, url, trial) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await attachInteractionTimingObserver(page);
    await page.goto(url, { waitUntil: "domcontentloaded" });

    if (trial.kind === "dom_click") {
      await page.click("#dom-action");
    } else {
      const cdp = await context.newCDPSession(page);
      await cdp.send("WebMCP.enable").catch(() => {});
      await page.evaluate(
        async ({ toolName }) => {
          const mc = document.modelContext;
          if (mc && typeof mc.getTools === "function" && typeof mc.executeTool === "function") {
            const tools = await mc.getTools();
            const target = tools.find((t) => t.name === toolName);
            if (!target) {
              throw new Error(`document.modelContext missing tool ${toolName}`);
            }
            await mc.executeTool(target, {});
            return;
          }
          if (navigator.modelContextTesting?.executeTool) {
            await navigator.modelContextTesting.executeTool(toolName, "{}");
            return;
          }
          throw new Error(`No WebMCP execution API available for ${toolName}`);
        },
        { toolName: trial.toolName },
      );
      if (trial.groundTruthPhase === "pre_paint") {
        await page.waitForFunction(
          () => document.getElementById("status")?.textContent === "prepaint-tool-done",
          { timeout: 2000 },
        );
      }
    }

    // Allow PerformanceObserver to flush LoAF and Event Timing entries cleanly.
    await page.waitForTimeout(120);
    const observation = await collectInteractionTiming(page, {
      actor: "unknown",
      invocationPath: trial.kind === "dom_click" ? "dom-click" : "native-webmcp",
      waitPaintMs: 300,
    });
    const scored = scoreBlindedDelayTrial({
      groundTruthPhase: trial.groundTruthPhase,
      groundTruthActor: trial.groundTruthActor,
      observation,
    });
    return {
      name: trial.name,
      observation,
      scored,
    };
  } finally {
    await context.close();
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(FIXTURE_HTML);
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const url = `http://127.0.0.1:${port}/`;

const launchOpts = {
  headless: true,
  args: [
    "--enable-features=WebMCPTesting",
    "--enable-blink-features=WebMCP,WebMCPTesting,DeclarativeWebMCP",
  ],
};
if (fs.existsSync(CHROME_PATH)) {
  launchOpts.executablePath = CHROME_PATH;
}

const browser = await chromium.launch(launchOpts);
try {
  const version = browser.version();
  const trials = [
    {
      name: "Automated DOM Click (180 ms)",
      kind: "dom_click",
      groundTruthPhase: "dispatch_click",
      groundTruthActor: "automation",
    },
    {
      name: "WebMCP Sync Callback (180 ms)",
      kind: "webmcp",
      toolName: "probe_sync_tool",
      groundTruthPhase: "sync_callback",
      groundTruthActor: "agent",
    },
    {
      name: "WebMCP Async Post-Timer (180 ms)",
      kind: "webmcp",
      toolName: "probe_async_tool",
      groundTruthPhase: "async_callback",
      groundTruthActor: "agent",
    },
    {
      name: "WebMCP Pre-Paint rAF (180 ms)",
      kind: "webmcp",
      toolName: "probe_prepaint_tool",
      groundTruthPhase: "pre_paint",
      groundTruthActor: "agent",
    },
  ];

  const results = [];
  for (const t of trials) {
    results.push(await runTrial(browser, url, t));
  }

  console.log(`Chrome Version: ${version}`);
  console.log("");
  console.log("| Trial | Invocation Path | Event Timing (ms) | Max LoAF (ms) | LoAF Invokers | Blind Phase | Actor Guess | Localized | FP Actor |");
  console.log("| --- | --- | ---: | ---: | --- | --- | --- | :---: | :---: |");
  for (const r of results) {
    const invPath = r.observation?.invocation_path ?? "unknown";
    const et = r.observation?.max_event_timing_ms ?? "null";
    const loaf = r.observation?.max_loaf_ms ?? "null";
    const invokers = (r.observation?.loaf_invokers ?? []).join(", ") || "none";
    console.log(
      `| ${r.name} | ${invPath} | ${et} | ${loaf} | ${invokers} | ${r.scored.detected_phase} | ${r.scored.actor_guess} | ${r.scored.localized ? "YES" : "NO"} | ${r.scored.false_positive_actor ? "FAIL" : "0%"} |`,
    );
  }
  console.log("");
  console.log("JSON_RECEIPT_START");
  console.log(JSON.stringify({ chromeVersion: version, results }, null, 2));
  console.log("JSON_RECEIPT_END");

  const anyFp = results.some((r) => r.scored.false_positive_actor);
  const allLocalized = results.every((r) => r.scored.localized);
  if (anyFp || !allLocalized) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  server.close();
}
