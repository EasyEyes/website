/**
 * Reads all rows from the "InputParameters" tab and POSTs them to the
 * Netlify glossary function as a raw 2D array.
 *
 * SECRET ROTATION:
 *   1. Generate a new secret (e.g. openssl rand -hex 32).
 *   2. Update GLOSSARY_SECRET in Script Properties (File > Project settings >
 *      Script properties) on this script.
 *   3. Update GLOSSARY_SECRET in Netlify environment variables for the
 *      EasyEyes website deployment.
 *   4. Verify a test push succeeds before discarding the old secret.
 *
 * ACCESS CONTROL:
 *   Share this Apps Script project with Editor-or-higher only
 *   (Share button in the Apps Script IDE). Viewers must not be able to run it.
 */

var NETLIFY_FUNCTION_URL = "https://easyeyes.app/.netlify/functions/glossary";

var EXECUTION_TIMEOUT_PATTERN = /Exceeded maximum execution time/i;

var GLOSSARY_MENU_LABELS = {
  update: "Update EasyEyes to use current glossary",
  audit: "Run glossary audit",
  report: "View glossary audit report",
};

function executionTimeoutScript_(action) {
  return `
    function withExecutionTimeoutHandler(success, failure, showTimeout) {
      return google.script.run
        .withSuccessHandler(success)
        .withFailureHandler(error => {
          if (${EXECUTION_TIMEOUT_PATTERN}.test(error && error.message || '') && showTimeout) {
            showTimeout();
            return;
          }
          failure(error);
        });
    }

    function openGlossaryTimeoutDialog(onFailure) {
      google.script.run
        .withFailureHandler(onFailure)
        .showGlossaryTimeoutDialog(${JSON.stringify(action)});
    }
  `;
}

function showGlossaryTimeoutDialog(action) {
  if (!Object.hasOwn(GLOSSARY_MENU_LABELS, action))
    throw new Error("Unknown glossary menu action.");
  var message =
    "Google Sheets limits Apps Script runs to six minutes in most accounts. " +
    "The " + GLOSSARY_MENU_LABELS[action] + " action reached the execution time limit. " +
    "Partial changes might have been saved before time ran out. Try running the action again.";
  var html = `<!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <style>
        body { margin: 16px; color: #202124; font: 14px/1.5 Arial, sans-serif; }
        button { font: inherit; padding: 6px 16px; }
      </style>
    </head>
    <body>
      <p>${message}</p>
      <button type="button" onclick="google.script.host.close()">Close</button>
    </body>
    </html>`;
  // The Sheets host opens the replacement. The old iframe must stay alive
  // long enough to send the request.
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(460).setHeight(180),
    "Execution time limit reached",
  );
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("EasyEyes")
    .addItem(GLOSSARY_MENU_LABELS.update, "showGlossaryUpdateDialog")
    .addItem(GLOSSARY_MENU_LABELS.audit, "showGlossaryAuditRequestDialog")
    .addItem(GLOSSARY_MENU_LABELS.report, "showGlossaryAuditReport")
    .addToUi();
}

function notify(result, title) {
  try {
    var ui = SpreadsheetApp.getUi();
    if (typeof result === "string") {
      ui.alert(result);
      return;
    }

    var template = HtmlService.createTemplate(`<!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <style>
          body { margin: 16px; color: #202124; font: 14px/1.5 Arial, sans-serif; }
          p { white-space: pre-line; }
          button { font: inherit; padding: 6px 16px; }
          footer { margin-top: 12px; color: #5f6368; font-size: 12px; overflow-wrap: anywhere; }
        </style>
      </head>
      <body>
        <p><?= message ?></p>
        <button type="button" onclick="google.script.host.close()">Close</button>
        <footer>Audit Run ID: <?= auditRunId ?></footer>
      </body>
      </html>`);
    template.message = result.message;
    template.auditRunId = result.auditRunId;
    ui.showModalDialog(template.evaluate().setWidth(460).setHeight(220), title);
  } catch (e) {
    Logger.log("[glossary] " + JSON.stringify(result));
  }
}

function pushGlossary() {
  notify(runGlossaryUpdate(), GLOSSARY_MENU_LABELS.update);
}

function showGlossaryUpdateDialog() {
  showGlossaryActionDialog_("update");
}

function showGlossaryAuditRequestDialog() {
  showGlossaryActionDialog_("audit");
}

function runGlossaryMenuAction(action) {
  if (action === "update") return runGlossaryUpdate(true);
  if (action === "audit") return requestGlossaryAuditResult_(true);
  throw new Error("Unknown glossary menu action.");
}

function showGlossaryActionDialog_(action) {
  // Keep an HTML client alive to receive the server execution timeout.
  var progressLabel = action === "update" ? "Updating EasyEyes …" : "Starting glossary audit …";
  var html = `<!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <style>
        body { font: 14px Arial, sans-serif; }
        #spinner {
          display: inline-block;
          width: 16px;
          height: 16px;
          margin-right: 8px;
          vertical-align: middle;
          border: 2px solid #dadce0;
          border-top-color: #1a73e8;
          border-radius: 50%;
          animation: spin 0.8s linear infinite;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { #spinner { animation: none; } }
      </style>
    </head>
    <body>
      <p id="progress" role="status"><span id="spinner" aria-hidden="true"></span>${progressLabel}</p>
      <script>
        ${executionTimeoutScript_(action)}

        const progress = document.getElementById('progress');

        function showResult(result) {
          progress.hidden = true;
          // Keep the iframe alive until Sheets has received the result dialog request.
          google.script.run
            .withSuccessHandler(() => google.script.host.close())
            .withFailureHandler(() => {
              progress.textContent = typeof result === 'string' ? result : result.message;
              progress.hidden = false;
            })
            .notify(result, ${JSON.stringify(GLOSSARY_MENU_LABELS[action])});
        }

        withExecutionTimeoutHandler(
          showResult,
          error => showResult(error && error.message || 'The action was interrupted.'),
          () => {
            progress.hidden = true;
            openGlossaryTimeoutDialog(error => {
              showResult('Could not open the timeout dialog: ' + (error.message || String(error)));
            });
          },
        ).runGlossaryMenuAction(${JSON.stringify(action)});
      </script>
    </body>
    </html>`;
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(460).setHeight(100),
    GLOSSARY_MENU_LABELS[action],
  );
}

function runGlossaryUpdate(rethrowTimeout) {
  var secret =
    PropertiesService.getScriptProperties().getProperty("GLOSSARY_SECRET");
  if (!secret) {
    return (
      "GLOSSARY_SECRET is not set in Script Properties. " +
      "Add it under File > Project settings > Script properties."
    );
  }

  var sheet =
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName("InputParameters");
  if (!sheet) {
    return 'Sheet "InputParameters" not found.';
  }

  var rows = sheet.getDataRange().getDisplayValues();
  console.log("[glossary] rows read from sheet: " + rows.length);

  var payload = buildPayload(rows);
  var payloadJson = JSON.stringify(payload);
  console.log("[glossary] payload size (chars): " + payloadJson.length);
  console.log(
    "[glossary] payload preview (_about row): " +
      JSON.stringify({ rows: rows.slice(3, 4) }),
  );

  var options = buildFetchOptions(NETLIFY_FUNCTION_URL, secret, payload);
  console.log("[glossary] POSTing to: " + NETLIFY_FUNCTION_URL);

  var response = UrlFetchApp.fetch(NETLIFY_FUNCTION_URL, options);
  var code = response.getResponseCode();
  var responseText = response.getContentText();
  console.log("[glossary] response code: " + code);
  console.log("[glossary] response body: " + responseText);

  if (code !== 200) {
    return "Glossary push failed (" + code + "): " + responseText;
  }

  var version = JSON.parse(responseText).version;
  try {
    return glossaryAuditResult_(
      requestGlossaryAudit(),
      "Glossary pushed successfully. Version: " + version + "\n\n",
    );
  } catch (error) {
    if (rethrowTimeout && EXECUTION_TIMEOUT_PATTERN.test(error.message)) throw error;
    return (
      "Glossary pushed successfully. Version: " +
        version +
        "\n\nThe audit could not be started: " +
        error.message
    );
  }
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

function buildPayload(rows) {
  return { rows: rows };
}

function buildFetchOptions(url, secret, payload) {
  return {
    method: "post",
    contentType: "application/json",
    headers: { "x-glossary-secret": secret },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  };
}

function glossaryAuditUrl(action) {
  return (
    NETLIFY_FUNCTION_URL.replace(/\/glossary\/?$/, "/glossary-audit") +
    "?action=" +
    action
  );
}

function callGlossaryAudit(action, payload) {
  var secret =
    PropertiesService.getScriptProperties().getProperty("GLOSSARY_SECRET");
  if (!secret)
    throw new Error("GLOSSARY_SECRET is not set in Script Properties.");
  var response = UrlFetchApp.fetch(glossaryAuditUrl(action), {
    method: "post",
    contentType: "application/json",
    headers: { "x-glossary-secret": secret },
    payload: JSON.stringify(payload || {}),
    muteHttpExceptions: true,
  });
  var code = response.getResponseCode();
  var result;
  try {
    result = JSON.parse(response.getContentText());
  } catch (error) {
    throw new Error(
      "The glossary audit service returned an invalid response (HTTP " +
        code +
        ").",
    );
  }
  if (code === 409 && result.code === "audit_in_progress") {
    return { id: result.id, status: result.status, alreadyRunning: true };
  }
  if (code !== 200 && code !== 202) {
    throw new Error(
      result.error || "Glossary audit request failed (HTTP " + code + ").",
    );
  }
  return result;
}

function requestGlossaryAudit() {
  var result = callGlossaryAudit("start");
  if (!result.id)
    throw new Error("The glossary audit service returned no audit run ID.");
  return result;
}

function runGlossaryAudit() {
  notify(requestGlossaryAuditResult_(), GLOSSARY_MENU_LABELS.audit);
}

function requestGlossaryAuditResult_(rethrowTimeout) {
  try {
    return glossaryAuditResult_(requestGlossaryAudit(), "");
  } catch (error) {
    if (rethrowTimeout && EXECUTION_TIMEOUT_PATTERN.test(error.message)) throw error;
    return "The audit could not be started: " + error.message;
  }
}

function glossaryAuditResult_(audit, prefix) {
  return {
    message:
      prefix +
      (audit.alreadyRunning
        ? "A glossary audit is already running."
        : "New glossary audit has begun.") +
      "\nUse “" + GLOSSARY_MENU_LABELS.report + "” to review the result.",
    auditRunId: audit.id,
  };
}

function listGlossaryAuditRuns() {
  return callGlossaryAudit("review", { operation: "list" });
}

function getGlossaryAuditRun(runId) {
  var result = callGlossaryAudit("review", { operation: "get", id: runId });
  var findings = result.findings;
  if (!findings) return result;

  findings.obsoleteUnused = [];
  findings.nonObsoleteUnused = [];
  if (!findings.unused.length) return result;

  var response = UrlFetchApp.fetch(
    NETLIFY_FUNCTION_URL + "?v=" + encodeURIComponent(findings.version),
    { muteHttpExceptions: true },
  );
  if (response.getResponseCode() !== 200) {
    throw new Error("Could not load Glossary " + findings.version + " for this audit report.");
  }
  var glossary = JSON.parse(response.getContentText()).glossary;
  findings.unused.forEach(function (entry) {
    var definition = glossary[entry.key];
    if (!Object.hasOwn(glossary, entry.key) || !definition) {
      throw new Error("Glossary " + findings.version + " is missing parameter " + entry.key + ".");
    }
    var group = definition.type === "obsolete" ? findings.obsoleteUnused : findings.nonObsoleteUnused;
    group.push(entry);
  });
  delete findings.unused;
  return result;
}

var GLOSSARY_REPORT_SIZE_KEY = "glossaryAuditReportSize";
var GLOSSARY_REPORT_MIN_WIDTH = 280;
var GLOSSARY_REPORT_MIN_HEIGHT = 220;

function isGlossaryReportSize_(width, height) {
  return Number.isSafeInteger(width) && width >= GLOSSARY_REPORT_MIN_WIDTH &&
    Number.isSafeInteger(height) && height >= GLOSSARY_REPORT_MIN_HEIGHT;
}

function saveGlossaryAuditReportSize(width, height) {
  if (!isGlossaryReportSize_(width, height)) throw new Error("Invalid audit report size.");
  PropertiesService.getUserProperties().setProperty(
    GLOSSARY_REPORT_SIZE_KEY,
    JSON.stringify({ width: width, height: height }),
  );
}

function showGlossaryAuditReport() {
  var size;
  try {
    size = JSON.parse(PropertiesService.getUserProperties().getProperty(GLOSSARY_REPORT_SIZE_KEY));
  } catch (error) {
    console.warn("Could not read the saved Glossary audit report size.", error);
  }
  var useSavedSize = size && isGlossaryReportSize_(size.width, size.height);
  SpreadsheetApp.getUi().showModelessDialog(
    HtmlService.createHtmlOutput(buildGlossaryAuditReportHtml())
      .setWidth(useSavedSize ? size.width : 1000)
      .setHeight(useSavedSize ? size.height : 700),
    "Glossary audit report",
  );
}

function buildGlossaryAuditReportHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <base target="_blank">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; color: #172b4d; background: #f5f7fb; font: 14px/1.5 Arial, sans-serif; }
    main { padding: 24px 24px 56px; }
    h2 { margin: 0; font-size: 18px; }
    p { margin: 6px 0 16px; }
    .toolbar { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; margin: 20px 0 12px; }
    .control { flex: 1; min-width: min(200px, 100%); }
    label { display: block; font-weight: 600; margin-bottom: 5px; }
    input, select, button { font: inherit; border: 1px solid #a9b7cb; border-radius: 6px; padding: 8px 10px; }
    input, select { width: 100%; background: white; }
    button { cursor: pointer; background: white; color: #172b4d; }
    button:disabled { cursor: wait; opacity: .6; }
    :focus-visible { outline: 3px solid #2375c9; outline-offset: 2px; }
    #status { margin: 12px 0; min-height: 22px; }
    .error { color: #a12622; }
    .counts { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; }
    .count { border: 1px solid #d6deeb; border-radius: 6px; background: white; padding: 8px 12px; }
    section { margin: 16px 0; padding: 16px; border: 1px solid #d6deeb; border-radius: 8px; background: white; }
    .key { border-top: 1px solid #e1e6ef; padding: 10px 0; }
    summary { cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
    .references { padding: 10px 0 0 20px; }
    .reference { margin: 8px 0; overflow-wrap: anywhere; }
    .source { color: #405571; }
    a { color: #1758a0; margin-right: 8px; }
    .empty { color: #405571; margin-top: 12px; }
    #resize-report {
      position: fixed; right: 8px; bottom: 8px; cursor: nwse-resize;
      touch-action: none; user-select: none;
    }
  </style>
</head>
<body>
<main>
  <p>Review obsolete parameters still referenced, parameters without detected references, and current source references. Links open the scanned GitHub revision.</p>
  <div class="toolbar">
    <div class="control"><label for="run-select">Audit run</label><select id="run-select" disabled></select></div>
    <div class="control"><label for="key-search">Find a parameter</label><input id="key-search" type="search" placeholder="Parameter name"></div>
    <button id="refresh" type="button">Refresh</button>
  </div>
  <div id="status" role="status" aria-live="polite">Loading saved runs…</div>
  <div id="counts" class="counts" aria-label="Parameter counts"></div>
  <div id="groups"></div>
</main>
<button id="resize-report" type="button" aria-label="Resize report. Drag or use the arrow keys." title="Drag or use the arrow keys to resize">Resize ↘</button>
<script>
${executionTimeoutScript_("report")}
(function () {
  var select = document.getElementById("run-select");
  var search = document.getElementById("key-search");
  var refresh = document.getElementById("refresh");
  var status = document.getElementById("status");
  var groups = document.getElementById("groups");
  var counts = document.getElementById("counts");
  var resizeHandle = document.getElementById("resize-report");
  var resizeDrag = null;
  var resizeFrame = null;
  var pendingSize = null;
  var savingSize = false;
  var arrowOffsets = { ArrowLeft: [-32, 0], ArrowRight: [32, 0], ArrowUp: [0, -32], ArrowDown: [0, 32] };
  function savePendingSize() {
    if (savingSize || !pendingSize) return;
    var size = pendingSize;
    pendingSize = null;
    savingSize = true;
    function finished() {
      savingSize = false;
      savePendingSize();
    }
    google.script.run.withSuccessHandler(finished).withFailureHandler(function (error) {
      console.warn("Could not save the Glossary audit report size.", error);
      finished();
    }).saveGlossaryAuditReportSize(size.width, size.height);
  }
  function resizeReport(width, height, remember) {
    width = Math.round(Math.max(${GLOSSARY_REPORT_MIN_WIDTH}, Math.min(screen.availWidth, width)));
    height = Math.round(Math.max(${GLOSSARY_REPORT_MIN_HEIGHT}, Math.min(screen.availHeight, height)));
    google.script.host.setWidth(width);
    google.script.host.setHeight(height);
    if (remember) {
      pendingSize = { width: width, height: height };
      savePendingSize();
    }
  }
  resizeHandle.addEventListener("pointerdown", function (event) {
    if (event.button !== 0 || resizeDrag) return;
    resizeHandle.focus();
    resizeHandle.setPointerCapture(event.pointerId);
    // Screen coordinates stay stable if Sheets moves the dialog during resize.
    resizeDrag = {
      id: event.pointerId, x: event.screenX, y: event.screenY,
      width: window.innerWidth, height: window.innerHeight
    };
  });
  function scheduleResize(event, remember) {
    if (!resizeDrag || event.pointerId !== resizeDrag.id) return;
    var width = resizeDrag.width + event.screenX - resizeDrag.x;
    var height = resizeDrag.height + event.screenY - resizeDrag.y;
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    if (remember) {
      resizeFrame = null;
      resizeReport(width, height, true);
      return;
    }
    resizeFrame = requestAnimationFrame(function () {
      resizeFrame = null;
      resizeReport(width, height);
    });
  }
  resizeHandle.addEventListener("pointermove", function (event) { scheduleResize(event, false); });
  resizeHandle.addEventListener("pointerup", function (event) { scheduleResize(event, true); });
  resizeHandle.addEventListener("lostpointercapture", function () { resizeDrag = null; });
  resizeHandle.addEventListener("keydown", function (event) {
    var offset = arrowOffsets[event.key];
    if (!offset) return;
    event.preventDefault();
    resizeReport(window.innerWidth + offset[0], window.innerHeight + offset[1], true);
  });
  var findings = null;
  var requestNumber = 0;
  var timer = null;
  function setStatus(text, error) { status.textContent = text; status.className = error ? "error" : ""; }
  function date(value) { return value ? new Date(value).toLocaleString() : ""; }
  function link(parent, text, url) {
    if (String(url || "").indexOf("https://github.com/EasyEyes/") !== 0) {
      var span = document.createElement("span"); span.textContent = text + " "; parent.appendChild(span); return;
    }
    var anchor = document.createElement("a"); anchor.textContent = text; anchor.href = url;
    anchor.target = "_blank"; anchor.rel = "noopener noreferrer"; parent.appendChild(anchor);
  }
  function source(parent, reference) {
    var row = document.createElement("div"); row.className = "reference";
    var label = document.createElement("div"); label.className = "source";
    label.textContent = reference.repository + " / " + reference.path; row.appendChild(label);
    (reference.lines || []).forEach(function (entry) { link(row, "Line " + entry.line, entry.url); });
    if (reference.commitUrl) link(row, "Removal commit · " + date(reference.removedAt), reference.commitUrl);
    parent.appendChild(row);
  }
  function detail(entry, unreferenced) {
    var node = document.createElement("details"); node.className = "key";
    var summary = document.createElement("summary"); summary.textContent = entry.key; node.appendChild(summary);
    var body = document.createElement("div"); body.className = "references"; node.appendChild(body);
    var populated = false;
    node.addEventListener("toggle", function () {
      if (!node.open || populated) return;
      populated = true;
      if (unreferenced) {
        [ ["Source comments", entry.comments || []], ["Historical removals", entry.removals || []] ].forEach(function (group) {
          if (!group[1].length) return;
          var heading = document.createElement("strong"); heading.textContent = group[0]; body.appendChild(heading);
          group[1].forEach(function (reference) { source(body, reference); });
        });
        if (!(entry.comments || []).length && !(entry.removals || []).length) {
          body.textContent = "No source comment or verified removal evidence was found.";
        }
      } else (entry.references || []).forEach(function (reference) { source(body, reference); });
    });
    return node;
  }
  function render() {
    groups.replaceChildren(); counts.replaceChildren();
    if (!findings) return;
    function addCount(label, total) {
      var node = document.createElement("div"); node.className = "count";
      node.textContent = label + ": " + total; counts.appendChild(node);
    }
    addCount("Total", findings.counts.total);
    var query = search.value.toLowerCase().trim();
    [
      ["❌ Referenced obsolete parameters", findings.obsoleteUsed, false],
      ["✅ Unreferenced obsolete parameters", findings.obsoleteUnused, true],
      ["❌ Unreferenced non-obsolete parameters", findings.nonObsoleteUnused, true],
      ["✅ Referenced non-obsolete parameters", findings.used, false]
    ].forEach(function (group) {
      var label = group[0], allEntries = group[1], unreferenced = group[2];
      addCount(label, allEntries.length);
      var section = document.createElement("section");
      var entries = allEntries.filter(function (entry) { return entry.key.toLowerCase().indexOf(query) !== -1; });
      var heading = document.createElement("h2"); heading.textContent = label + " (" + entries.length + ")"; section.appendChild(heading);
      entries.forEach(function (entry) { section.appendChild(detail(entry, unreferenced)); });
      if (!entries.length) { var empty = document.createElement("div"); empty.className = "empty"; empty.textContent = query ? "No matching parameters." : "No parameters in this group."; section.appendChild(empty); }
      groups.appendChild(section);
    });
  }
  function fail(error) { refresh.disabled = false; setStatus(error.message || String(error), true); }
  function loadSelected() {
    clearTimeout(timer);
    var number = ++requestNumber;
    var id = select.value;
    if (!id) return;
    findings = null; render(); refresh.disabled = true; setStatus("Loading selected report…");
    withExecutionTimeoutHandler(function (result) {
      if (number !== requestNumber) return;
      refresh.disabled = false;
      findings = result.findings; render();
      if (findings) setStatus("Glossary " + findings.version + " · Report generated " + date(result.run.generatedAt));
      else if (result.run.status === "failed") setStatus(result.run.error || "This audit failed.", true);
      else { setStatus("This audit is " + result.run.status + ". The report will appear when it finishes."); timer = setTimeout(loadSelected, 15000); }
    }, function (error) {
      if (number === requestNumber) fail(error);
    }, function () {
      if (number === requestNumber) openGlossaryTimeoutDialog(function (error) {
        if (number === requestNumber) fail(error);
      });
    }).getGlossaryAuditRun(id);
  }
  function loadRuns() {
    clearTimeout(timer);
    var number = ++requestNumber;
    var selected = select.value;
    refresh.disabled = true;
    withExecutionTimeoutHandler(function (result) {
      if (number !== requestNumber) return;
      select.replaceChildren();
      var runs = result.runs || [];
      runs.forEach(function (run) { var option = document.createElement("option"); option.value = run.id; option.textContent = date(run.requestedAt) + " · " + run.status; select.appendChild(option); });
      select.disabled = !runs.length; refresh.disabled = false;
      if (!runs.length) { findings = null; render(); setStatus("No saved audits yet. Use the glossary update menu to publish and request an audit."); return; }
      if (runs.some(function (run) { return run.id === selected; })) select.value = selected;
      loadSelected();
    }, function (error) {
      if (number === requestNumber) fail(error);
    }, function () {
      if (number === requestNumber) openGlossaryTimeoutDialog(function (error) {
        if (number === requestNumber) fail(error);
      });
    }).listGlossaryAuditRuns();
  }
  window.addEventListener("pagehide", function () {
    clearTimeout(timer);
    ++requestNumber;
  });
  select.addEventListener("change", loadSelected);
  search.addEventListener("input", render);
  refresh.addEventListener("click", loadRuns);
  loadRuns();
})();
</script>
</body>
</html>`;
}
