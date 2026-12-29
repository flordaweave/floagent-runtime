# Durable Loops

Use a durable loop when a script should finish one pass, wait, then run again. Each attempt gets a fresh task and session. A service wait resumes the same attempt. The loop keeps a small JSON **checkpoint** between passes. Use a schedule when the work should start at fixed times on a calendar.

## Try a loop

Publish this script tool as `counter.tool.yaml`. In **Loops**, select **Create loop**, choose `loop_counter`, leave both JSON fields at `{}`, and set the default delay to 5 seconds. Loop dispatch is enabled by default. Operators can disable it during maintenance.

```yaml
name: loop_counter
description: Finish after three passes
direct_call: true
input_schema:
  type: object
execution:
  type: script
  entrypoint: run
  script: |
    import * as flo from "flo:runtime";

    export async function run() {
      const { checkpoint } = await flo.loop.getContext<{ count?: number }>();
      const count = (checkpoint.count ?? 0) + 1;
      if (count === 3) return flo.loop.finish();
      return flo.loop.continueAfter({
        checkpoint: { count },
        changed: false,
      });
    }
```

The first run is due immediately. The second and third start at least five seconds after the previous pass finishes. The first two passes advance the checkpoint without keeping long-lived task history. The final pass stops the loop. No model call is needed.

## Return a decision

Call `await flo.loop.getContext<T>()` inside a loop script. The optional type parameter describes the checkpoint. Calling it outside a loop raises an error.

| Field | Meaning |
| --- | --- |
| `loop_id` | Stable identifier for this loop |
| `iteration_id` | Stable through a retry or restart, changes after success |
| `attempt` | Starts at 1 for each iteration, increases on a retry |
| `checkpoint` | Initial JSON value or the last successful continuation |
| `default_delay_seconds` | Delay used when the decision omits `seconds` |

The outer script must return exactly one decision. Calling a helper alone has no effect.

- `return flo.loop.continueAfter({ checkpoint, changed, seconds })` replaces the checkpoint and requests another pass. Omit `seconds` for the default or supply a whole number from 1 through 31,536,000. Actual wake time depends on worker availability.
- Use `changed: false` for an empty poll. It still advances the checkpoint and increments the success count. Its task details expire promptly. Use `changed: true` to keep a recent run for inspection, subject to retention limits.
- `return flo.loop.finish()` ends the loop permanently.

Tool input stays the same across passes. Input and checkpoint each have a 64 KiB serialized JSON limit. Keep a cursor or item identifier in the checkpoint. Store large results elsewhere. Keep credentials in the [vault](vault.md). Task-scoped and session-scoped state do not carry over.

## Call a service

The loop script can use [`flo.service.call(...)`](services.md) directly or through a tool invoked with `flo.callTool(...)`. Declare `uses_services` on the tool that makes the call. If a private helper makes the call, list that helper in the outer tool's [`script_tools`](nested-tool-calls.md) and declare `uses_services` on the helper. This example uses the `case_portal` service from the [service guide](services.md#declare-the-service).

```yaml
name: watch_case
description: Poll a case until it closes
direct_call: true
uses_services: [case_portal]
input_schema:
  type: object
  properties:
    case_id: { type: string }
  required: [case_id]
execution:
  type: script
  entrypoint: run
  script: |
    import * as flo from "flo:runtime";

    export async function run(input: { case_id: string }) {
      const { checkpoint } = await flo.loop.getContext<{ status?: string | null }>();
      const result = await flo.service.call<{ status: string | null }>({
        service: "case_portal",
        method: "read_status",
        key: "read-status",
        input: { case_id: input.case_id },
      });
      if (result.status !== "succeeded" || !result.output) {
        throw new Error(result.error?.message ?? result.status);
      }
      const { status } = result.output;
      if (status === "closed") return flo.loop.finish();
      return flo.loop.continueAfter({
        checkpoint: { status },
        changed: status !== checkpoint.status,
      });
    }
```

Start `watch_case` with input `{"case_id":"C-100"}` and checkpoint `{}`. A fast result returns inline. For a slow call, **Waiting for service** appears in the run details. When the result arrives, the script starts again from the top with the same task, `iteration_id`, `attempt` and checkpoint. The same key returns the stored result. The next delay starts after the script returns its decision.

- **Call the service before costly work.** Code before a wait can run again, including subagent calls and external writes. Task tool state survives a wait. It expires with its TTL or the task and does not transfer to a new attempt.
- **Await one call at a time.** Use a stable key and identical service, method and input on replay. Each attempt allows up to 16 distinct accepted keys across all services. Replaying a key costs no additional slot. A new key on every replay can keep the script from reaching its decision.
- **Make writes safe across retries.** Throwing on a method failure or timeout retries the iteration in a new task. Even `on_interrupt: fail` only protects a key within one attempt. Pass `iteration_id` and an item ID to a writing method and have the handler deduplicate that operation.
- **Check the error before resuming.** Exceeding the limit pauses the loop with `loop_service_request_limit`. A failed `on_start` pauses it with `service_start_failed` to avoid repeatedly attempting a sign-in. Catching the wait or returning a decision cannot override these outcomes.

Pausing the loop lets a waiting attempt finish. Cancelling it drops queued work. A handler already running can still have external effects.

## Call a subagent only when work arrives

This example uses application helpers `fetchNewOrders` and `saveReviewOnce`. The latter must deduplicate writes using the supplied key. Fetch a repeatable page for a given cursor, or deduplicate each item by its own stable identifier.

```ts
import * as flo from "flo:runtime";

export async function run() {
  const { checkpoint, iteration_id } =
    await flo.loop.getContext<{ cursor?: string }>();
  const page = await fetchNewOrders(checkpoint.cursor);

  if (page.orders.length > 0) {
    const review = await flo.task.runSubagent({
      worker_kind: "verifier",
      title: "Review new orders",
      objective: "Flag orders that need manual review.",
      input: { orders: page.orders },
    });
    if (review.status !== "completed") {
      throw new Error("Order review did not complete");
    }
    await saveReviewOnce(iteration_id, review.output);
  }

  return flo.loop.continueAfter({
    checkpoint: { cursor: page.nextCursor },
    changed: page.orders.length > 0,
    seconds: 5,
  });
}
```

Await [in-process subagents](sub-agents.md) within the script's `timeout_ms`. The deadline includes nested tools and model calls. An interrupted pass can run again, including a repeated model call or external write. Throw on a failed review to retry from the previous checkpoint. A retry keeps `iteration_id`. A worker restart can also replay the same attempt.

Subagents in a loop cannot call services or suspend. The only supported wait is the loop task's own service call. Waiting for a user, waiting on dependencies, starting durable children and using named steps remain unavailable throughout the loop, including nested scripts. A blocked operation or invalid decision pauses the loop even if the script catches the error.

## Check a pass locally

Save the counter's script body in `counter.mts` and append `export const __flo_main__ = run;`. Supply a loop context to the [Node.js preload shim](testing-with-nodejs.md).

```bash
FLO_TASK_CONTEXT_JSON='{"trigger":{"kind":"loop"},"_flo_loop":{"loop_id":"demo","iteration_id":"demo:2","attempt":1,"checkpoint":{"count":1},"default_delay_seconds":5}}' \
  node --import=./flo_hooks.mts counter.mts
```

The result should have `action: "continue"` and `checkpoint: { count: 2 }`. This checks a single decision. The shim supports [mock services](testing-with-nodejs.md#mocking-services) and waits for them inline. It does not simulate suspension, schedule another pass or run a model-backed subagent.
