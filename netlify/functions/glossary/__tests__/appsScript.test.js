const fs = require("fs");
const path = require("path");
const vm = require("vm");

function loadAppsScript(globals = {}) {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../apps-script/update-glossary.gs"),
    "utf8",
  );
  const context = vm.createContext({ console, ...globals });
  vm.runInContext(source, context);
  return context;
}

function makeResponse(status, body) {
  return {
    getResponseCode: () => status,
    getContentText: () => JSON.stringify(body),
  };
}

describe("Glossary Apps Script client", () => {
  test("places the audit action between update and report", () => {
    const menu = { addItem: jest.fn().mockReturnThis(), addToUi: jest.fn() };
    const { onOpen } = loadAppsScript({
      SpreadsheetApp: { getUi: () => ({ createMenu: () => menu }) },
    });
    onOpen();
    expect(menu.addItem.mock.calls).toEqual([
      ["Update EasyEyes to use current Glossary", "showGlossaryUpdateDialog"],
      ["Run Glossary audit", "showGlossaryAuditRequestDialog"],
      ["View Glossary audit report", "showGlossaryAuditReport"],
    ]);
  });
  test.each([
    [202, { id: "run-id", status: "queued" }, "Glossary audit requested."],
    [
      409,
      { id: "run-id", status: "queued", code: "audit_in_progress" },
      "already running",
    ],
    [502, { error: "Dispatch failed" }, "could not be started"],
  ])("standalone action reports HTTP %s", (status, body, message) => {
    const alert = jest.fn();
    const fetch = jest.fn(() => makeResponse(status, body));
    const { runGlossaryAudit } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "existing-secret" }),
      },
      SpreadsheetApp: { getUi: () => ({ alert }) },
      UrlFetchApp: { fetch },
    });
    runGlossaryAudit();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(
      "https://easyeyes.app/.netlify/functions/glossary-audit?action=start",
    );
    expect(fetch.mock.calls[0][1].headers["x-glossary-secret"]).toBe(
      "existing-secret",
    );
    expect(alert).toHaveBeenCalledWith(expect.stringContaining(message));
  });
  test("builds the raw-row payload expected by the glossary function", () => {
    const { buildPayload } = loadAppsScript();
    const rows = [
      ["name", "type"],
      ["_about", "text"],
    ];

    expect(JSON.stringify(buildPayload(rows))).toBe(JSON.stringify({ rows }));
  });

  test("builds an authenticated JSON POST request", () => {
    const { buildFetchOptions } = loadAppsScript();
    const payload = { rows: [["_about", "text"]] };
    const options = buildFetchOptions(
      "https://easyeyes.app/.netlify/functions/glossary",
      "test-secret",
      payload,
    );

    expect(options).toMatchObject({
      method: "post",
      contentType: "application/json",
      muteHttpExceptions: true,
    });
    expect(options.headers["x-glossary-secret"]).toBe("test-secret");
    expect(JSON.parse(options.payload)).toEqual(payload);
  });

  test("stops before reading the sheet when the secret is missing", () => {
    const alert = jest.fn();
    const getActiveSpreadsheet = jest.fn();
    const { pushGlossary } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => null }),
      },
      SpreadsheetApp: {
        getUi: () => ({ alert }),
        getActiveSpreadsheet,
      },
      Logger: { log: jest.fn() },
    });

    pushGlossary();

    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining("GLOSSARY_SECRET is not set"),
    );
    expect(getActiveSpreadsheet).not.toHaveBeenCalled();
  });

  test("stops before fetching when the InputParameters sheet is missing", () => {
    const alert = jest.fn();
    const fetch = jest.fn();
    const { pushGlossary } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "test-secret" }),
      },
      SpreadsheetApp: {
        getUi: () => ({ alert }),
        getActiveSpreadsheet: () => ({ getSheetByName: () => null }),
      },
      UrlFetchApp: { fetch },
      Logger: { log: jest.fn() },
    });

    pushGlossary();

    expect(alert).toHaveBeenCalledWith('Sheet "InputParameters" not found.');
    expect(fetch).not.toHaveBeenCalled();
  });

  test("posts displayed rows and reports the published version", () => {
    const rows = [
      ["name", "type"],
      ["_about", "text"],
    ];
    const alert = jest.fn();
    const fetch = jest
      .fn()
      .mockReturnValueOnce(makeResponse(200, { version: "3.2" }))
      .mockReturnValueOnce(
        makeResponse(202, { id: "audit-id", status: "queued" }),
      );
    const { pushGlossary } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "test-secret" }),
      },
      SpreadsheetApp: {
        getUi: () => ({ alert }),
        getActiveSpreadsheet: () => ({
          getSheetByName: () => ({
            getDataRange: () => ({ getDisplayValues: () => rows }),
          }),
        }),
      },
      UrlFetchApp: { fetch },
    });

    pushGlossary();

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("https://easyeyes.app/.netlify/functions/glossary");
    expect(options.headers["x-glossary-secret"]).toBe("test-secret");
    expect(JSON.parse(options.payload)).toEqual({ rows });
    expect(fetch.mock.calls[1][0]).toBe(
      "https://easyeyes.app/.netlify/functions/glossary-audit?action=start",
    );
    expect(fetch.mock.calls[1][1].headers["x-glossary-secret"]).toBe(
      "test-secret",
    );
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining("Glossary audit requested."),
    );
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining("Glossary pushed successfully. Version: 3.2"),
    );
  });

  test("generated modal JavaScript parses without exposing a secret", () => {
    const { buildGlossaryAuditReportHtml } = loadAppsScript();
    const html = buildGlossaryAuditReportHtml();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    expect(() => new vm.Script(script)).not.toThrow();
    expect(html).not.toContain("GLOSSARY_SECRET");
  });

  test("derives the audit URL from the existing glossary URL", () => {
    const context = loadAppsScript();
    context.NETLIFY_FUNCTION_URL =
      "https://preview.example/.netlify/functions/glossary";
    expect(context.glossaryAuditUrl("review")).toBe(
      "https://preview.example/.netlify/functions/glossary-audit?action=review",
    );
  });

  test("retains successful publication when the audit dispatch fails", () => {
    const alert = jest.fn();
    const fetch = jest
      .fn()
      .mockReturnValueOnce(makeResponse(200, { version: "3.2" }))
      .mockReturnValueOnce(
        makeResponse(502, { error: "Could not start workflow" }),
      );
    const { pushGlossary } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "test-secret" }),
      },
      SpreadsheetApp: {
        getUi: () => ({ alert }),
        getActiveSpreadsheet: () => ({
          getSheetByName: () => ({
            getDataRange: () => ({ getDisplayValues: () => [["name"]] }),
          }),
        }),
      },
      UrlFetchApp: { fetch },
    });
    pushGlossary();
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining("Glossary pushed successfully. Version: 3.2"),
    );
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining("The audit could not be started"),
    );
  });

  test("reports a non-success response without claiming publication", () => {
    const alert = jest.fn();
    const fetch = jest.fn(() => ({
      getResponseCode: () => 401,
      getContentText: () => "Unauthorized",
    }));
    const { pushGlossary } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "wrong-secret" }),
      },
      SpreadsheetApp: {
        getUi: () => ({ alert }),
        getActiveSpreadsheet: () => ({
          getSheetByName: () => ({
            getDataRange: () => ({ getDisplayValues: () => [["name"]] }),
          }),
        }),
      },
      UrlFetchApp: { fetch },
    });

    pushGlossary();

    expect(alert).toHaveBeenCalledWith(
      "Glossary push failed (401): Unauthorized",
    );
    expect(alert).not.toHaveBeenCalledWith(
      expect.stringContaining("pushed successfully"),
    );
  });
});

function openMenuAction(label) {
  const items = new Map();
  const menu = {
    addItem(name, handler) {
      items.set(name, handler);
      return this;
    },
    addToUi() {},
  };
  const dialogs = [];
  const alert = jest.fn();
  const app = loadAppsScript({
    SpreadsheetApp: {
      getUi: () => ({
        createMenu: () => menu,
        showModalDialog: (output, title) =>
          dialogs.push({ html: output.html, title }),
        alert,
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: () => "test-secret" }),
    },
    HtmlService: {
      createHtmlOutput: (html) => ({
        html,
        setWidth() {
          return this;
        },
        setHeight() {
          return this;
        },
      }),
    },
    UrlFetchApp: { fetch: jest.fn() },
  });
  app.onOpen();
  app[items.get(label)]();
  expect(dialogs).toHaveLength(1);
  expect(app.UrlFetchApp.fetch).not.toHaveBeenCalled();

  const elements = new Map();
  const listeners = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: "",
        textContent: "",
        addEventListener(type, callback) {
          listeners.set(String(id) + ":" + type, callback);
        },
        replaceChildren() {
          this.value = "";
        },
        appendChild(child) {
          this.value ||= child.value;
        },
      });
    }
    return elements.get(id);
  }
  const calls = [];
  const handoff = [];
  function runner(success, failure) {
    return new Proxy(
      {},
      {
        get(_, method) {
          if (method === "withSuccessHandler")
            return (fn) => runner(fn, failure);
          if (method === "withFailureHandler")
            return (fn) => runner(success, fn);
          return (...args) => {
            if (method === "notify") handoff.push("request native alert");
            calls.push({ method, args, success, failure });
          };
        },
      },
    );
  }
  const close = jest.fn(() => handoff.push("close loader"));
  vm.runInNewContext(dialogs[0].html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: {
      getElementById: element,
      createElement: () => element(Symbol()),
    },
    google: { script: { run: runner(), host: { close } } },
    clearTimeout: jest.fn(),
    setTimeout: jest.fn(),
    window: {
      addEventListener: (type, callback) => listeners.set(type, callback),
    },
  });
  return { app, calls, dialogs, alert, close, element, listeners, handoff };
}

describe("Glossary menu timeout flow", () => {
  test.each([
    ["Update EasyEyes to use current Glossary", false],
    ["Run Glossary audit", false],
    ["View Glossary audit report", false],
    ["View Glossary audit report", true],
  ])(
    "S2 shows a separate timeout for %s (selected report: %s)",
    (label, selected) => {
      const { app, calls, dialogs } = openMenuAction(label);
      if (selected) {
        calls.shift().success({ runs: [{ id: "saved", status: "done" }] });
        expect(calls[0].method).toBe("getGlossaryAuditRun");
      }
      calls.shift().failure(new Error("Exceeded maximum execution time"));
      expect(calls).toHaveLength(1);
      const notification = calls[0];
      app[notification.method](...notification.args);
      expect(dialogs).toHaveLength(2);
      expect(dialogs[1].title).toBe("Execution time limit reached");
      expect(dialogs[1].html).toContain(
        "Google Sheets limits Apps Script runs to six minutes in most accounts. " +
          "The " +
          label +
          " action reached the execution time limit. " +
          "Partial changes might have been saved before time ran out. Try running the action again.",
      );
    },
  );

  test("S1 presents the original native audit alert after a successful worker call", () => {
    const { app, calls, alert, handoff } = openMenuAction("Run Glossary audit");
    app.UrlFetchApp.fetch.mockReturnValue(makeResponse(202, { id: "run-id" }));
    const worker = calls.shift();
    worker.success(app[worker.method](...worker.args));
    expect(app.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    const notification = calls.shift();
    app[notification.method](...notification.args);
    expect(alert).toHaveBeenCalledWith(
      "Glossary audit requested. Run ID: run-id\nUse View Glossary audit report to review the result.",
    );
    expect(handoff).toEqual(["close loader", "request native alert"]);
  });

  test.each(["Update EasyEyes to use current Glossary", "Run Glossary audit"])(
    "S7 closes the loader before the native result for %s",
    (label) => {
      for (const failed of [false, true]) {
        const { app, calls, alert, handoff } = openMenuAction(label);
        const worker = calls.shift();
        const message = failed ? "Network unavailable" : "Worker completed.";
        if (failed) worker.failure(new Error(message));
        else worker.success(message);

        expect(handoff).toEqual(["close loader", "request native alert"]);
        expect(calls).toHaveLength(1);
        const notification = calls.shift();
        app[notification.method](...notification.args);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert).toHaveBeenCalledWith(message);
      }
    },
  );

  test("S3 leaves ordinary report errors in the report", () => {
    const { calls, dialogs, element } = openMenuAction(
      "View Glossary audit report",
    );
    expect(dialogs).toHaveLength(1);
    calls.shift().failure(new Error("Network unavailable"));
    expect(element("status").textContent).toBe("Network unavailable");
    expect(calls).toEqual([]);
  });
});

test("S5 and S6 keep a selected saved report available and ignore late callbacks", () => {
  const { calls, element, listeners } = openMenuAction(
    "View Glossary audit report",
  );
  calls.shift().success({
    runs: [
      { id: "running", status: "running" },
      { id: "saved", status: "complete" },
    ],
  });
  const running = calls.shift();
  expect(running.args).toEqual(["running"]);

  element("run-select").value = "saved";
  listeners.get("run-select:change")();
  const saved = calls.shift();
  expect(saved.args).toEqual(["saved"]);
  running.failure(new Error("Exceeded maximum execution time"));
  expect(calls).toEqual([]);

  saved.success({
    run: { status: "complete" },
    findings: { version: "3.2", counts: { total: 0 } },
  });
  expect(element("status").textContent).toContain("Glossary 3.2");

  listeners.get("refresh:click")();
  const refresh = calls.shift();
  listeners.get("pagehide")();
  refresh.failure(new Error("Exceeded maximum execution time"));
  expect(calls).toEqual([]);
});
