# Durable Loops

Use a durable loop when a script should finish one pass, wait, then run again. Each pass gets a fresh task and session. The loop keeps a small JSON **checkpoint** between passes. Use a schedule when the work should start at fixed times on a calendar.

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

Loops cannot suspend, wait for a user, start durable children, use named steps or call task services. These restrictions include nested scripts and subagents. A blocked operation pauses the loop even if the script catches the error. An invalid returned decision also pauses the loop.

## Check a pass locally

Save the counter's script body in `counter.mts` and append `export const __flo_main__ = run;`. Supply a loop context to the [Node.js preload shim](testing-with-nodejs.md).

```bash
FLO_TASK_CONTEXT_JSON='{"trigger":{"kind":"loop"},"_flo_loop":{"loop_id":"demo","iteration_id":"demo:2","attempt":1,"checkpoint":{"count":1},"default_delay_seconds":5}}' \
  node --import=./flo_hooks.mts counter.mts
```

The result should have `action: "continue"` and `checkpoint: { count: 2 }`. This checks a single decision. The shim does not schedule another pass or run a model-backed subagent.
