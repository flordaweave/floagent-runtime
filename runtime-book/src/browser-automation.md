# Browser Automation

Use `flo.browser` to drive a host-managed browser session from a script tool.

## Available Helpers

- `flo.browser.run(...)`
- `flo.browser.startRequestCapture(...)`
- `flo.browser.collectCapturedRequests(...)`
- `flo.browser.stopRequestCapture(...)`
- `flo.browser.exportState(...)`
- `flo.browser.importState(...)`

## Supported Commands

`flo.browser.run(...)` accepts these command types:

- `goto`
- `reload`
- `fill`
- `click`
- `wait_for_popup`
- `list_pages`
- `switch_page`
- `close_page`
- `press`
- `select`
- `set_input_files`
- `wait_for`
- `extract`
- `evaluate`
- `screenshot`

Example:

```ts
await flo.browser.run({
  type: "goto",
  url: input.url,
  wait_until: "networkidle",
  timeout_ms: 30_000,
});

const shot = await flo.browser.run({
  type: "screenshot",
  full_page: true,
});
```

## Popups and Tabs

A regular `click` keeps the current page selected, even when it opens a window or tab. To click a link and work in the new page, use `wait_for_popup` with a selector. The command selects the popup as soon as it opens. Wait for a specific element if the page still needs to load.

```ts
const { value: popup } = await flo.browser.run({
  type: "wait_for_popup",
  selector: "#open-report",
  timeout_ms: 10_000,
});

try {
  await flo.browser.run({ type: "wait_for", selector: "#report", timeout_ms: 10_000 });
  const report = await flo.browser.run({ type: "extract", selector: "#report" });
} finally {
  await flo.browser.run({ type: "close_page", page_id: popup.page_id });
}
```

If a previous action already triggered the popup, omit `selector`. The command selects the oldest open, unclaimed popup from the current page, or waits for the next one. With a selector it ignores earlier popups.

The timeout covers the click and the wait together and defaults to 30 seconds. Use 1 to 60,000 milliseconds. A `popup_timed_out` error identifies whether the click or the wait timed out. If the click succeeded, check `list_pages` for a late popup before clicking again. If the popup closed before it could be selected, `wait_for_popup` returns a `page_closed` error.

```ts
const { value: before } = await flo.browser.run({ type: "list_pages" });
await flo.browser.run({ type: "press", selector: "#details", key: "Enter" });
await flo.browser.run({ type: "wait_for_popup" });

// Return to the original tab and keep the details open for later.
await flo.browser.run({ type: "switch_page", page_id: before.active_page_id });
const { value: { pages } } = await flo.browser.run({ type: "list_pages" });
```

- `list_pages` returns `value.active_page_id` and `value.pages` in opening order. Each page has a `page_id`, `url` and nullable `opener_page_id`. The other three commands return the resulting active page in `value`.
- `close_page` requires an explicit ID. Closing the active page returns to its opener or the oldest remaining page. A popup that closes itself follows the same rule. The command refuses to close the last page.
- Pages in a session share cookies. Page IDs last only for the live session. After importing storage state or recreating a session, use `list_pages` to get fresh IDs.
- Request capture follows the active page. Background requests and requests made before you select the popup are excluded.

## Uploading Files

`set_input_files` puts workspace files into an `<input type="file">`:

```ts
await flo.browser.run({
  type: "set_input_files",
  selector: 'input[type="file"]',
  paths: ["task://artifacts/invoice.pdf", "task://artifacts/packing-list.xlsx"],
});
```

- `selector` must match the file input itself, not the button that opens the file picker. The input may be hidden. CSS selectors reach into open shadow roots.
- `paths` must be `task://` or `session://` files, at most 20 MiB in total.
- The files replace the current selection. An empty `paths` clears it.
- The page sees each file's base name and infers its type from the extension.
- The command returns once the files are selected. If the page uploads them right away, wait for it to finish before you submit the form.

A [service](services.md) handler runs in its own task, so it cannot read its caller's `task://` or `session://` files. Upload the file with `media_push_vfs` in the caller, pass the `media_id` and filename to the service, and save it with `media_fetch` in the handler.

## Required Checks

Browser helpers accept optional session checks:

```ts
await flo.browser.run(
  { type: "click", selector: "button[type=submit]" },
  {
    required_checks: [
      {
        kind: "selector_present",
        value: ".dashboard",
        timeout_ms: 10_000,
      },
    ],
  },
);
```

Supported check kinds are:

- `url_not_matches`
- `selector_present`
- `selector_absent`

## Request Capture

Use request capture when you need to observe API traffic triggered by page actions.

```ts
const capture = await flo.browser.startRequestCapture([
  {
    url_regex: "https://example.com/orders/.*/api",
    resource_types: ["fetch"],
  },
]);

await flo.browser.run({
  type: "goto",
  url: input.page_url,
  wait_until: "networkidle",
});

const collected = await flo.browser.collectCapturedRequests(capture.capture_id, {
  timeout_ms: 10_000,
});
```

## Storage State

Use storage state helpers when your flow must resume after a handoff or action-needed pause:

- `exportState(...)` saves cookies and origin storage
- `importState(...)` restores a previously exported state

## Authoring Constraints

- Browser helpers only work when the runtime is executing a real tool invocation with task/session context.
- The local Node preload shim requires `FLO_LOCAL_BROWSER=1`.
- Keep browser steps short and deterministic.
- Use request capture for network observations instead of scraping low-level browser internals.

A browser session belongs to one task. To share a signed-in session between tasks, put it behind a [service](services.md).

Next: [Services](services.md)
