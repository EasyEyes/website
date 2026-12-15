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

function mockHtmlService() {
  return {
    createTemplate: (html) => ({
      evaluate() {
        return {
          html,
          message: this.message,
          auditRunId: this.auditRunId,
          setWidth() {
            return this;
          },
          setHeight() {
            return this;
          },
        };
      },
    }),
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
      ["Update EasyEyes to use current glossary", "showGlossaryUpdateSidebar"],
      ["Run glossary audit", "showGlossaryAuditRequestDialog"],
      ["View glossary audit report", "showGlossaryAuditReport"],
    ]);
  });
  test.each([
    ["update", "Updating EasyEyes …"],
    ["audit", "Starting glossary audit …"],
  ])(
    "runs %s asynchronously and replaces progress with the result",
    (action, label) => {
      const showModalDialog = jest.fn();
      const showSidebar = jest.fn();
      const script = loadAppsScript({
        SpreadsheetApp: { getUi: () => ({ showModalDialog, showSidebar }) },
        HtmlService: {
          createHtmlOutput: (html) => ({
            html,
            setTitle() {
              return this;
            },
            setWidth() {
              return this;
            },
            setHeight() {
              return this;
            },
          }),
        },
      });
      const isUpdate = action === "update";
      if (isUpdate) script.showGlossaryUpdateSidebar();
      else script.showGlossaryAuditRequestDialog();
      const [[{ html }]] = (isUpdate ? showSidebar : showModalDialog).mock
        .calls;
      expect(html).toContain(label);
      expect(html).not.toContain("Dismiss");

      let finishAction;
      let finishNotification;
      const progress = { hidden: isUpdate };
      const start = isUpdate
        ? {
            disabled: false,
            addEventListener: (_, handler) => {
              start.click = handler;
            },
          }
        : null;
      const runAction = jest.fn(() => expect(progress.hidden).toBe(false));
      const close = jest.fn();
      const notify = jest.fn();
      const run = {
        withSuccessHandler(handler) {
          return {
            withFailureHandler: () => ({
              runGlossaryMenuAction: (requestedAction) => {
                expect(requestedAction).toBe(action);
                runAction();
                finishAction = handler;
              },
              notify: (...args) => {
                notify(...args);
                finishNotification = handler;
              },
            }),
          };
        },
      };
      vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
        document: {
          getElementById: (id) => ({ progress, start, result: {} })[id],
        },
        google: { script: { run, host: { close } } },
      });

      if (isUpdate) {
        expect(runAction).not.toHaveBeenCalled();
        expect(html).toContain('id="progress" role="status" hidden');
        start.click();
        expect(start.disabled).toBe(true);
        start.click();
      }
      expect(runAction).toHaveBeenCalledTimes(1);
      expect(progress.hidden).toBe(false);
      finishAction("Job completed.");
      expect(progress.hidden).toBe(true);
      expect(notify).toHaveBeenCalledWith(
        "Job completed.",
        script.GLOSSARY_MENU_LABELS[action],
      );
      expect(close).not.toHaveBeenCalled();
      finishNotification();
      expect(close).toHaveBeenCalledTimes(isUpdate ? 0 : 1);
      if (isUpdate) expect(start.disabled).toBe(false);
    },
  );

  test.each([
    [202, { id: "run-id", status: "queued" }, "New glossary audit has begun."],
    [
      409,
      { id: "run-id", status: "queued", code: "audit_in_progress" },
      "already running",
    ],
    [502, { error: "Dispatch failed" }, "could not be started"],
  ])("standalone action reports HTTP %s", (status, body, message) => {
    const alert = jest.fn();
    const showModalDialog = jest.fn();
    const fetch = jest.fn(() => makeResponse(status, body));
    const { runGlossaryAudit } = loadAppsScript({
      PropertiesService: {
        getScriptProperties: () => ({ getProperty: () => "existing-secret" }),
      },
      SpreadsheetApp: { getUi: () => ({ alert, showModalDialog }) },
      HtmlService: mockHtmlService(),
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
    if (body.id) {
      expect(showModalDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(message),
          auditRunId: body.id,
        }),
        "Run glossary audit",
      );
    } else {
      expect(alert).toHaveBeenCalledWith(expect.stringContaining(message));
    }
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
    const showModalDialog = jest.fn();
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
        getUi: () => ({ showModalDialog }),
        getActiveSpreadsheet: () => ({
          getSheetByName: () => ({
            getDataRange: () => ({ getDisplayValues: () => rows }),
          }),
        }),
      },
      UrlFetchApp: { fetch },
      HtmlService: mockHtmlService(),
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
    expect(showModalDialog).toHaveBeenCalledTimes(1);
    const [[dialog, title]] = showModalDialog.mock.calls;
    expect(title).toBe("Update EasyEyes to use current glossary");
    expect(dialog.message).toBe(
      "Glossary pushed successfully. Version: 3.2\n\n" +
        "New glossary audit has begun.\n" +
        "Use “View glossary audit report” to review the result.",
    );
    expect(dialog.auditRunId).toBe("audit-id");
    expect(dialog.html).toContain(
      "<footer>Audit Run ID: <?= auditRunId ?></footer>",
    );
  });

  test("report opens in a modeless dialog with a single title and uses parameter terminology", () => {
    const showModelessDialog = jest.fn();
    const { showGlossaryAuditReport } = loadAppsScript({
      SpreadsheetApp: { getUi: () => ({ showModelessDialog }) },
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
    });
    showGlossaryAuditReport();
    expect(showModelessDialog).toHaveBeenCalledTimes(1);
    const [[{ html }, title]] = showModelessDialog.mock.calls;
    expect(title).toBe("Glossary audit report");
    expect(html).not.toContain(title);
    expect(html).toContain("Find a parameter");
    expect(html).toContain("Obsolete parameters still referenced");
    expect(html).toContain("Parameters without detected references");
    expect(html).toContain("Used parameters");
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
