// Test double for skyctl (any OS). Plays a scripted Skydive session so the arm,
// runner and harness wiring can be tested without a Mac or Skydive.
//   SKYCTL=skydive/fake-skyctl.mjs
//   FAKE_SKYDIVE_ANSWER   text after "Final answer:" (default "Figma")
//   FAKE_SKYDIVE_MODE     marker | no-marker | question | usage-pause (default marker)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const out = (object) => console.log(JSON.stringify(object));
const STATE = path.join(os.tmpdir(), `fake-skydive-${process.env.FAKE_SKYDIVE_SESSION ?? "default"}.json`);
const read = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
const write = (state) => fs.writeFileSync(STATE, JSON.stringify(state));
const app = { name: "Skydive", bundleId: "com.openai.skydive.fake", pid: 4242, path: "/Applications/Skydive.app", policy: "regular", active: true };
const mode = process.env.FAKE_SKYDIVE_MODE ?? "marker";
const answer = process.env.FAKE_SKYDIVE_ANSWER ?? "Figma";
const BASE = ["Ask Skydive", "Typing"];

function screen(elapsed) {
  if (elapsed < 400) return { texts: [...BASE], buttons: ["Stop"], stop: true };
  if (elapsed < 900) return { texts: [...BASE, "Looking at the page"], buttons: ["Stop"], stop: true };
  if (mode === "usage-pause") return { texts: [...BASE, "You've used 50% of your weekly usage"], buttons: ["Continue"], stop: false };
  const reply = mode === "marker" ? `I found it. Final answer: ${answer}`
    : mode === "question" ? "Which listing do you mean?"
      : `The tool is ${answer}.`;
  return { texts: [...BASE, reply], buttons: ["Mute"], stop: false };
}

switch (command) {
  case "doctor": out({ ok: true, trusted: true, matches: [app] }); break;
  case "frontmost": out({ ok: true, app: { ...app, name: "Terminal", pid: 1 } }); break;
  case "front": case "key": out({ ok: true }); break;
  case "open": write({ ...read(), open: true }); out({ ok: true, app, role: "AXTextArea", presses: 1, launched: false }); break;
  case "snapshot": out({ ok: true, t: Date.now(), pid: app.pid, texts: BASE, buttons: ["Mute"], stop: false }); break;
  case "submit": {
    const text = fs.readFileSync(option("text-file"), "utf8");
    const now = Date.now();
    write({ ...read(), submittedAt: now, prompt: text });
    out({ ok: true, t_paste: now - 120, t_return: now, verified: "yes", sent_by: "return" });
    break;
  }
  case "watch": {
    const interval = Number(option("interval") ?? 0.3) * 1000;
    const tick = () => {
      const { submittedAt = Date.now() } = read();
      out({ t: Date.now(), running: true, pid: app.pid, ...screen(Date.now() - submittedAt) });
    };
    tick();
    setInterval(tick, Math.min(interval, 200));
    break;
  }
  case "stop": out({ ok: true, method: "button" }); break;
  case "quit": write({}); out({ ok: true, terminated: true }); break;
  default: out({ ok: false, error: `fake skyctl: unknown command ${command}` }); process.exitCode = 1;
}
