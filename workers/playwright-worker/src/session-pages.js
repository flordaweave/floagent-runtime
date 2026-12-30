import { randomUUID } from "node:crypto";
import { WorkerError } from "./worker-error.js";

function pageInfo(entry) {
  return {
    page_id: entry.id,
    opener_page_id: entry.openerId,
    url: entry.page.url(),
  };
}

// One per browser context. Commands are serialized, but pages can open and
// close at any time, including while a click is still in progress.
export class SessionPages {
  #entries = new Map();
  #active = null;
  #onRequest;

  constructor(context, firstPage, onRequest) {
    this.#onRequest = onRequest;
    this.#track(firstPage);
    context.on("page", (page) => this.#track(page));
  }

  get current() {
    return this.#active?.page;
  }

  #track(page) {
    if (page.isClosed()) return;
    if (this.#entries.has(page)) return this.#entries.get(page);
    const entry = { id: randomUUID(), page, openerId: null, pending: false };
    this.#entries.set(page, entry);
    if (!this.#active) this.#select(entry);

    const onPopup = (popup) => {
      const child = this.#track(popup);
      if (!child) return;
      child.openerId = entry.id;
      child.pending = true;
    };
    page.on("popup", onPopup);
    page.once("close", () => {
      page.off("popup", onPopup);
      this.#entries.delete(page);
      for (const child of this.#entries.values()) {
        if (child.openerId === entry.id) child.openerId = null;
      }
      if (this.#active === entry) {
        this.#select(this.#find(entry.openerId) ?? this.#entries.values().next().value);
      }
    });
    return entry;
  }

  #select(entry) {
    this.current?.off("request", this.#onRequest);
    this.#active = entry;
    if (entry) {
      entry.pending = false;
      entry.page.on("request", this.#onRequest);
    }
  }

  #find(id) {
    for (const entry of this.#entries.values()) {
      if (entry.id === id) return entry;
    }
  }

  #requirePage(id) {
    if (typeof id !== "string" || !id.trim()) {
      throw new WorkerError("invalid_request", "A non-empty page_id is required", { statusCode: 400 });
    }
    const entry = this.#find(id);
    if (!entry) {
      throw new WorkerError("page_not_found", "Page is closed or belongs to another session", { statusCode: 404 });
    }
    return entry;
  }

  #result() {
    if (!this.#active) throw new WorkerError("page_closed", "No page remains open");
    const value = pageInfo(this.#active);
    return { current_url: value.url, value };
  }

  list() {
    return {
      current_url: this.current.url(),
      value: {
        active_page_id: this.#active.id,
        pages: [...this.#entries.values()].map(pageInfo),
      },
    };
  }

  async switchTo(id) {
    const entry = this.#requirePage(id);
    await entry.page.bringToFront();
    if (entry.page.isClosed()) throw new WorkerError("page_closed", "Page closed while switching");
    this.#select(entry);
    return this.#result();
  }

  async close(id) {
    const entry = this.#requirePage(id);
    if (this.#entries.size === 1) {
      throw new WorkerError("last_page", "Cannot close the last page in a session", { statusCode: 409 });
    }
    await entry.page.close();
    return this.#result();
  }

  async waitForPopup({ selector, timeout_ms: timeout = 30_000 }) {
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 60_000) {
      throw new WorkerError("invalid_request", "wait_for_popup timeout_ms must be 1–60000", { statusCode: 400 });
    }
    if (selector !== undefined && (typeof selector !== "string" || !selector.trim())) {
      throw new WorkerError("invalid_request", "wait_for_popup requires a non-empty selector when provided", { statusCode: 400 });
    }
    const opener = this.#active;
    const deadline = performance.now() + timeout;
    let phase = "clicking the popup trigger";
    try {
      let page;
      if (selector) {
        // A click can wait for navigation on the opener. Remember the first
        // popup even if it closes and leaves the page list during that wait.
        const remember = (popup) => { page = popup; };
        opener.page.once("popup", remember);
        try {
          await opener.page.locator(selector).click({ timeout });
        } finally {
          opener.page.off("popup", remember);
        }
      } else {
        page = [...this.#entries.values()].find(
          (entry) => entry.pending && entry.openerId === opener.id,
        )?.page;
      }
      if (opener.page.isClosed()) {
        throw new WorkerError("page_closed", "Opener closed during the click");
      }
      if (!page) {
        phase = "waiting for the popup to open";
        page = await opener.page.waitForEvent("popup", {
          timeout: Math.max(1, Math.ceil(deadline - performance.now())),
        });
      }
      const popup = this.#entries.get(page);
      if (!popup) throw new WorkerError("page_closed", "Popup closed before it could be selected");
      return this.switchTo(popup.id);
    } catch (error) {
      if (error.name === "TimeoutError") {
        throw new WorkerError("popup_timed_out", `Timed out after ${timeout}ms while ${phase}`);
      }
      throw error;
    }
  }
}
