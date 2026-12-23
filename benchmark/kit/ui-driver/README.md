# UI driver: Tamma Desktop through its window

`--driver ui` runs a benchmark run through the Tamma Desktop window, with threads, cards and
all, the way a person would. The daemon driver (`--driver daemon`, the default) is unchanged and
stays the "daemon test".

```sh
node runner/run.mjs --driver ui --check     # setup, tool server and window placement only, no AI calls
node runner/run.mjs --driver ui --setup 1 --orchestrator-model claude-opus-5-5 \
     --orchestrator-account claude-3 --tasks a --runs 1 --yes --judge --accept-partial-ranking
node runner/selftest-ui.mjs                 # the UI pieces, with a stand-in tool server. No AI, no permissions
```

## The tool server: Accessibility, on the Tamma process only

The default tool server is `ax/AXToolServer.swift` (`tool_server.kind: "ax"`). It is one small
Swift program, built with `swiftc` into `<BENCH_ROOT>/ui-driver-build/tools/ax-tool-server`
whenever the source is newer. It uses no XCUITest and no macOS Automation Mode, so macOS shows no
"automation is running" banner, and the person at the computer keeps working.

It listens on `127.0.0.1:47123` and takes one JSON command per line: `ping`, `status`, `launch`,
`activate`, `terminate`, `tree`, `find`, `screenshot`, `move`, `hover`, `click`, `double_click`,
`right_click`, `type`, `key`, `scroll`, `drag`, `wait_for`, `wait`, `window_frames`, `quit`.
Everything goes to the one Tamma process it launched:

- **launch.** It opens the benchmark copy with `TAMMA_HOME` set to the run's data folder. It
  refuses if any Tamma Desktop is already running (one copy per computer). Desktop makes itself
  frontmost when it starts, so the focus is handed straight back to the app the person was using.
- **tree / find.** These read the Accessibility tree of that process (`AXUIElementCreateApplication(pid)`).
  - Roles are reported with the same names as before: `button`, `textField`, `webView`, `disclosure`, and so on.
  - `[UNNAMED]` marks a control with no accessible name.
- **click / double_click.** A click uses `AXPress`, then `AXConfirm`, `AXPick` or `AXOpen`. A
  double click uses `AXOpen` first. When the element has no action of its own (for example a label
  inside a row), the server uses the nearest parent's action, up to 3 levels up. Only when no
  accessibility action works is a mouse click posted to the Tamma process (`CGEventPostToPid`) at
  the element's middle.
  - Every fallback comes back as `action_fallback`, tagged `where`: `tamma_web_ui` (a Tamma
    accessibility defect) or `native_dialog` (macOS's own panel). The runner logs it as a UI defect.
  - The macOS folder dialog lists `AXOpen` on its folders but refuses it (`-25205`, action
    unsupported). There, folders are opened by posted clicks.
- **right_click.** It uses `AXShowMenu`, with the same fallback.
- **type.** It uses `AXSelectedText`, then `AXValue`, on the focused field. When the field takes
  neither (WebKit combo boxes don't), it posts key events to the Tamma process. These land while
  Tamma stays in the background. `"\n"` presses Return.
- **key / scroll / hover / move / drag.** Events are posted to the Tamma process only, never
  globally. The app is not brought to the front (`UIDRIVER_ACTIVATE_FOR_KEYS=1` turns that on).
- **Points.** A point outside the Tamma window is refused.
- **Focus guard.** Tamma Desktop brings itself to the front on its own: when it starts, after a
  click in its window, and after a folder is chosen. Each time, the server hands the focus
  straight back to the app the person last used. Every hand-back is counted
  (`focus_returns` in the results).
- **screenshot / window_frames.** These capture the Tamma window alone, with ScreenCaptureKit
  and a desktop-independent window filter. Nothing else on the screen is ever captured, even a
  window that covers Tamma.
- **terminate.** It presses Desktop's own "Quit Tamma" button. A macOS quit request only hides
  the window while Desktop owns a running daemon. A force quit is the last resort and is logged
  as a failure.

The XCUITest server (`UITests/ToolServer.swift`, `project.yml`) is kept but is off by default
(`tool_server.kind: "xcuitest"`). It needs macOS Automation Mode, which shows the banner and
moves the real mouse.

## Where things live

| What | Where |
|---|---|
| The app the UI driver opens | `<BENCH_ROOT>/app/<version>/TammaDesktopBench.app`. This is the release copy with its own bundle id, `dev.tamma.desktop.bench`, and no `tamma://` claim (`runner/make-bench-app.sh`, run by `get-app.sh`). It keeps its own preferences (for example the folder dialog's last folder), saved state, WebKit storage and macOS permission records, apart from the person's installed app. `tammad` and `tamma` keep the release bytes. |
| The run's data folder (`TAMMA_HOME`) | `~/.tamma-bench/h/…` (internal disk, `local_root`) |
| The run's project | `~/TammaBench/<run>/<project>` (`projects_root`). The folder is visible, because the person adds it in the macOS folder dialog, and that dialog lists no hidden folders and takes no keys while Tamma stays in the background (Go to Folder does not open). |
| Results, video, timeline, screenshots, trees, logs | `<BENCH_ROOT>/results-ui/` and `<BENCH_ROOT>/work-ui/<run>/` |

Why the internal disk: programs Tamma Desktop starts (tammad, the agents) are held to Desktop's
own file permissions. macOS refuses this benchmark copy access to an external volume, because
the removable-volume permission for `dev.tamma.desktop` was granted to the installed app's code
and this copy's code hash differs. On `/Volumes/...`, tammad exits at once and Desktop shows
"Tamma couldn't start".

## How a run works

1. **Preflight, before anything is created.** No other Tamma Desktop may be running, and the
   tool server and the window placer must build. Any problem stops the run before it starts,
   so no AI usage is spent.
2. **App setup, same as the daemon driver.** This is `tamma unattended init` plus the unattended
   setup commands. Then `configure()` sets the automation level, the ranking snapshot and the
   orchestrator's model through the runner's own short-lived daemon. The project is not added:
   the person does that in the window.
3. **Placement check.** The app is opened once on a scratch data folder, and its window is moved
   to the main display by the Accessibility position attribute (`tools/place-window.swift`). The
   check passes when the window is inside the main display and its web view is inside the window.
   Then the app is quit. The same move and check follow every `launch_app` by the person.
4. **Recording.** Window frames every 0.5 s are joined by ffmpeg into `<run>.mov`
   (`video.method: "ax-window-frames"`).
5. **The person.** `claude -p` (Claude Sonnet 5.5, `config/ui-driver.json`, its own sign-in
   folder) runs with no built-in tools, only the MCP server `runner/lib/ui/person-mcp.mjs`.
   - It has the UI tools above, plus `terminal` (only `git merge tamma/<branch>`, `git status`,
     `git branch`, `git log --oneline -n k`), `report_defect` and `finish`.
   - It gets the request, the project path and `config/policy.json` in words. It never gets the
     acceptance tests, the reference solution or the judges' expectations.
   - Each tool call goes to the timeline, with a screenshot of the window taken right after it.
   - A session that ends without `finish` is resumed (up to 2 times).
   - The kit stops waiting at the ceiling (`config/policy.json` `limits.run_timeout_minutes`;
     a result later than the on-time limit is already failed as too slow, see "Time limits" in
     the kit README), or 10 minutes after the app's work ended. If the person's
     account runs out of usage, it stops at once (`blocked_by_person_quota`).
6. **Reading, never acting.** During the run an observer reads the Desktop's daemon *without*
   the session secret (`events.replay`, `provider.turn.list`, `workflow.status`). After the app
   quits, the runner reads the full event log and plan usage once more.
7. **Same numbers, checks and judges** as the daemon driver: `collectMetrics`, `evaluate`,
   `judgeRun`.

## Checks before and during a run

- **Prompts:** before any AI usage, the build's daemon runs on an empty folder and must load a prompt
  for every planning and coding step from the live flow store. By hand:
  `BENCH_APP=<TammaDesktop.app> node runner/check-prompts.mjs`.
- **Clean window state:** the bench app keeps its window's storage (the unsent message included) in
  `~/Library/WebKit/dev.tamma.desktop.bench`, shared by all runs. It is moved into the run's work
  folder before the person opens the app.
- **Exact request:** nothing is sent until the message box holds exactly the task's request. Trying
  to send anything else, or the app having received something else, stops the run, and its result is
  a `setup_problem` with the reason, never a pass. Other clicks are refused while the box holds other
  text; the person can correct it. `setup_problem` runs are in no pass, time or question figure of
  the summary tables; their cost still counts.
- `node runner/check-clean-start.mjs` plants leftover text in the real app and checks both (no AI
  calls; needs an unlocked screen).
- `node runner/amend-results.mjs --dir <results> [--cost] [--invalid "<reason>"]` corrects finished
  results: works out cost again from the saved events, or marks runs as not valid. The first original
  is kept as `<file>.before-amend`.

## Results

`<BENCH_ROOT>/results-ui/<run>.json` (never mixed with `results/`) sits next to `<run>.mov` and
`<run>.timeline.json`. The schema is the kit's `tamma-benchmark-run/2`, plus:

| Field | What |
|---|---|
| `driver`, `app.tool_server` | `"ui"`; `"ax"` or `"xcuitest"` |
| `video` | path, `method` (`ax-window-frames`), frames, seconds, playable, problems |
| `placement_check`, `placement` | the window frames before and after each move |
| `timeline_file` | every tool call (time, target, text typed, method, screenshot path), then the app's events with times |
| `person_actions` | number of acts (launch, clicks, typing, keys, scrolls, drags, terminal), by tool, failed ones, coordinate targets |
| `ui_defects` | controls with no accessible name, action fallbacks, coordinate targets, failed actions, and what the person reported |
| `needed_person` | read from the app's events (start approvals, decision cards, tool approvals, questions, extra chat messages), plus merges run in the terminal |
| `person_agent` | the person's account, model, sessions, turns, tokens and cost, kept apart from the run's AI numbers |
| `app_quit` | how the app was quit (`via`, `forced`) |

## Permissions this needs (macOS)

Both go to the app that starts the runner (for example "T3 Code (Beta)"). Quit and reopen that
app after granting them.

- **Accessibility**: System Settings > Privacy & Security > Accessibility. The tool server and
  the window placer stop with a clear message without it.
- **Screen Recording**: System Settings > Privacy & Security > Screen & System Audio Recording.
  It is needed for the window frames.
