# Computer Use P0 spike (never merged)

This orphan branch holds the measurement spike for
[#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15). It is not product code. It shares no
history with `dev`, adds nothing to `apps/desktop`, and must never be merged.

## What it measures (Windows)

- `fixture`: a classic Win32 window (edit box `101`, Submit button `102`, checkbox `103`) that
  is shown without activation (`WS_EX_NOACTIVATE`, `SW_SHOWNOACTIVATE`). It reports every state
  change on stdout. Those reports are the ground truth for whether an effect happened.
- `driver`: the native provider. It reads typed JSON commands, drives only the bound process
  through UI Automation (ValuePattern, InvokePattern, TogglePattern) or `WM_CHAR` posted to a
  control, and captures only the bound window with `PrintWindow`. It uses no `SendInput`, no
  `SetForegroundWindow`, no cursor moves and no clipboard. Before every effect it checks the
  grant (bound pid), the element's owning pid, whether a modal blocks the window, and the stop flag.
- `cua_adapter`: the same typed protocol, backed by a pinned, separately built Cua Driver
  (`cua-driver mcp` over stdio, started inside the harness's job). It applies only a pid scope
  check, so Cua's own modal and stale-element behaviour is what gets measured. Build provenance
  and opt-outs are in `results/README.md`.
- `harness`: the supervisor. It proves the kill path first (Job Object terminate, supervisor
  death with a kill-on-close job, stdin watchdog) and aborts before any action if a child
  survives. It then runs the primitives, a simple workflow, the negative tests, stop under load
  and a hard kill under load, and writes the results JSON.

Safety rules: only fixture windows the harness launched are driven; out-of-scope commands target a
second spike-launched fixture, never a user application; foreground window, cursor and clipboard
sequence are sampled around every action.

## Run

```sh
cargo build --release --locked
target/release/harness --out results.json [--scale 0.05]
target/release/harness --provider cua --cua <path-to-cua-driver.exe> --home <empty-dir> --out results.json
```

## Results

`results/` holds the raw JSON of each run. `results/README.md` lists which runs are reported. The comparative report on the ADR docs
branch interprets them.
