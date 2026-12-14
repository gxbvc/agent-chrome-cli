# agent-chrome

Drive the user's real Chrome (live sessions, cookies, logged-in tabs) over CDP.
Chrome must run with `--remote-debugging-port=9222`.

**Write a script, not a command sequence.** One `batch` or `run` beats ten
single-shot calls: one CDP connection, one round trip, refs live across steps.
Single-shot commands are for one-off checks.

## batch — a list of CLI commands

```bash
agent-chrome --tab t2 batch <<'EOF'
snapshot
fill @e3 "value"
click @e8
snapshot
EOF
```

One command per line, same syntax as the CLI minus the `agent-chrome --tab tN`
prefix. Blank lines and `#` comments are skipped. Every line is parsed up front,
so a typo fails before the first click lands. Steps print as they run and stop at
the first failure (stderr gets `step 3: click @e8: <reason>`, exit code 1). Refs
from a `snapshot` step resolve in every later step. `batch --file steps.txt`
reads from a file instead of stdin. A batch line `open URL` opens a new tab and
later lines use it (`open URL --here` navigates the current tab instead).

**`open` now makes a new tab; `--here` for the old way.** `open URL` opens a new
tab, prints its id (`ok open URL tab=t5`) and makes it your session's current
tab, so a later `snapshot` or `click` without `--tab` works on the page you just
opened. Other sessions' tabs are never moved. `open URL --here` navigates the
current tab; `--tab tN open URL` navigates tN; `open --new-tab URL` is the same
as plain `open URL`. The new tab stays open until you run `tab close tN`. In
`run`: `open(url)` opens a new tab, `open(url, {here: true})` navigates the
current one.

## run — JavaScript with browser helpers

```bash
agent-chrome --tab t2 run <<'JS'
await open("https://example.com");
const tree = await snapshot();
await fill("@e3", "hello");
await click("@e8");
return await getUrl();
JS
```

The body is an async function body running in Node, not in the page. Every CLI
command is a helper; each returns a value and throws on failure, so you can
branch, loop, and retry. `return` prints the result (objects as JSON); a thrown
error goes to stderr with exit code 1. Also takes `run --file flow.js` or an
inline script — `agent-chrome run "await getTitle()"` prints a bare expression.

```
open(url)  back()  forward()  reload()  getUrl()  getTitle()  wait(ms)
snapshot({interactive, compact, maxDepth, maxChars})  → tree string
screenshot(path?, {full, annotate, grid})  → saved path
click(ref) | click(x, y)  fill(ref, text, {append})  type(ref, text)
select(ref, value)  check(ref)  uncheck(ref)  focus(ref)  hover(ref)
press(key)  scroll(dir, px)  scrollIntoView(ref)  upload(ref, file|files)
eval(js)  cdp(method, params)  log(...)
```

`eval(js)` runs in the page and returns its value (aliased `evalPage` for strict
scripts); everything else runs in Node. `snapshot()` defaults to
interactive+compact — pass `{interactive: false}` for the full tree. Poll with
`eval` + `wait` when a page settles slowly:

```js
for (let i = 0; i < 10 && !(await eval("!!document.querySelector('.results')")); i++) await wait(500);
```

## Single-shot commands

```bash
agent-chrome tabs                          # list tabs → t1, t2, ...
agent-chrome tab|window new|close [url|tN] # open/close a tab or window
agent-chrome --tab t1 snapshot [--full] [-d N] [--max-chars N] [--no-truncate]
agent-chrome --tab t1 click @e5            # click by ref
agent-chrome --tab t1 click 420 312        # click viewport coords (iframe/canvas/shadow DOM)
agent-chrome --tab t1 fill @e3 "text" [--append]   # verifies value, exits 1 on mismatch
agent-chrome --tab t1 select|check|uncheck|focus|hover|scrollintoview @e3 [value]
agent-chrome --tab t1 upload @e3 /path/to/file
agent-chrome --tab t1 press Enter          # Enter, Tab, Escape, ArrowDown, ...
agent-chrome --tab t1 scroll down [400]    # up|down|left|right
agent-chrome --tab t1 screenshot [path] [--full] [--annotate] [--grid [N]]
agent-chrome --tab t1 emulate mobile|"iPad Pro"|360 800|off
agent-chrome open <url> [--here]           # NEW tab (becomes current); --here = navigate the current tab
agent-chrome --tab t1 open <url>           # navigate tab t1
agent-chrome --tab t1 back | forward | reload
agent-chrome --tab t1 get url|title        # also: wait 2000
agent-chrome --tab t1 eval "document.title"
agent-chrome --tab t1 eval --file /tmp/script.js   # long/quoted JS without shell escaping
agent-chrome --tab t1 cdp Page.handleJavaScriptDialog --params '{"accept":true}'
agent-chrome --tab t1 network start|list [--json]|get r3|clear|stop
agent-chrome --tab t1 console start|list [--level error]|get m3|clear|stop
```

## Snapshots and refs

`snapshot` defaults to interactive + compact (`-ic`) — the smallest view that
still assigns refs. `--full` adds the non-interactive nodes (still compacted; use
`--no-compact` to keep empty wrappers too) and `-d N` limits depth.

Output stops at 15,000 chars; the footer says how many lines were cut and where
the whole tree was written (`~/.agent-chrome/cache/snapshots/`). Refs past the
cut still resolve. Change the budget with `--max-chars N` or `--no-truncate`.

Refs (`@e5`) are cached to disk between invocations and go stale when the page
changes — re-snapshot after a navigation or a rerendering click. Same-origin
iframes are inlined one level deep, so refs inside them work like any other ref;
a footer lists frames the snapshot could not reach. Exit 1 with "Page JS did not
respond" means a native dialog is blocking the page → [docs/dialogs.md](./docs/dialogs.md).

## Output contract

Success prints one line: `ok click @e8 role=button name="Save"`, `ok fill @e3 "text"`,
`ok open <url> tab=tN` (`ok open <url>` with `--here` or `--tab`). Value commands (`get`, `eval`, `screenshot`) print the bare value.
Batch failures print `step N: <line>: <reason>` to stderr and exit 1. Process
timeouts exit 124. Only `snapshot`, `screenshot`, `get`, `eval`, `cdp`, and the
`network`/`console` readers print more than a line.

## Christian's Chrome: background tabs, own tabs only (Dec 14, 2026)

This is his real Chrome. Two rules are in the tool, not only in the docs:

- **Tabs you open do not take focus.** `open`, `tab new` and the tabs a `batch` or
  `run` opens use `Target.createTarget` with `background: true`: no focus, no
  window raise. Batch and `run` close the tabs they opened when they end
  (`--keep-tabs` or `AGENT_CHROME_KEEP_TABS=1` keeps them). A single `open` leaves its
  tab for the next command; close it with `tab close`. An opened tab left idle for 30
  minutes (`AGENT_CHROME_IDLE_MIN`) is closed by the next call from anyone; `--keep`
  on `open` or `tab new` exempts it. A tab to show Christian is `open-on`'s job.
- **Input goes only to tabs you opened.** `click`, `fill`, `type`, `press`, `select`,
  `check`, `uncheck`, `upload`, `back`, `forward`, `reload`, `open --here`, `tab close`,
  `window close` and raw `Input.*`, `Page.navigate`, `Target.closeTarget` through `cdp`
  are refused on any other tab. Reading (`tabs`, `snapshot`, `screenshot`, `get`,
  `eval`, `wait`) works everywhere. "You" is `AGENT_CHROME_ID` or `--agent-id`, else
  your herdr pane. The list is `~/.agent-chrome/owned-<port>.json` (`src/owned.js`).
  `--allow-foreign` (or `AGENT_CHROME_ALLOW_FOREIGN=1`) overrides it: only when
  Christian told you in this conversation to act in that exact tab.

## Parallel agents

The current tab (`--tab` omitted) is kept per `--agent-id`; without one, all
agents share a single current tab. Give each agent its own `--agent-id` (or
`AGENT_CHROME_ID`) and its own tab:
`agent-chrome --agent-id a1 --tab t1 snapshot`. Without it, agents overwrite each
other's ref caches and refs resolve to the wrong elements. Two agents on one tab
conflict at the browser level even with separate ids.

## Sticky UIs

When a command fails on a known pattern — dialogs, iframes, shadow DOM, custom
dropdowns, uploads, scroll containers, canvas — read the matching note in
[docs/](./docs/), not before. Fluent UI comboboxes (M365 admin, Office,
Teams) render their open menu as a `Callout` with hundreds of nodes reparented
under `<body>` — never `eval`-walk the whole tree or `snapshot` while one is
open; use the keyboard recipe in [docs/dropdowns.md](./docs/dropdowns.md#fluent-ui-m365-admin-office-teams).

## Notes

- Port 9222 by default; override with `--port` or `AGENT_CHROME_PORT`
- Timeout: 30s single-shot, **300s for `batch`/`run`**; override with `--timeout` or `AGENT_CHROME_TIMEOUT`
- Screenshots save to `~/.agent-chrome/screenshots/`
- `--tab` is optional; omit it to reuse the last-used tab (the one `open` just made, after an `open`)
- Secret fields are masked (Security, Nov 29; `src/mask.js`). `snapshot` and the result of `fill` and `type` (CLI, `batch`, `run`) show the value of every `input[type=password]`, and of every input or textarea whose name, id, label, placeholder or aria-label contains key, token, secret, password or api (any case), as `[masked, N chars]`; an empty value stays empty. The check reads the DOM element behind each node, not the printed text. To check that a fill landed, compare N with the length you typed (`fill` already verifies and throws on a mismatch). Cookie values are masked too (Security, Nov 29): agent-chrome has no cookie command, but `cdp Network.getCookies`, `Network.getAllCookies` and `Storage.getCookies` (CLI and the `cdp()` helper in `run`) print each value as `[masked, N chars]`, with name, domain, path, expires and flags unchanged. Not masked: `eval` output (for example `document.cookie`), other `cdp` methods, and page text that shows a key (the guard's format scrub covers that). Live check: open `test/mask-fixture.html` and run `snapshot`; offline test: `node test/test-mask.js`.
- No credentials, no `.env`, no warm daemon
