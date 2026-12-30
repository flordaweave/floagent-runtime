import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";

const base = process.env.WORKER_BASE_URL;
assert.ok(base, "WORKER_BASE_URL is required");
for (let attempt = 0; ; attempt += 1) {
  try {
    const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) });
    assert.ok(response.ok);
    break;
  } catch (error) {
    if (attempt >= 59) throw error;
    await setTimeout(1000);
  }
}

const identity = { task_id: "image-smoke", session_id: "image-smoke" };
async function post(path, extra = {}) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...identity, ...extra }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await response.json();
  assert.ok(response.ok, JSON.stringify(body));
  return body;
}

async function run(command) {
  const body = await post("/v1/commands", { command });
  assert.equal(body.status, "ok", JSON.stringify(body));
  return body.result;
}

async function checkPopups() {
  const main = (await run({ type: "list_pages" })).value.active_page_id;
  const missing = await post("/v1/commands", {
    command: { type: "wait_for_popup", selector: "#missing", timeout_ms: 200 },
  });
  assert.equal(missing.error.code, "popup_timed_out");
  assert.match(missing.error.message, /clicking the popup trigger/);
  await run({
    type: "evaluate",
    expression: `(() => {
      const button = document.body.appendChild(document.createElement("button"));
      button.id = "open";
      button.textContent = "Open";
      button.onclick = () => {
        const child = window.open("about:blank", "_blank");
        child.document.body.innerHTML = '<input id="name">';
      };
      const link = document.body.appendChild(document.createElement("a"));
      link.href = "about:blank";
      link.target = "_blank";
      link.textContent = "New tab";
    })()`,
  });
  const popup = (await run({ type: "wait_for_popup", selector: "#open", timeout_ms: 5000 })).value;
  assert.equal(popup.opener_page_id, main);
  await run({ type: "fill", selector: "#name", value: "Alice" });
  assert.equal((await run({ type: "evaluate", expression: 'document.querySelector("#name").value' })).value, "Alice");
  await run({ type: "switch_page", page_id: main });
  await run({ type: "click", selector: "a" });
  assert.equal((await run({ type: "list_pages" })).value.active_page_id, main);
  const tab = (await run({ type: "wait_for_popup", timeout_ms: 5000 })).value;
  assert.equal(tab.opener_page_id, main);
  assert.notEqual(tab.page_id, popup.page_id);
  assert.equal((await run({ type: "close_page", page_id: popup.page_id })).value.page_id, tab.page_id);
  assert.equal((await run({ type: "close_page", page_id: tab.page_id })).value.page_id, main);
  assert.equal((await run({ type: "list_pages" })).value.pages.length, 1);
}

// The pool can assign several sessions as soon as /healthz starts responding,
// while the worker is still importing Playwright or starting its display.
const sibling = { task_id: "image-smoke-other", session_id: "image-smoke-other" };
try {
  await Promise.all([post("/v1/session/start"), post("/v1/session/start", sibling)]);
  const result = await post("/v1/commands", {
    command: { type: "evaluate", expression: "1 + 2" },
  });
  assert.equal(result.status, "ok");
  assert.equal(result.result.value, 3);
  const screenshot = await post("/v1/commands", { command: { type: "screenshot" } });
  assert.ok(screenshot.result.screenshot_base64.length > 100);
  await post("/v1/commands", {
    command: {
      type: "evaluate",
      expression: `(() => {
        const host = document.body.appendChild(document.createElement("div"));
        host.attachShadow({ mode: "open" }).innerHTML = '<input type="file" multiple>';
        window.uploadInput = host.shadowRoot.querySelector("input");
      })()`,
    },
  });
  const upload = await post("/v1/commands", {
    command: {
      type: "set_input_files",
      selector: 'input[type="file"]',
      files: [{ name: "proof.pdf", data_base64: Buffer.from("hello").toString("base64") }],
    },
  });
  assert.equal(upload.status, "ok", JSON.stringify(upload));
  const selected = await post("/v1/commands", {
    command: {
      type: "evaluate",
      expression:
        "Promise.all([...window.uploadInput.files].map(async (f) => [f.name, f.type, await f.text()]))",
    },
  });
  assert.deepEqual(selected.result.value, [["proof.pdf", "application/pdf", "hello"]]);
  await checkPopups();
  const exported = await post("/v1/storage-state/export");
  assert.ok(Array.isArray(exported.state.cookies));
  await post("/v1/storage-state/import", { state: exported.state });
  console.log("Worker image smoke test passed: Chromium, screenshot, file input, popups, and storage-state roundtrip.");
} finally {
  await Promise.all([post("/v1/session/stop"), post("/v1/session/stop", sibling)]);
}
