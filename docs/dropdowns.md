# Custom dropdowns / comboboxes

Native `<select>` works with `agent-chrome select @eN "value"`. Custom dropdowns
(Headless UI combobox, React Select, MUI Autocomplete) don't — they're `<div>`s
with ARIA roles and keyboard-driven state machines.

## Symptom

- Clicking the trigger opens the menu, but clicking an option does nothing.
- `fill @eN "foo"` types into the search box but no option gets selected.
- Options appear in a portal (`<body>` last-child), not as children of the
  trigger.

## Recipe: keyboard-first

This is the most reliable pattern and works with nearly every framework.

```bash
agent-chrome batch <<'EOF'
click @eN            # trigger the combobox
fill @eN "united"    # or: type @eN
press ArrowDown      # highlight first match
press Enter          # commit
EOF
```

For options that don't filter by typing, step through them:

```bash
agent-chrome run <<'JS'
await click("@eN");
for (let i = 0; i < 3; i++) await press("ArrowDown");
await press("Enter");
JS
```

## Recipe: click the option

If keyboard doesn't work, the options are rendered in a portal. Re-snapshot
after opening the dropdown:

```bash
agent-chrome batch <<'EOF'
click @eN            # open
snapshot             # options now have their own refs
EOF
agent-chrome click @e47   # click the option ref
```

## Gotcha

Some comboboxes (Headless UI, Radix) only commit the selection on `Enter` or
`Tab` — clicking an option highlights it but doesn't commit. If the form
reverts after `click @eN`, press `Enter` afterwards.

## Fluent UI (M365 admin, Office, Teams)

Fluent comboboxes render their open menu as a `Callout` — hundreds of
`span`/`button`/`div` nodes reparented under `<body>`, often virtualized so
the DOM keeps changing while it's open. Never `eval` a
`querySelectorAll('span,button,div')` walk over one, and never `snapshot`
while the Callout is open — both hang or return walls of noise. Use the
keyboard-first recipe above (`click` the trigger, `fill`/`type` to filter,
`ArrowDown`, `Enter`) and skip the snapshot entirely.
