# agent-chrome

CLI for AI agents to interact with your **running Chrome browser** via CDP (Chrome DevTools Protocol). Roughly the same API as [agent-browser](https://github.com/vercel-labs/agent-browser), but connects to your real Chrome session instead of launching a sandboxed one.

Takes compact accessibility snapshots with clickable refs, fills forms, clicks buttons, takes screenshots, opens/closes tabs and windows — all scoped to specific tabs, and all scriptable in a single call.

## Why not just use agent-browser's CDP mode?

[agent-browser](https://github.com/vercel-labs/agent-browser) has a `connect` command and `--cdp` flag for connecting to a running Chrome via CDP. If that covers your needs, great — agent-browser has a much larger feature set (network interception, traces, video recording, cloud providers, etc.).

However, as of agent-browser v0.9.2, its CDP mode has some limitations when connecting to a real browser session:

- **Multi-tab visibility**: `agent-browser tab list` only sees a single tab after connecting via CDP. `agent-chrome tabs` sees all open tabs and lets you target any of them with `--tab t2`.
- **Stateless by design**: agent-chrome connects, runs one command or one script, and exits. No daemon process, no session state to get out of sync. Ref mappings are cached to disk between invocations.
- **Lightweight**: Single dependency (`chrome-remote-interface`). No Playwright, no Puppeteer.
- **Tab/window management**: Open and close tabs and windows in your real browser — something agent-browser's CDP mode doesn't support.

If agent-browser improves its CDP multi-tab support in the future, this project may become redundant. Until then, agent-chrome is the more reliable choice for controlling a real Chrome session with multiple tabs.

## Prerequisites

Start Chrome with the remote debugging port enabled:

```bash
# Linux
google-chrome --remote-debugging-port=9222

# macOS
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222

# Or add to your Chrome shortcut/alias permanently
```

## Install

```bash
cd agent-chrome && npm link
```

## AI Agent Workflow

Send a script, not a sequence of commands. One `batch` or `run` uses one CDP connection, one process spawn, and keeps refs live between steps — ten separate invocations pay all of that ten times.

### batch — a list of CLI commands

```bash
agent-chrome --tab t2 batch <<'EOF'
open https://ads.google.com/campaigns
snapshot
fill @e3 "My Campaign"
fill @e5 "100.00"
click @e8
snapshot
EOF
```

One command per line, using the same syntax as the CLI minus the `agent-chrome --tab tN` prefix. Blank lines and `#` comments are skipped, and lines are quoted shell-style (`"double"`, `'single'`, backslash escapes). Every line is parsed before the first one runs, so a typo fails before any click lands. Steps print their output as they complete and stop at the first failure: stderr gets `step 5: click @e8: <reason>` and the process exits 1. Refs assigned by a `snapshot` step resolve in every later step of the same batch.

Read from a file instead of stdin with `batch --file steps.txt`.

`open` now makes a new tab; `--here` for the old way. A batch line `open URL` opens a new tab, and later lines (without a tab of their own) use it; `open URL --here` navigates the current tab instead.

### run — JavaScript with browser helpers

When the flow needs branching, loops, or retries, use `run`. The body is an async function body executed in Node (not in the page), with every CLI command available as a helper that returns a value.

```bash
agent-chrome --tab t2 run <<'JS'
await open("https://example.com/login");
await fill("@e2", process.env.USER_EMAIL);
await click("@e4");

// wait for the dashboard to render
for (let i = 0; i < 10; i++) {
  if (await eval("!!document.querySelector('.dashboard')")) break;
  await wait(500);
}

return { url: await getUrl(), title: await getTitle() };
JS
```

`return` prints the result (objects as JSON). A thrown error goes to stderr with exit code 1. `run --file flow.js` reads the script from a file, and a short script can go straight in an argument — `agent-chrome run "await getTitle()"` prints the value of a bare expression.

Helpers:

```
open(url)  back()  forward()  reload()  getUrl()  getTitle()  wait(ms)
snapshot({interactive, compact, maxDepth, maxChars})  → tree string
screenshot(path?, {full, annotate, grid})  → saved path
click(ref) | click(x, y)  fill(ref, text, {append})  type(ref, text)
select(ref, value)  check(ref)  uncheck(ref)  focus(ref)  hover(ref)
press(key)  scroll(dir, px)  scrollIntoView(ref)  upload(ref, file|files)
eval(js)  cdp(method, params)  log(...)
```

`eval(js)` runs inside the page and returns its value — aliased as `evalPage` for scripts that can't bind the name `eval`. Everything else runs in Node. `snapshot()` defaults to interactive+compact; pass `{interactive: false}` for the full tree. Helpers throw on failure, so a script stops at the first bad step, and `fill` throws when the value doesn't land.

### Single-shot commands

Still the right tool for a one-off check:

```bash
agent-chrome tabs
agent-chrome --tab t2 snapshot
agent-chrome --tab t2 click @e5
agent-chrome --tab t2 screenshot --full
agent-chrome tab close t2
```

## Snapshots

`snapshot` defaults to **interactive elements only, compacted** (`-ic`) — the smallest output that still assigns refs.

| Command | Description |
|---|---|
| `snapshot` | Interactive + compact (default) |
| `snapshot -f`, `--full` | Include non-interactive nodes (still compacted) |
| `snapshot --no-compact` | Keep empty structural wrappers |
| `snapshot -d N` | Limit tree depth |
| `snapshot --max-chars N` | Change the truncation budget (default 15000) |
| `snapshot --no-truncate` | Print the whole tree, however large |

Output stops at 15,000 characters. The footer reports how many lines were cut and the path the complete tree was written to (`~/.agent-chrome/cache/snapshots/`) — refs past the cut still resolve, so truncation is safe to work through. The stats line ends with `, truncated` when it happened.

Snapshots use Chrome's accessibility tree, not DOM scraping. Same-origin iframes are expanded one level deep and inlined, so refs inside them resolve like any other ref; a frame summary lists any frames the snapshot could not reach.

Refs (`@e5`) are cached to disk between invocations and go stale when the page changes — re-snapshot after a navigation or a click that rerenders.

`snapshot` first probes whether the page's JS thread answers. If it doesn't, the command exits 1 with the `cdp Page.handleJavaScriptDialog` line to run — a native dialog is blocking the page (see [docs/dialogs.md](./docs/dialogs.md)) — instead of hanging until the timeout.

## Commands

### Tab & Window Management
| Command | Description |
|---|---|
| `tabs` | List all Chrome tabs with short IDs (t1, t2, ...) |
| `tab new [url]` | Open a new tab (optionally navigate to URL) |
| `tab close [id]` | Close a tab (default: current tab) |
| `window new [url]` | Open a new window (optionally navigate to URL) |
| `window close [id]` | Close window containing tab (default: current) |

### Scripting
| Command | Description |
|---|---|
| `batch` | Run newline-separated CLI commands from stdin |
| `batch --file <path>` | Same, read from a file |
| `run` | Run a JS script with browser helpers from stdin |
| `run "<js>"` | Same, inline — a bare expression prints its value |
| `run --file <path>` | Same, read from a file |

### Interactions
| Command | Description |
|---|---|
| `click @eN` | Click element by ref |
| `click <x> <y>` | Click at viewport coordinates (raw mouse event — passes through iframes, shadow DOM, canvas) |
| `fill @eN "text"` | Clear field and type text (verifies result, exits non-zero if value doesn't match) |
| `fill @eN "text" --append` | Insert text without clearing existing value |
| `type @eN "text"` | Append text (don't clear first) |
| `select @eN "value"` | Select dropdown option |
| `check @eN` / `uncheck @eN` | Check or uncheck a checkbox/radio |
| `focus @eN` / `hover @eN` | Focus or hover element |
| `upload @eN <files...>` | Upload file(s) to a file input |
| `press <key>` | Press key (Enter, Tab, Escape, ArrowDown, ...) |
| `scroll <dir> [px]` | Scroll page (up/down/left/right, default 400px) |
| `scrollintoview @eN` | Scroll element into view |

### Network Monitoring
| Command | Description |
|---|---|
| `network start` | Start capturing network requests (background collector) |
| `network stop` | Stop capturing and clean up |
| `network list` | List all captured requests |
| `network list --type Fetch,XHR` | Filter by resource type |
| `network list --url "*/api/*"` | Filter by URL glob |
| `network list --status 200` | Filter by HTTP status |
| `network list --json` | Only `application/json` responses |
| `network get rN` | Full request + response headers and body |
| `network clear` | Clear data without stopping the collector |

### Console Monitoring
| Command | Description |
|---|---|
| `console start` | Start capturing console messages (background collector) |
| `console stop` | Stop capturing and clean up |
| `console list` | List all captured messages |
| `console list --level error,warning` | Filter by level |
| `console get mN` | Full details of a specific message |
| `console clear` | Clear data without stopping the collector |

### Navigation & Emulation
| Command | Description |
|---|---|
| `open <url>` | Open URL in a **new tab** and make it the current tab (prints `tab=tN`; the tab stays until `tab close`). `open` now makes a new tab; `--here` for the old way |
| `open <url> --here` | Navigate the current tab instead (the old behavior) |
| `--tab tN open <url>` | Navigate tab tN (explicit tab, unchanged) |
| `open --new-tab <url>` | Same as plain `open <url>` |
| `back` / `forward` / `reload` | History and reload |
| `emulate [device]` | Mobile view (default iPhone 14 — 390×844) |
| `emulate <width> <height>` | Custom mobile viewport |
| `emulate off` | Reset to desktop |

### Info
| Command | Description |
|---|---|
| `screenshot [path] [--full]` | Take PNG screenshot (default: viewport only; `--full`: entire page) |
| `screenshot --annotate` | Overlay numbered labels + print `(x, y)` centers for each ref |
| `screenshot --grid [N]` | Overlay coordinate grid (default 50px spacing) — pair with `click <x> <y>` for iframes/canvas |
| `eval <js>` | Run JavaScript in the page |
| `eval --file <path>` | Run JavaScript from a file — avoids shell quoting for long or multi-line scripts |
| `cdp <Domain.method> [--params '<json>']` | Send a raw CDP command (escape hatch — see below) |
| `get url` / `get title` | Read the current URL or title |
| `wait <ms>` | Wait milliseconds |

## Options

| Flag | Description |
|---|---|
| `--port, -p <port>` | Chrome debug port (default: 9222, or `AGENT_CHROME_PORT` env) |
| `--tab, -t <id>` | Target tab (e.g., t1). Omit to use last-used tab (per `--agent-id`; after `open`, the tab it made) |
| `--agent-id <id>` | Isolate cache for parallel agents (or `AGENT_CHROME_ID` env) |
| `--timeout <seconds>` | Process timeout (default: 30, or `AGENT_CHROME_TIMEOUT` env) |

## Output

Every mutating command prints one line on success:

```
ok click @e8 role=button "Save"
ok fill @e3 "christian@example.com"
ok open https://example.com tab=t5
```

(`open --here` and `--tab tN open` print `ok open <url>` without the tab id.)

Failures print `error: <reason>` to stderr and exit non-zero (124 on timeout). Only `snapshot`, `screenshot`, `get`, `eval`, `cdp`, and the `network`/`console` readers print more than a line. In a `batch`, each step prints its own line as it runs.

## Parallel Agents

When running multiple AI agents that use agent-chrome simultaneously, use `--agent-id` to give each agent its own isolated cache. Without this, agents will overwrite each other's ref maps and tab state, causing element refs to resolve to wrong elements (or crash).

```bash
# Agent 1 (working on tab t1)
agent-chrome --agent-id agent1 --tab t1 batch <<'EOF'
snapshot
click @e5
EOF

# Agent 2 (working on tab t3) — runs at the same time, no conflicts
agent-chrome --agent-id agent2 --tab t3 snapshot
```

Or set via environment variable:

```bash
export AGENT_CHROME_ID=agent1
```

Each agent-id gets its own cache directory (`~/.agent-chrome/<agent-id>/`) with separate ref maps and tab state. All file writes use atomic rename to prevent partial reads even under heavy concurrency.

**Note:** Even with `--agent-id`, two agents interacting with the *same tab* simultaneously can cause unpredictable behavior at the browser level (e.g., one scrolls while the other clicks). Assign each agent its own tab(s) for best results.

## API Discovery Workflow

Use network monitoring to reverse-engineer a website's internal API:

```bash
agent-chrome tab new "https://example.com"
agent-chrome --tab t2 network start

# Interact with the page
agent-chrome --tab t2 batch <<'EOF'
snapshot
click @e5
wait 1000
EOF

# See what JSON API calls were made, then inspect one in full
agent-chrome --tab t2 network list --json
agent-chrome --tab t2 network get r3

agent-chrome --tab t2 network stop
agent-chrome tab close t2
```

`network get` prints the full URL, headers, auth tokens, and request/response bodies. Once you know the endpoint, calling it directly is usually cheaper than driving the UI.

## Raw CDP Escape Hatch

For anything not covered by a named command, use `cdp`. The method name goes straight through to Chrome; `--params` is JSON.

```bash
# Handle a native dialog (see docs/dialogs.md)
agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":true,"promptText":"yes"}'

# Set a cookie
agent-chrome cdp Network.setCookie --params '{"name":"s","value":"abc","domain":"example.com"}'

# Set files on a hidden input by backendNodeId
agent-chrome cdp DOM.setFileInputFiles --params '{"files":["/tmp/x.pdf"],"backendNodeId":123}'

# Read performance metrics
agent-chrome cdp Performance.enable
agent-chrome cdp Performance.getMetrics
```

The result is printed as JSON. Use `--session <sid>` to target a specific CDP session (e.g. an iframe target). Inside `run`, the same escape hatch is `cdp("Page.handleJavaScriptDialog", {accept: true})`. Method reference: https://chromedevtools.github.io/devtools-protocol/

## Skills

See [docs/](./docs/) for short notes on dialogs, iframes, shadow DOM, custom dropdowns, uploads, scrolling, and canvas-based UIs. Read one only when the default commands stop working on a given page.

## How It Works

- **Stateless CLI**: Each invocation connects to Chrome via CDP, runs one command or one script, exits
- **Ref cache**: `~/.agent-chrome/[agent-id/]` stores the ref→element mapping between invocations so `snapshot` assigns refs and `click @e5` resolves them. All writes are atomic (temp file + rename) to prevent corruption under concurrent access
- **Batch and run**: Both reuse a single CDP connection for the whole script, so refs from a `snapshot` step stay valid for later steps without a disk round trip
- **Accessibility tree**: Uses Chrome's `Accessibility.getFullAXTree()` CDP API for the snapshot, not DOM scraping. Same-origin iframes are expanded one level deep and inlined under the `Iframe` node, so refs inside them resolve like any other ref
- **Element interaction**: Uses `backendDOMNodeId` from the accessibility tree to resolve elements, then interacts via `Runtime.callFunctionOn` and `Input.insertText`
- **Single dependency**: Just `chrome-remote-interface` (no Playwright, no Puppeteer)
- **Network/console collectors**: Background Node processes that hold a CDP connection open and log events to JSONL files. The network collector also exposes a unix socket for on-demand response body fetching
