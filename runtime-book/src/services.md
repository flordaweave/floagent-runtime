# Services

Use a service when several tasks need something that only one of them can hold at a time, such as a signed-in browser session. The service owns it, and tasks send requests with `flo.service.call(...)`.

For example, several tasks may want case statuses from the same portal. With a service, the portal sees one login doing one thing at a time, and each task gets its own answer.

## When To Use It

Use a service when:

- signing in is slow, limited, or signs out other sessions
- an API or tool must not be used by two tasks at once
- several tasks repeat the same expensive setup

Use something else when:

- one task does all the work: call `flo.browser` directly
- tasks only need to share data: use [State](state.md)
- one task processes many items on a schedule: use the [Dispatcher](dispatcher.md)

## How It Works

- Each user profile has its own copy of a service. Requests never cross profiles.
- The service starts when the first request arrives and stops after it has been idle for a while.
- It handles requests one at a time, in the order they arrived.
- Each method of a service is an ordinary script tool. You do not write a loop that waits for requests.

## Declare The Service

Declare services in the skill manifest. Their tools must be inline tools of the same skill:

```yaml
skill_id: case_portal
name: Case Portal
description: Read case statuses from the case portal.
instruction: Use read_case_status to look up a case.
services:
  - service_id: case_portal
    on_start: portal_sign_in
    methods:
      - name: read_status
        tool: portal_read_status
        on_interrupt: retry
tool_definitions:
  - name: read_case_status
    description: Read the current status of one case.
    input_schema:
      type: object
      properties:
        case_id:
          type: string
      required: [case_id]
      additionalProperties: false
    uses_services: [case_portal]
    execution:
      type: script
      script_file: scripts/read_case_status.mts
      entrypoint: run
  - name: portal_sign_in
    description: Make sure the portal session is signed in.
    input_schema:
      type: object
    vault:
      - key: portal_username
        scope_kinds: [profile]
      - key: portal_password
        scope_kinds: [profile]
    execution:
      type: script
      script_file: scripts/portal_sign_in.mts
      entrypoint: run
    timeout_ms: 120000
  - name: portal_read_status
    description: Read one case status with the signed-in session.
    input_schema:
      type: object
      properties:
        case_id:
          type: string
      required: [case_id]
      additionalProperties: false
    execution:
      type: script
      script_file: scripts/portal_read_status.mts
      entrypoint: run
    timeout_ms: 60000
```

Service fields:

- `service_id`: unique across the whole bundle
- `on_start`: optional tool that prepares the service before its first request; it receives `{}`
- `idle_timeout_seconds`: how long the service stays up without a request; defaults to `600`
- `max_lifetime_seconds`: after this long, the service is replaced by a fresh one between requests; defaults to `28800`
- `methods[].name` and `methods[].tool`: the name callers use, and the tool that handles it
- `methods[].on_interrupt`: `fail` (default) or `retry`; see [Interrupted Requests](#interrupted-requests)

The model never sees a service's tools. To let the model use a service, expose a normal tool that calls it, like `read_case_status` above.

These rules are checked when the bundle loads:

- a service's tools must use `script` execution and cannot set `direct_call: true`
- no other tool or skill may list them in `tools` or `script_tools`
- they cannot declare `uses_services`, because a service cannot call a service
- every id in `uses_services` must name a service in the bundle

## Write The Handlers

All handlers of a running service share one browser session and one task state.

`on_start` should make sure the service is ready, not assume that it is starting fresh. It can run again while the session is still signed in:

```ts
// scripts/portal_sign_in.mts
import * as flo from "flo:runtime";

export async function run() {
  await flo.browser.run({ type: "goto", url: "https://portal.example.com/home" });
  const signedIn = await flo.browser.run({
    type: "evaluate",
    expression: "Boolean(document.querySelector('#account'))",
  });
  if ((signedIn as { value?: unknown }).value === true) {
    return { signed_in: true };
  }

  const username = await flo.vault.get({ scope: "profile", key: "portal_username" });
  const password = await flo.vault.get({ scope: "profile", key: "portal_password" });
  await flo.browser.run({ type: "goto", url: "https://portal.example.com/login" });
  await flo.browser.run({ type: "fill", selector: "#username", value: username });
  await flo.browser.run({ type: "fill", selector: "#password", value: password });
  await flo.browser.run({ type: "click", selector: "button[type=submit]" });
  await flo.browser.run({ type: "wait_for", selector: "#account", timeout_ms: 30_000 });
  return { signed_in: true };
}
```

A method's handler receives the caller's `input` and returns the result:

```ts
// scripts/portal_read_status.mts
import * as flo from "flo:runtime";

export async function run(input: { case_id: string }) {
  await flo.browser.run({
    type: "goto",
    url: `https://portal.example.com/cases/${encodeURIComponent(input.case_id)}`,
  });
  const status = await flo.browser.run({ type: "extract", selector: "#case-status" });
  return { status: (status as { text?: string | null }).text ?? null };
}
```

Keep these in mind:

- **Always return a value.** A tool that returns nothing fails, and a failed `on_start` stops the service. Return `null` or a small object.
- **Start from a known page.** The previous request may have failed anywhere.
- **Expect to be signed out.** `on_start` does not run before every request, and a portal can end the session at any time. Detect it in the handler, then sign in again or throw.
- **Do not wait for a person.** Services sign in unattended, using the [vault](vault.md).
- **Keep handlers short.** While one runs, every other caller waits. If a handler exceeds its `timeout_ms`, the service restarts.
- **Events belong to the service.** `flo.task.emitEvent(...)` in a handler does not appear in the caller's task.

Handlers cannot suspend, start other tasks or subagents, use `flo.task.step(...)`, or call a service. Those calls fail with `service_handler_unsupported`.

## Call The Service

The calling tool lists the service in `uses_services`, then calls it:

```ts
const result = await flo.service.call<{ status: string | null }>({
  service: "case_portal",
  method: "read_status",
  key: "initial-status",
  input: { case_id: "C-100" },
  timeout_ms: 300_000,
});
```

`timeout_ms` covers waiting in the queue as well as the work. It defaults to 5 minutes and is capped at 1 hour by default.

If the result is not ready within a few seconds, the task suspends. When the result arrives, your script starts again from its entrypoint, and the same call returns the result. Code before the call can run more than once. This is the same behavior as [`waitForBatch(...)`](sub-agents.md).

### Calling from a durable loop

A [loop script](durable-loops.md#call-a-service) and its nested tools can call services. For a private helper, add it to the outer tool's [`script_tools`](nested-tool-calls.md) and put `uses_services` on the helper. A slow response suspends the entire attempt. On replay, the same task and checkpoint see the stored result. Even a caught wait takes precedence over the outer tool's decision. Subagents launched by the loop cannot call services.

Use a deterministic key such as `"initial-status"` for each distinct read. Await calls in order. One attempt can accept 16 distinct keys across all services. A retry creates a fresh task with a new set of keys, so deduplicate writes in the handler using the loop's `iteration_id` and a stable item ID. Do expensive work such as a subagent review after the last service call.

### Choose A Key

`key` identifies the call within the task:

- The same key with the same service, method and input returns the same request or its stored result.
- The same key with anything different throws `service_call_key_conflict`.

A key keeps returning the same result for the life of the task, including a failure. A fixed key such as `"initial-status"` is right when the value should be read once per task.

If the model may call your tool again to get a fresh answer, a fixed key would return the old one. Remember the active key in [task tool state](task-tool-state.md), and drop it once the call has finished:

```ts
// scripts/read_case_status.mts
import * as flo from "flo:runtime";

type ActiveCall = { key: string | null; input: string };

export async function run(input: { case_id: string }) {
  const result = await flo.service.call<{ status: string | null }>({
    service: "case_portal",
    method: "read_status",
    key: await activeKey(input),
    input,
  });
  await flo.task.putToolState<ActiveCall>({
    key: "active_call",
    value: { key: null, input: "" },
  });

  if (result.status !== "succeeded") {
    throw new Error(`Could not read the case: ${result.error?.message ?? result.status}`);
  }
  return result.output;
}

async function activeKey(input: { case_id: string }): Promise<string> {
  const inputJson = JSON.stringify(input);
  const active = await flo.task.getToolState<ActiveCall>({ key: "active_call" });
  if (active?.key && active.input === inputJson) {
    return active.key; // The task resumed: find the same request.
  }

  const key = `status-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await flo.task.putToolState<ActiveCall>({
    key: "active_call",
    value: { key, input: inputJson },
  });
  return key;
}
```

Task tool state expires after an hour by default. Set `ttl_seconds` if a call may wait longer than that.

### Handle The Result

`call(...)` returns failures instead of throwing them:

- `status`: `succeeded`, `failed`, `timeout` or `cancelled`
- `output`: the handler's return value, when `status` is `succeeded`
- `error`: `code` and `message`, otherwise
- `started`: whether the handler started
- `request_id`: missing when the request was not accepted

If `started` is `true` and the call did not succeed, the handler may have done part of its work. Check before repeating anything that changes data.

Common error codes:

| Code | Meaning |
|---|---|
| `script_execution` | The handler threw; its message is in `error.message` |
| `invalid_tool_input` | The input does not match the method tool's `input_schema`; the handler did not run |
| `service_request_timeout` | `timeout_ms` passed, in the queue or during the work |
| `service_handler_timeout` | The handler exceeded its tool's `timeout_ms` |
| `service_request_interrupted` | The service was lost during the request |
| `service_queue_full` | Too many requests are waiting |
| `service_input_too_large`, `service_output_too_large` | The input or output is over the size limit |
| `service_unavailable` | The service or method is not in the active bundle |
| `service_start_failed` | Service startup failed for a loop. Investigate the failure before resuming the loop |
| `loop_service_request_limit` | A loop tried to exceed its per-attempt request limit |

A failed `on_start` fails waiting requests. Ordinary tasks receive the startup error and the next new call can start the service again. Affected loops pause automatically with `service_start_failed`, even if the script handles the failure. This prevents the loop from repeatedly attempting a failed sign-in.

`call(...)` throws when the call itself is wrong, for example an undeclared service, an unknown method or a reused key.

### Limits

- Make one call at a time. Do not wrap calls in `Promise.all`: the first one to suspend ends the script.
- Do not call a service inside `flo.task.step(...)`. The call is already durable under its own key.
- Services are unavailable in synchronous direct calls, which end with `requires_async_task`.
- In an ordinary task, a slow nested call through `flo.callTool(...)` returns `suspended` to the outer script. Call from the outer script to suspend that task. A durable loop propagates the wait automatically.
- By default, an input can be up to 256 KiB and an output up to 512 KiB. For files, upload them with `media_push_base64` in the handler and return the `media_id`.
- Inputs and outputs are stored. Never pass secrets through them; read secrets from the vault in the handler.

## Interrupted Requests

A service can be lost while it handles a request, for example during a restart. `on_interrupt` decides what happens to that request:

- `fail` (default): the caller gets `service_request_interrupted`. The handler runs at most once for that key in the same calling task.
- `retry`: a new service runs the handler once more. Use it only when running twice is safe, such as for reading.

Requests that were still waiting are kept in both cases.

## Test It Locally

The Node preload shim runs handlers in the same process. See [Mocking Services](testing-with-nodejs.md#mocking-services).

For exact signatures, refer to [`flo.d.ts`](https://github.com/FlordaWeave/floagent/blob/main/flo.d.ts).

Next: [Sub Agents](sub-agents.md)
