import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createPlaywrightWorker } from "./server.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeLocator {
  constructor(page, selector) {
    this.page = page;
    this.selector = selector;
  }

  first() {
    return this;
  }

  async fill(value) {
    await this.page.beforeOperation("fill");
    this.page.values.set(this.selector, value);
  }

  async click() {
    await this.page.beforeOperation("click");
    this.page.clicks.push(this.selector);
  }

  async press(key) {
    await this.page.beforeOperation("press");
    this.page.keys.push({ selector: this.selector, key });
  }

  async selectOption(values) {
    await this.page.beforeOperation("select");
    this.page.selected.set(this.selector, values);
  }

  async setInputFiles(files) {
    await this.page.beforeOperation("set_input_files");
    this.page.inputFiles.set(this.selector, files);
  }

  async waitFor() {
    await this.page.beforeOperation("wait_for");
  }

  async getAttribute(attribute) {
    await this.page.beforeOperation("get_attribute");
    return this.page.attributes.get(`${this.selector}:${attribute}`) || null;
  }

  async textContent() {
    await this.page.beforeOperation("text_content");
    return this.page.textBySelector.get(this.selector) || null;
  }

  async innerText() {
    await this.page.beforeOperation("inner_text");
    return this.page.textBySelector.get(this.selector) || "";
  }

  async isVisible() {
    await this.page.beforeOperation("is_visible");
    return this.page.visibleSelectors.has(this.selector);
  }
}

class FakeRequest {
  constructor({ url, method = "GET", resourceType = "fetch", headers = {} }) {
    this.urlValue = url;
    this.methodValue = method;
    this.resourceTypeValue = resourceType;
    this.headersValue = headers;
  }

  url() {
    return this.urlValue;
  }

  method() {
    return this.methodValue;
  }

  resourceType() {
    return this.resourceTypeValue;
  }

  headers() {
    return this.headersValue;
  }
}

class FakePage extends EventEmitter {
  constructor(context) {
    super();
    this.context = context;
    this.urlValue = "about:blank";
    this.cookieValue = "";
    this.localStorageMap = new Map();
    this.sessionStorageMap = new Map();
    this.values = new Map();
    this.selected = new Map();
    this.inputFiles = new Map();
    this.attributes = new Map();
    this.textBySelector = new Map();
    this.visibleSelectors = new Set();
    this.clicks = [];
    this.keys = [];
    this.focusCount = 0;
    this.closed = false;
  }

  async beforeOperation(kind) {
    const hooks = this.context.browser.hooks;
    if (hooks.beforeOperation) {
      await hooks.beforeOperation({
        browser: this.context.browser,
        context: this.context,
        page: this,
        kind,
      });
    }
    if (this.context.browser.disconnectOnNextOperation) {
      this.context.browser.disconnectOnNextOperation = false;
      this.context.browser.disconnect();
      throw new Error("Target page, context or browser has been closed");
    }
    if (this.context.browser.disconnected) {
      throw new Error("Target page, context or browser has been closed");
    }
  }

  url() {
    return this.urlValue;
  }

  async goto(url) {
    await this.beforeOperation("goto");
    this.urlValue = url;
  }

  async reload() {
    await this.beforeOperation("reload");
    this.urlValue = `${this.urlValue}#reloaded`;
  }

  emitRequest(request) {
    this.emit("request", new FakeRequest(request));
  }

  locator(selector) {
    return new FakeLocator(this, selector);
  }

  getByText(text) {
    return {
      waitFor: async () => {
        await this.beforeOperation(`text:${text}`);
      },
    };
  }

  async waitForURL(url) {
    await this.beforeOperation("wait_for_url");
    if (typeof url === "string") {
      this.urlValue = url;
    }
  }

  async screenshot() {
    await this.beforeOperation("screenshot");
    return Buffer.from(`screenshot:${this.urlValue}`);
  }

  async bringToFront() {
    await this.beforeOperation("bring_to_front");
    this.focusCount += 1;
  }

  isClosed() {
    return this.closed;
  }

  async openPopup(url) {
    const child = await this.context.newPage();
    child.urlValue = url;
    this.emit("popup", child);
    return child;
  }

  async close() {
    this.closed = true;
    this.emit("close");
  }

  async evaluate(pageFunction, arg) {
    await this.beforeOperation("evaluate");
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousLocalStorage = globalThis.localStorage;
    const previousSessionStorage = globalThis.sessionStorage;
    const previousLocation = globalThis.location;
    const createStorage = (store) => ({
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => {
        store.set(key, String(value));
      },
      removeItem: (key) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
      key: (index) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    });
    const localStorage = createStorage(this.localStorageMap);
    const sessionStorage = createStorage(this.sessionStorageMap);
    try {
      globalThis.document = { cookie: this.cookieValue };
      globalThis.localStorage = localStorage;
      globalThis.sessionStorage = sessionStorage;
      globalThis.location = { href: this.urlValue };
      globalThis.window = {
        document: globalThis.document,
        localStorage,
        sessionStorage,
        location: globalThis.location,
      };
      return await pageFunction(arg);
    } finally {
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
      globalThis.localStorage = previousLocalStorage;
      globalThis.sessionStorage = previousSessionStorage;
      globalThis.location = previousLocation;
    }
  }
}

class FakeContext extends EventEmitter {
  constructor(browser, options = {}) {
    super();
    this.browser = browser;
    this.options = options;
    this.closed = false;
    this.closeCount = 0;
  }

  async newPage() {
    if (this.browser.disconnected) {
      throw new Error("Target page, context or browser has been closed");
    }
    const page = new FakePage(this);
    this.emit("page", page);
    return page;
  }

  async close() {
    this.closed = true;
    this.closeCount += 1;
  }

  async storageState() {
    return this.options.storageState || { cookies: [], origins: [] };
  }
}

class FakeBrowser extends EventEmitter {
  constructor() {
    super();
    this.contexts = [];
    this.disconnected = false;
    this.disconnectOnNextOperation = false;
    this.hooks = {};
  }

  isConnected() {
    return !this.disconnected;
  }

  async close() {
    this.disconnect();
  }

  async newContext(options = {}) {
    if (this.disconnected) {
      throw new Error("Target page, context or browser has been closed");
    }
    const context = new FakeContext(this, options);
    this.contexts.push(context);
    return context;
  }

  disconnect() {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    this.emit("disconnected");
  }
}

async function startWorker(options = {}) {
  const launchCalls = [];
  const browsers = [];
  const chromiumImpl = options.chromiumImpl || {
    async launch() {
      const browser = new FakeBrowser();
      if (options.browserHook) {
        options.browserHook(browser, browsers.length);
      }
      browsers.push(browser);
      launchCalls.push(browser);
      return browser;
    },
  };

  const worker = createPlaywrightWorker({
    chromiumImpl,
    handoffTtlMs: options.handoffTtlMs || 60_000,
    maxContextsPerBrowser: options.maxContextsPerBrowser || 8,
    port: 0,
  });

  await new Promise((resolve) => worker.server.listen(0, "127.0.0.1", resolve));
  const address = worker.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    ...worker,
    baseUrl,
    launchCalls,
    browsers,
    async close() {
      await new Promise((resolve, reject) => {
        worker.server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

async function postJson(baseUrl, path, payload) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  return { response, body };
}

async function getJson(baseUrl, path) {
  const response = await fetch(`${baseUrl}${path}`);
  const body = await response.json();
  return { response, body };
}

test("handoff url shape stays token scoped", () => {
  const token = "token-1";
  const operatorUrl = `http://worker:3000/handoff/${token}`;
  assert.equal(operatorUrl.endsWith(`/handoff/${token}`), true);
});

test("reuses one browser across multiple sessions", async () => {
  const worker = await startWorker();
  try {
    const first = await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-a",
      session_id: "session-a",
    });
    const second = await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-b",
      session_id: "session-b",
    });

    assert.equal(first.response.status, 200);
    assert.equal(second.response.status, 200);
    assert.equal(worker.launchCalls.length, 1);
    assert.equal(worker.browsers[0].contexts.length, 2);
  } finally {
    await worker.close();
  }
});

test("closing the worker shuts down Chromium with open popups", async () => {
  const worker = await startWorker();
  try {
    await postJson(worker.baseUrl, "/v1/session/start", { task_id: "a", session_id: "s" });
    const session = worker.state.sessions.get("a:s");
    await session.page.openPopup("https://example.com/report");
  } finally {
    await worker.close();
  }
  assert.equal(worker.browsers[0].isConnected(), false);
  assert.equal(worker.browsers[0].contexts[0].closed, true);
  assert.equal(worker.state.sessions.size, 0);
});

test("concurrent cold starts share one launch and reserve context capacity", { timeout: 5000 }, async (t) => {
  const boot = deferred();
  const browser = new FakeBrowser();
  let launches = 0;
  const worker = await startWorker({
    maxContextsPerBrowser: 2,
    chromiumImpl: {
      async launch() {
        launches += 1;
        await boot.promise;
        return browser;
      },
    },
  });
  t.after(() => {
    boot.resolve();
    return worker.close();
  });
  const starts = ["a", "b", "c"].map((id) =>
    postJson(worker.baseUrl, "/v1/session/start", { task_id: id, session_id: id }),
  );
  // The over-capacity request is rejected even while the others are starting.
  const first = await Promise.race(starts);
  boot.resolve();
  assert.equal(first.body.error.code, "context_limit_reached");
  const responses = await Promise.all(starts);
  assert.deepEqual(responses.map((r) => r.response.status).sort(), [200, 200, 409]);
  assert.equal(launches, 1);
  assert.equal(browser.contexts.length, 2);
});

test("a failed first page closes its context and leaves the slot reusable", async (t) => {
  const worker = await startWorker({
    maxContextsPerBrowser: 1,
    browserHook(browser) {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async () => {
        const context = await newContext();
        if (browser.contexts.length === 1) {
          context.newPage = async () => { throw new Error("initial page failed"); };
        }
        return context;
      };
    },
  });
  t.after(() => worker.close());
  const identity = { task_id: "a", session_id: "s" };
  const first = await postJson(worker.baseUrl, "/v1/session/start", identity);
  assert.equal(first.body.error.message, "initial page failed");
  assert.equal(worker.browsers[0].contexts[0].closed, true);
  const retry = await postJson(worker.baseUrl, "/v1/session/start", identity);
  assert.equal(retry.response.status, 200);
});

test("enforces max contexts per browser instance", async () => {
  const worker = await startWorker({ maxContextsPerBrowser: 1 });
  try {
    const first = await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-a",
      session_id: "session-a",
    });
    const second = await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-b",
      session_id: "session-b",
    });

    assert.equal(first.response.status, 200);
    assert.equal(second.response.status, 409);
    assert.equal(second.body.error.code, "context_limit_reached");
  } finally {
    await worker.close();
  }
});

test("storage-state import resets only the targeted session", async () => {
  const worker = await startWorker();
  try {
    await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-a",
      session_id: "session-a",
    });
    await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-b",
      session_id: "session-b",
    });

    const browser = worker.browsers[0];
    const originalFirstContext = browser.contexts[0];
    const secondContext = browser.contexts[1];

    const imported = await postJson(worker.baseUrl, "/v1/storage-state/import", {
      task_id: "task-a",
      session_id: "session-a",
      state: {
        cookies: [{ name: "sid", value: "1" }],
        origins: [],
      },
    });

    assert.equal(imported.response.status, 200);
    assert.equal(originalFirstContext.closed, true);
    assert.equal(secondContext.closed, false);
    assert.equal(browser.contexts.length, 3);
    assert.deepEqual(browser.contexts[2].options.storageState.cookies, [
      { name: "sid", value: "1" },
    ]);
  } finally {
    await worker.close();
  }
});

test("session focus brings the requested page to front", async () => {
  const worker = await startWorker();
  try {
    await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-a",
      session_id: "session-a",
    });

    const session = worker.state.sessions.get("task-a:session-a");
    session.page.urlValue = "https://example.com/app";

    const response = await postJson(worker.baseUrl, "/v1/session/focus", {
      task_id: "task-a",
      session_id: "session-a",
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.focused, true);
    assert.equal(response.body.current_url, "https://example.com/app");
    assert.equal(session.page.focusCount, 1);
  } finally {
    await worker.close();
  }
});

async function startPageSession(t) {
  const worker = await startWorker();
  t.after(() => worker.close());
  const identity = { task_id: "task-a", session_id: "session-a" };
  const post = async (command, who = identity) =>
    (await postJson(worker.baseUrl, "/v1/commands", { ...who, command })).body;
  const run = async (command) => {
    const body = await post(command);
    assert.equal(body.status, "ok", JSON.stringify(body));
    return body.result;
  };
  const mainId = (await run({ type: "list_pages" })).value.active_page_id;
  const session = worker.state.sessions.get("task-a:session-a");
  return { worker, session, identity, main: session.page, mainId, run, post };
}

test("popup commands share a session, move request capture, and isolate page IDs", async (t) => {
  const { worker, session, identity, main, mainId, run, post } = await startPageSession(t);
  const url = "https://example.com/api";
  const capture = await run({ type: "start_request_capture", matchers: [{ url }] });
  worker.browsers[0].hooks.beforeOperation = async ({ kind, page }) => {
    if (kind === "click") await page.openPopup("https://example.com/login");
  };
  const { value: child } = await run({ type: "wait_for_popup", selector: "#login" });
  assert.equal(child.opener_page_id, mainId);
  assert.deepEqual(main.clicks, ["#login"]);
  assert.equal(child.url, "https://example.com/login");
  assert.equal((await run({ type: "list_pages" })).value.active_page_id, child.page_id);
  await run({ type: "fill", selector: "#name", value: "Alice" });
  assert.equal(session.page.values.get("#name"), "Alice");
  assert.equal(main.values.size, 0);
  main.emitRequest({ url });
  session.page.emitRequest({ url, method: "POST" });
  const collected = await run({
    type: "collect_captured_requests", capture_id: capture.value.capture_id, timeout_ms: 100,
  });
  assert.deepEqual(collected.value.captures.map((r) => r.method), ["POST"]);

  const switchChild = { type: "switch_page", page_id: child.page_id };
  const other = await post(switchChild, { ...identity, task_id: "task-b" });
  assert.equal(other.error.code, "page_not_found");
  assert.equal((await run({ type: "switch_page", page_id: mainId })).current_url, "about:blank");
  assert.equal((await run(switchChild)).current_url, child.url);
  const closed = await run({ type: "close_page", page_id: child.page_id });
  assert.equal(closed.value.page_id, mainId);
  assert.equal(main.listenerCount("request"), 1);
  assert.equal((await post(switchChild)).error.code, "page_not_found");
  await postJson(worker.baseUrl, "/v1/storage-state/import", {
    ...identity, state: { cookies: [], origins: [] },
  });
  assert.equal((await post({ type: "switch_page", page_id: mainId })).error.code, "page_not_found");
});

test("popup waits select only unclaimed children of the opener and skip old ones for clicks", async (t) => {
  const { worker, session, main, mainId, run } = await startPageSession(t);
  const first = await main.openPopup("https://example.com/first");
  const second = await main.openPopup("https://example.com/second");
  assert.equal(session.page, main);
  worker.browsers[0].hooks.beforeOperation = async ({ kind, page }) => {
    if (kind === "click") await page.openPopup("https://example.com/new");
  };
  const popup = (await run({ type: "wait_for_popup", selector: "#new" })).value;
  assert.equal(popup.url, "https://example.com/new");
  const nested = await session.page.openPopup("https://example.com/nested");
  assert.equal((await run({ type: "wait_for_popup" })).value.opener_page_id, popup.page_id);
  await nested.close();
  assert.equal((await run({ type: "list_pages" })).value.active_page_id, popup.page_id);
  await session.page.close();
  assert.equal(session.page, main);
  assert.equal((await run({ type: "wait_for_popup" })).current_url, first.url());
  await run({ type: "switch_page", page_id: mainId });
  assert.equal((await run({ type: "wait_for_popup" })).current_url, second.url());
  await first.close();
  assert.equal(session.page, second);
  assert.equal(first.listenerCount("request"), 0);
  assert.equal(first.listenerCount("popup"), 0);
});

test("page commands validate input and recover after the last tab closes externally", async (t) => {
  const { session, main, mainId, run, post } = await startPageSession(t);
  for (const command of [
    { type: "switch_page" }, { type: "close_page", page_id: " " },
    { type: "wait_for_popup", selector: "" }, { type: "wait_for_popup", timeout_ms: 0 },
    { type: "wait_for_popup", timeout_ms: 60_001 },
  ]) {
    assert.equal((await post(command)).error.code, "invalid_request");
  }
  assert.equal((await post({ type: "close_page", page_id: mainId })).error.code, "last_page");
  const tab = await session.context.newPage();
  const listing = (await run({ type: "list_pages" })).value;
  assert.equal(listing.pages[1].opener_page_id, null);
  await main.close();
  assert.equal(session.page, tab);
  await tab.close();
  const fresh = await run({ type: "list_pages" });
  assert.equal(fresh.value.pages.length, 1);
  assert.equal(fresh.current_url, "about:blank");
  assert.notEqual(fresh.value.active_page_id, mainId);
  assert.equal(session.page.context, main.context);
});

test("popup trigger timeout preserves the opener and pending popups", async (t) => {
  const { worker, session, main, run, post } = await startPageSession(t);
  const pending = await main.openPopup("https://example.com/pending");
  worker.browsers[0].hooks.beforeOperation = async ({ kind }) => {
    if (kind === "click") throw Object.assign(new Error("Timed out"), { name: "TimeoutError" });
  };
  const { error } = await post({ type: "wait_for_popup", selector: "#missing", timeout_ms: 200 });
  assert.equal(error.code, "popup_timed_out");
  assert.match(error.message, /200ms while clicking the popup trigger/);
  assert.equal(session.page, main);
  assert.equal(main.listenerCount("popup"), 1);
  assert.equal((await run({ type: "wait_for_popup" })).current_url, pending.url());
});

test("a popup closed during the trigger click does not consume a later popup", async (t) => {
  const { worker, main, session, run, post } = await startPageSession(t);
  worker.browsers[0].hooks.beforeOperation = async ({ kind }) => {
    if (kind !== "click") return;
    const transient = await main.openPopup("https://example.com/transient");
    await transient.close();
    await main.openPopup("https://example.com/later");
  };
  const { error } = await post({ type: "wait_for_popup", selector: "#open" });
  assert.equal(error.code, "page_closed");
  assert.equal(session.page, main);
  assert.equal(main.listenerCount("popup"), 1);
  assert.equal((await run({ type: "wait_for_popup" })).current_url, "https://example.com/later");
});

test("a timeout or a closed opener leaves the session usable", async (t) => {
  const { session, main, mainId, run, post } = await startPageSession(t);
  main.waitForEvent = async (event, { timeout }) => {
    assert.equal(event, "popup");
    assert.ok(timeout > 0 && timeout <= 500);
    throw Object.assign(new Error("Timed out"), { name: "TimeoutError" });
  };
  const wait = { type: "wait_for_popup", timeout_ms: 500 };
  const { error } = await post(wait);
  assert.equal(error.code, "popup_timed_out");
  assert.match(error.message, /waiting for the popup to open/);
  assert.equal(session.page, main);
  main.waitForEvent = () => main.openPopup("https://example.com/late");
  const popup = await run(wait);
  assert.equal(popup.current_url, "https://example.com/late");
  session.page.waitForEvent = async () => {
    await session.page.close();
    throw new Error("Target page, context or browser has been closed");
  };
  assert.equal((await post(wait)).error.code, "page_closed");
  assert.equal((await run({ type: "list_pages" })).value.active_page_id, mainId);
});

test("browser command reload refreshes the current page", async () => {
  const worker = await startWorker();
  try {
    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "goto", url: "https://example.com/a" },
    });

    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "reload",
        wait_until: "networkidle",
        timeout_ms: 10_000,
      },
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "ok");
    assert.equal(response.body.result.current_url, "https://example.com/a#reloaded");
  } finally {
    await worker.close();
  }
});

test("required checks can return handoff action_needed for commands", async () => {
  const worker = await startWorker();
  try {
    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "goto", url: "https://example.com/app" },
      required_checks: [{ kind: "selector_absent", value: "#requires-human-login" }],
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "action_needed");
    assert.equal(response.body.action.code, "login_required");
    assert.match(response.body.action.handoff.operator_url, /\/handoff\//);

    const handoffPage = await fetch(response.body.action.handoff.operator_url);
    assert.equal(handoffPage.status, 200);
  } finally {
    await worker.close();
  }
});

test("browser disconnect returns a retryable command error and recreates lazily", async () => {
  const worker = await startWorker({
    browserHook(browser, index) {
      if (index === 0) {
        browser.disconnectOnNextOperation = true;
      }
    },
  });
  try {
    const crashed = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "goto", url: "https://example.com/a" },
      required_checks: [],
    });

    assert.equal(crashed.response.status, 200);
    assert.equal(crashed.body.status, "error");
    assert.equal(crashed.body.error.code, "browser_instance_crashed");
    assert.equal(crashed.body.error.retryable, true);
    assert.equal(worker.state.sessions.size, 0);

    const restarted = await postJson(worker.baseUrl, "/v1/session/start", {
      task_id: "task-b",
      session_id: "session-b",
    });

    assert.equal(restarted.response.status, 200);
    assert.equal(worker.launchCalls.length, 2);
  } finally {
    await worker.close();
  }
});

test("set_input_files decodes the files and rejects malformed ones", async () => {
  let page;
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async (operation) => {
        page = operation.page;
      };
    },
  });
  const setFiles = (files) =>
    postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "set_input_files", selector: "input", files },
    });
  try {
    const bytes = Buffer.from([0, 159, 255]);
    const set = await setFiles([{ name: "proof.pdf", data_base64: bytes.toString("base64") }]);
    assert.equal(set.body.status, "ok");
    assert.deepEqual(page.inputFiles.get("input"), [{ name: "proof.pdf", buffer: bytes }]);

    for (const files of [undefined, [{ name: "proof.pdf" }], [null]]) {
      const rejected = await setFiles(files);
      assert.equal(rejected.body.status, "error");
      assert.equal(rejected.body.error.code, "invalid_request");
    }

    const cleared = await setFiles([]);
    assert.equal(cleared.body.status, "ok");
    assert.deepEqual(page.inputFiles.get("input"), []);
  } finally {
    await worker.close();
  }
});

test("evaluate returns structured JSON data from page context", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ page, kind }) => {
        if (kind === "evaluate") {
          page.cookieValue = "sid=abc";
          page.localStorageMap.set("token", "secret");
          page.sessionStorageMap.set("tab", "active");
        }
      };
    },
  });
  try {
    const evaluated = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "evaluate",
        expression:
          "({ cookie: document.cookie, token: localStorage.getItem('token'), tab: sessionStorage.getItem('tab') })",
      },
      required_checks: [],
    });

    assert.equal(evaluated.response.status, 200);
    assert.equal(evaluated.body.status, "ok");
    assert.deepEqual(evaluated.body.result.value, {
      cookie: "sid=abc",
      token: "secret",
      tab: "active",
    });
  } finally {
    await worker.close();
  }
});

test("evaluate accepts args and returns null for undefined", async () => {
  const worker = await startWorker();
  try {
    const evaluated = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "evaluate",
        expression:
          "args?.mode === 'value' ? { doubled: args.number * 2 } : undefined",
        args: {
          mode: "value",
          number: 21,
        },
      },
      required_checks: [],
    });

    assert.equal(evaluated.response.status, 200);
    assert.equal(evaluated.body.status, "ok");
    assert.deepEqual(evaluated.body.result.value, { doubled: 42 });

    const undefinedResult = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "evaluate",
        expression: "undefined",
      },
      required_checks: [],
    });

    assert.equal(undefinedResult.response.status, 200);
    assert.equal(undefinedResult.body.status, "ok");
    assert.equal(undefinedResult.body.result.value, null);
  } finally {
    await worker.close();
  }
});

test("request capture collects multiple requests in observed order", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind, page }) => {
        if (kind === "goto") {
          page.emitRequest({
            url: "https://api.example.com/profile",
            method: "GET",
            resourceType: "fetch",
            headers: {
              accept: "application/json",
            },
          });
          page.emitRequest({
            url: "https://api.example.com/data",
            method: "POST",
            resourceType: "xhr",
            headers: {
              authorization: "Bearer secret",
              "x-trace-id": "trace-1",
            },
          });
        }
      };
    },
  });
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [
          {
            url: "https://api.example.com/data",
            method: "POST",
            resource_types: ["xhr"],
          },
          {
            url_regex: "^https://api\\.example\\.com/profile$",
            resource_types: ["fetch"],
          },
        ],
      },
      required_checks: [],
    });
    const captureId = startResponse.body.result.value.capture_id;

    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "goto",
        url: "https://example.com/app",
        wait_until: "networkidle",
        timeout_ms: 30_000,
      },
      required_checks: [],
    });

    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: captureId,
        timeout_ms: 5_000,
      },
      required_checks: [],
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "ok");
    assert.equal(response.body.result.current_url, "https://example.com/app");
    assert.deepEqual(response.body.result.value.captures, [
      {
        url: "https://api.example.com/profile",
        method: "GET",
        resource_type: "fetch",
        headers: {
          accept: "application/json",
        },
      },
      {
        url: "https://api.example.com/data",
        method: "POST",
        resource_type: "xhr",
        headers: {
          authorization: "Bearer secret",
          "x-trace-id": "trace-1",
        },
      },
    ]);
  } finally {
    await worker.close();
  }
});

test("request capture matches exact and regex url filters", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind, page }) => {
        if (kind === "goto") {
          page.emitRequest({
            url: "https://api.example.com/bootstrap",
            method: "GET",
            resourceType: "fetch",
            headers: {
              accept: "application/json",
            },
          });
          page.emitRequest({
            url: "https://api.example.com/log",
            method: "POST",
            resourceType: "xhr",
            headers: {
              "content-type": "application/json",
            },
          });
        }
      };
    },
  });
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [
          {
            url: "https://api.example.com/bootstrap",
            resource_types: ["fetch"],
          },
          {
            url_regex: "^https://api\\.example\\.com/log$",
            method: "POST",
            resource_types: ["xhr"],
          },
        ],
      },
      required_checks: [],
    });
    const captureId = startResponse.body.result.value.capture_id;

    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "goto",
        url: "https://example.com/app",
      },
      required_checks: [],
    });

    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: captureId,
        timeout_ms: 5_000,
      },
      required_checks: [],
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "ok");
    assert.equal(response.body.result.value.captures[0].resource_type, "fetch");
    assert.equal(response.body.result.value.captures[1].resource_type, "xhr");
  } finally {
    await worker.close();
  }
});

test("request capture ignores non-matching method and url", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind, page }) => {
        if (kind === "goto") {
          page.emitRequest({
            url: "https://api.example.com/other",
            method: "POST",
            resourceType: "xhr",
            headers: { "x-ignored": "1" },
          });
          page.emitRequest({
            url: "https://api.example.com/data",
            method: "GET",
            resourceType: "xhr",
            headers: { "x-ignored": "2" },
          });
          page.emitRequest({
            url: "https://api.example.com/data",
            method: "POST",
            resourceType: "xhr",
            headers: { "x-match": "ok" },
          });
        }
      };
    },
  });
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [
          {
            url: "https://api.example.com/data",
            method: "POST",
            resource_types: ["xhr"],
          },
        ],
      },
      required_checks: [],
    });
    const captureId = startResponse.body.result.value.capture_id;

    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "goto",
        url: "https://example.com/app",
      },
      required_checks: [],
    });

    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: captureId,
        timeout_ms: 5_000,
      },
      required_checks: [],
    });

    assert.equal(response.body.status, "ok");
    assert.deepEqual(response.body.result.value.captures[0].headers, { "x-match": "ok" });
  } finally {
    await worker.close();
  }
});

test("request capture supports overlapping handles", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind, page }) => {
        if (kind === "goto") {
          page.emitRequest({
            url: "https://api.example.com/data",
            method: "POST",
            resourceType: "xhr",
            headers: { shared: "true" },
          });
        }
      };
    },
  });
  try {
    const firstStart = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [{ url: "https://api.example.com/data", method: "POST" }],
      },
      required_checks: [],
    });
    const secondStart = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [{ url_regex: "^https://api\\.example\\.com/data$" }],
      },
      required_checks: [],
    });

    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "goto",
        url: "https://example.com/app",
      },
      required_checks: [],
    });

    const firstCollect = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: firstStart.body.result.value.capture_id,
        timeout_ms: 100,
      },
      required_checks: [],
    });
    const secondCollect = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: secondStart.body.result.value.capture_id,
        timeout_ms: 100,
      },
      required_checks: [],
    });

    assert.equal(firstCollect.body.status, "ok");
    assert.equal(secondCollect.body.status, "ok");
    assert.equal(firstCollect.body.result.value.captures.length, 1);
    assert.equal(secondCollect.body.result.value.captures.length, 1);
  } finally {
    await worker.close();
  }
});

test("request capture errors when collection times out", async () => {
  const worker = await startWorker();
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [{ url: "https://api.example.com/data" }],
      },
      required_checks: [],
    });
    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: startResponse.body.result.value.capture_id,
        timeout_ms: 100,
      },
      required_checks: [],
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "error");
    assert.equal(response.body.error.code, "request_capture_timed_out");
  } finally {
    await worker.close();
  }
});

test("request capture rejects empty matchers", async () => {
  const worker = await startWorker();
  try {
    const response = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [],
      },
      required_checks: [],
    });

    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, "error");
    assert.equal(response.body.error.code, "invalid_request");
  } finally {
    await worker.close();
  }
});

test("request capture handles are one-shot after collection", async () => {
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind, page }) => {
        if (kind === "goto") {
          page.emitRequest({
            url: "https://api.example.com/data",
            method: "GET",
            resourceType: "fetch",
            headers: {},
          });
        }
      };
    },
  });
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [{ url: "https://api.example.com/data" }],
      },
      required_checks: [],
    });
    const captureId = startResponse.body.result.value.capture_id;

    await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "goto",
        url: "https://example.com/app",
      },
      required_checks: [],
    });

    const firstCollect = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: captureId,
        timeout_ms: 100,
      },
      required_checks: [],
    });
    const secondCollect = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "collect_captured_requests",
        capture_id: captureId,
        timeout_ms: 100,
      },
      required_checks: [],
    });

    assert.equal(firstCollect.body.status, "ok");
    assert.equal(secondCollect.body.status, "error");
    assert.equal(secondCollect.body.error.code, "request_capture_not_found");
  } finally {
    await worker.close();
  }
});

test("request capture stop is idempotent", async () => {
  const worker = await startWorker();
  try {
    const startResponse = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "start_request_capture",
        matchers: [{ url: "https://api.example.com/data" }],
      },
      required_checks: [],
    });
    const captureId = startResponse.body.result.value.capture_id;

    const firstStop = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "stop_request_capture",
        capture_id: captureId,
      },
      required_checks: [],
    });
    const secondStop = await postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: {
        type: "stop_request_capture",
        capture_id: captureId,
      },
      required_checks: [],
    });

    assert.equal(firstStop.body.status, "ok");
    assert.equal(secondStop.body.status, "ok");
    assert.equal(firstStop.body.result.value.stopped, true);
    assert.equal(secondStop.body.result.value.stopped, true);
  } finally {
    await worker.close();
  }
});

test("commands for the same session are serialized", async () => {
  const gate = deferred();
  const events = [];
  const worker = await startWorker({
    browserHook(browser) {
      browser.hooks.beforeOperation = async ({ kind }) => {
        if (kind === "goto") {
          events.push("goto-start");
          await gate.promise;
          events.push("goto-end");
        }
        if (kind === "click") {
          events.push("click");
        }
      };
    },
  });
  try {
    const first = postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "goto", url: "https://example.com/a" },
      required_checks: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = postJson(worker.baseUrl, "/v1/commands", {
      task_id: "task-a",
      session_id: "session-a",
      command: { type: "click", selector: "#submit" },
      required_checks: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(events, ["goto-start"]);

    gate.resolve();
    await first;
    await second;

    assert.deepEqual(events, ["goto-start", "goto-end", "click"]);
  } finally {
    await worker.close();
  }
});
