# Dialogs

Native `alert()`, `confirm()`, `prompt()`, and `beforeunload` prompts freeze the
page's JS thread until the dialog is handled. They also swallow every subsequent
action silently — clicks succeed but nothing happens.

## Detection

`snapshot` probes the JS thread first (a 500ms `Runtime.evaluate`). If the page
does not answer, it prints the warning below and exits 1 instead of hanging
until the process timeout:

```
⚠ Page JS did not respond in 500ms — a native dialog (alert/confirm/prompt/
  beforeunload) is blocking the thread. Nothing else will work until it is cleared.
```

## Symptoms

- `snapshot` exits 1 with the probe warning above.
- `eval "document.title"` returns the right value but nothing else works.
- `click @eN` reports success but the page doesn't change.
- Navigation via `open <url> --here` hangs (beforeunload).

## Handling

Raw CDP — no listener needed:

```bash
# Accept the dialog (OK / confirm / navigate-away)
agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":true}'

# Dismiss (Cancel / stay on page)
agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":false}'

# Answer a prompt()
agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":true,"promptText":"my answer"}'
```

If you don't know what the dialog says, a screenshot usually reveals it — the
dialog is part of the browser chrome but not the captured image, so take a
`screenshot` first; if the page looks frozen and no modal is visible, assume a
native dialog and handle it.

## When "No dialog is showing" comes back

Dialogs are per-session. Chrome only lets a CDP session handle a dialog that
opened *while that session was attached*, and every agent-chrome command is a
fresh session. So a dialog that opened before you ran the command cannot be
accepted — `Page.handleJavaScriptDialog` answers `No dialog is showing` while
the page stays frozen.

Navigation cancels the dialog and unblocks the renderer:

```bash
agent-chrome open "https://example.com" --here   # or: reload
```

(`open` without `--here` makes a new tab and leaves the blocked page frozen.)

Then re-run `snapshot`. If the page must not be reloaded, a human can click the
dialog in the browser window.

## Avoiding the trap

Neuter the dialog before you trigger it — same session, so it never opens:

```bash
agent-chrome eval "window.alert = () => {}; window.confirm = () => true; window.prompt = () => 'ok'"
agent-chrome click @e5
```

For `beforeunload`, drop the handler before you navigate:

```bash
agent-chrome eval "window.onbeforeunload = null"
agent-chrome open "https://example.com" --here
```
