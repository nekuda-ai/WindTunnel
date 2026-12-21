# WindTunnel × Skydive

Runs WindTunnel tasks through OpenAI's Skydive desktop agent (ChatGPT app,
macOS 26+) and records pass/fail, time and cost per task, next to the other arms.

Skydive has no API, so the `cu-skydive` arm drives the real app on a Mac:

1. The harness resets the site (as for every arm).
2. The arm opens the task's start page in a visible test browser (top-left of the screen).
3. It opens Skydive (like clicking its Dock icon, or with its hotkey if `SKYDIVE_SHORTCUT` is set), pastes the task, presses Return. **The clock starts.**
4. It watches Skydive's panel (macOS Accessibility) and counts Skydive's clicks on the page.
5. When Skydive replies with `Final answer: …` (or stops, asks a question, or goes idle), it presses Stop and quits Skydive.
6. The harness scores the answer with the task's normal check and writes the row.

## Measurements

| Column | Meaning |
|---|---|
| `agent_s` | Return pressed in Skydive → Skydive's last reply (harness `agent_s`) |
| `billed_s` | Task pasted → Stop pressed |
| `cost_usd` | `billed_s` × 50 credits/min (Default) or 500 (Fastest) × $0.04/credit. List price; $0 extra inside a plan's included usage |
| `first_action_s` | Return → Skydive's first real click/key on the page |
| `actions` | Clicks, typing bursts and scroll bursts on the page |
| `done_by` | `final-answer`, `finished-without-marker`, `asked-a-question`, `idle`, `timeout`, `usage-pause` |

Rows Skydive could not be driven for (not open, not focused, usage pause) are
infrastructure failures (`harness-infra: skydive-infra: …`) and are not scored.

## Commands

```bash
npm run skydive:doctor   # checks the Mac, opens Skydive once without typing (nothing billed)
npm run skydive:try      # 1 task (directory-search), ~$1–2
npm run skydive:first    # the 7 lite tasks once each, ~$5–15, budget cap $20
npm run skydive:run -- --sites core --n 3 --budget 50   # anything harness/cli.mjs accepts
```

Results: `results/skydive/<timestamp>.csv` (Skydive columns) and the usual
`results/<date>-<label>/` report.

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `SKYDIVE_SHORTCUT` | none | Skydive's hotkey (e.g. `ctrl+space`); by default Skydive is opened like a Dock-icon click |
| `SKYDIVE_MATCH` | `com.openai.sky.dive` | bundle id (or name) of the Skydive app |
| `WT_SKYDIVE_ATTEMPT_MS` | `240000` | per-attempt cap (the board uses 600000) |
| `SKYDIVE_QUIT` | set by doctor | `1` quit Skydive between tasks, `0` keep it open |
| `SKYDIVE_MANUAL_OPEN` | `0` | `1` = you open Skydive by hand for each task |
| `SKYDIVE_USD_PER_CREDIT` | `0.04` | |
| `--model cu-skydive=skydive-fastest` | | price at Fastest (500 credits/min); also set Model speed in Skydive |

## Files

- `skyctl.swift` — macOS helper (Accessibility + keyboard); built on first use into `skydive/.bin/`.
- `skyctl.mjs` — runs the helper; settings.
- `detect.mjs` — prompt, done detection, actions, cost (unit-tested in `tests/skydive.test.mjs`).
- `../arms/cu-skydive.mjs` — the arm.
- `run.mjs`, `doctor.mjs`, `env.sh` — runner, checks, PATH for GNU tools.
- `fake-skyctl.mjs` — test double used by the tests on any OS.

## Known limits (first version)

- Skydive keeps a task memory across sessions. Clear it (ChatGPT > Settings > Skydive > Clear task memory) before a run; repeated attempts of the same task can still remember earlier ones.

- Billing rule is assumed from OpenAI's help page; verify once against Settings > Usage on credits.
- If Skydive's text cannot be read through Accessibility, `skydive/.bin/doctor.json` shows what it exposes.
- One host, one Skydive session at a time. Do not use the Mac while it runs.
