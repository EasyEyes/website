const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const source = fs.readFileSync(
  path.join(__dirname, "../functions/phrases/apps-script/update-phrases.gs"),
  "utf8",
);

function harness() {
  const cache = new Map();
  let html;
  let uuid = 0;
  const server = vm.runInNewContext(source + "\nthis;", {
    CacheService: {
      getUserCache: () => ({
        put: (key, value) => cache.set(key, value),
        get: (key) => cache.get(key) ?? null,
        remove: (key) => cache.delete(key),
      }),
    },
    Utilities: { getUuid: () => `operation-${++uuid}` },
    HtmlService: {
      createHtmlOutput: (value) => ({
        html: value,
        setHeight() {
          return this;
        },
        setWidth() {
          return this;
        },
      }),
    },
    SpreadsheetApp: {
      getUi: () => ({
        showModelessDialog: (value) => {
          html = value.html;
        },
        showModalDialog: (value) => {
          html = value.html;
        },
      }),
    },
    Logger: { log() {} },
  });
  function client() {
    const calls = [];
    const timers = new Map();
    const listeners = {};
    const events = [];
    let nextTimer = 0;
    let closed = false;
    const context = {
      window: {
        addEventListener: (event, callback) => {
          listeners[event] = callback;
        },
      },
      document: { getElementById: () => ({ textContent: "" }) },
      setTimeout: (callback) => {
        timers.set(++nextTimer, callback);
        return nextTimer;
      },
      clearTimeout: (id) => timers.delete(id),
      google: {
        script: {
          host: {
            close: () => {
              closed = true;
              events.push("close");
            },
          },
          get run() {
            assert.equal(
              closed,
              false,
              "do not dispatch RPCs from a closed iframe",
            );
            const handlers = {};
            const runner = new Proxy(
              {},
              {
                get: (_, method) => {
                  if (
                    method === "withSuccessHandler" ||
                    method === "withFailureHandler"
                  )
                    return (callback) => {
                      handlers[method] = callback;
                      return runner;
                    };
                  return (...args) => {
                    events.push(method);
                    calls.push({
                      method,
                      args,
                      success: handlers.withSuccessHandler,
                      failure: handlers.withFailureHandler,
                    });
                  };
                },
              },
            );
            return runner;
          },
        },
      },
    };
    vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
    return { calls, timers, listeners, events };
  }
  return { server, client, cache };
}

for (const fail of [false, true]) {
  test(`legacy spinner stops after ${
    fail ? "failure" : "completion"
  }, including late callbacks`, () => {
    const h = harness();
    const showSpinner = h.server.showSpinner;
    h.server.showSpinner = (...args) => {
      showSpinner(...args);
      h.activeClient = h.client();
    };
    h.server.PropertiesService = {
      getScriptProperties: () => ({ getProperty: () => "test-secret" }),
    };
    h.server.SpreadsheetApp.getActiveSpreadsheet = () => ({
      getSheetByName: () => ({
        getDataRange: () => ({
          getDisplayValues: () => [],
          getBackgrounds: () => [],
        }),
      }),
    });
    h.server.fetchPhrasesWithRetry = () => {
      if (fail) throw new Error("upstream failure");
      return {
        getResponseCode: () => 200,
        getContentText: () =>
          JSON.stringify({ changed: [], currentVersion: "1.0" }),
      };
    };
    h.server.fetchLatestPublishedPhrasesVersion = () => "1.0";
    h.server.colorStaleTranslationTextRed = () => {};
    const edit = {
      range: {
        getSheet: () => ({ getName: () => "Translations" }),
        getColumn: () => 2,
        getRow: () => h.server.FIRST_TRANSLATION_ROW_INDEX,
      },
    };
    if (fail)
      assert.throws(
        () => h.server.handleInternationalPhrasesEdit(edit),
        /upstream failure/,
      );
    else h.server.handleInternationalPhrasesEdit(edit);
    assert.ok(h.activeClient, "the edit action must open a spinner");
    const c = h.activeClient;
    const poll = c.calls[0];
    poll.success(h.server.getSpinnerProgress(...poll.args));
    assert.equal(c.timers.size, 0);
    assert.deepEqual(c.events, ["getSpinnerProgress", "close"]);
    poll.failure(new Error("late network failure"));
    assert.equal(c.timers.size, 0);
  });
}

test("closing legacy spinner ignores in-flight progress and failure callbacks", () => {
  const h = harness();
  h.server.showSpinner();
  const c = h.client();
  c.listeners.pagehide();
  c.calls[0].success("late progress");
  c.calls[0].failure(new Error("late failure"));
  assert.equal(c.timers.size, 0);
});

test("an old operation completing does not close a new spinner", () => {
  const h = harness();
  h.server.showSpinner();
  const first = h.client();
  h.server.showSpinner();
  const second = h.client();
  first.calls[0].success(h.server.getSpinnerProgress(...first.calls[0].args));
  second.calls[0].success(h.server.getSpinnerProgress(...second.calls[0].args));
  assert.equal(first.timers.size, 0);
  assert.equal(second.timers.size, 1);
});

for (const fail of [false, true]) {
  test(`menu ${
    fail ? "failure" : "success"
  } hands result off before closing its iframe`, () => {
    const h = harness();
    h.server.showPhrasesUpdateDialog();
    const c = h.client();
    const action = c.calls.find(
      (call) => call.method === "runPhrasesMenuAction",
    );
    if (fail) action.failure({ message: "Network unavailable" });
    else action.success({ message: "Updated", type: "success" });
    assert.equal(c.timers.size, 0);
    assert.ok(c.calls.some((call) => call.method === "notify"));
    assert.equal(
      c.events.includes("close"),
      false,
      "replacement dialog must open before the old iframe closes",
    );
  });
}

test("legacy progress stops retrying after repeated connection failures", () => {
  const h = harness();
  h.server.showSpinner();
  const c = h.client();
  for (let i = 0; i < 3; i++) {
    c.calls.at(-1).failure(new Error("offline"));
    if (i < 2) {
      const [id, callback] = [...c.timers][0];
      c.timers.delete(id);
      callback();
    }
  }
  assert.equal(c.calls.length, 3);
  assert.equal(c.timers.size, 0);
});

test("expired spinner status closes progress without reporting a timeout", () => {
  const h = harness();
  h.server.showSpinner();
  const c = h.client();
  h.cache.clear();
  c.calls[0].success(h.server.getSpinnerProgress(...c.calls[0].args));
  assert.deepEqual(c.events, ["getSpinnerProgress", "close"]);
  assert.equal(c.timers.size, 0);
});

test("menu action without a report closes its loading frame", () => {
  const h = harness();
  h.server.showPhrasesUpdateDialog();
  const c = h.client();
  c.calls.find((call) => call.method === "runPhrasesMenuAction").success(null);
  assert.equal(c.timers.size, 0);
  assert.equal(c.events.at(-1), "close");
  assert.equal(
    c.calls.some((call) => call.method === "notify"),
    false,
  );
});

test("a confirmed execution timeout stops polling and preserves the timeout handoff", () => {
  const h = harness();
  h.server.showPhrasesUpdateDialog();
  const c = h.client();
  c.calls
    .find((call) => call.method === "runPhrasesMenuAction")
    .failure({ message: "Exceeded maximum execution time" });
  assert.equal(c.timers.size, 0);
  assert.equal(c.calls.at(-1).method, "showPhrasesTimeoutDialog");
  assert.equal(c.events.includes("close"), false);
});

test("late menu progress cannot resume polling after completion", () => {
  const h = harness();
  h.server.showPhrasesUpdateDialog();
  const c = h.client();
  const [id, callback] = [...c.timers][0];
  c.timers.delete(id);
  callback();
  const progress = c.calls.find(
    (call) => call.method === "getPhrasesUpdateProgress",
  );
  c.calls
    .find((call) => call.method === "runPhrasesMenuAction")
    .success({ message: "Updated", type: "success" });
  progress.success("late progress");
  progress.failure(new Error("late failure"));
  assert.equal(c.timers.size, 0);
});
