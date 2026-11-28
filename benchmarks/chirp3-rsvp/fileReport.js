import { scopes, summarizeProviderAgreement, summarizeSpeakers } from "./fileMetrics.mjs";
import { qualityLabels } from "./fileReview.mjs";

export function node(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}

export const pct = (n, d) => d ? (100 * n / d).toFixed(1) + "%" : "—";
const fraction = (n, d) => d ? `${n}/${d} (${pct(n, d)})` : "—";
const size = (s) => s.positives + s.negatives;
const errors = (s) => s.falseNeg + s.falsePos;

export function table(headers, rows) {
  const wrap = node("div");
  wrap.className = "file-table";
  const t = node("table");
  const head = t.createTHead().insertRow();
  for (const heading of headers) {
    const th = node("th", heading);
    th.scope = "col";
    head.append(th);
  }
  const body = t.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value;
    }
  }
  wrap.append(t);
  return wrap;
}

const metricLabels = ["Target error rate", "Missed target (1 → 0)", "False credit (0 → 1)"];
const percentage = (n, d) => d ? `${n}/${d} (${(100 * n / d).toFixed(2)}%)` : "—";

function metricValue(kind, n, d) {
  const value = node("span");
  value.className = `file-metric file-metric--${kind}`;
  const rate = node("strong", d ? `${(100 * n / d).toFixed(2)}%` : "—");
  value.append(rate);
  if (d) value.append(node("span", `${n}/${d}`));
  return value;
}

const metrics = (s) => [
  metricValue("overall", errors(s), size(s)),
  metricValue("missed", s.falseNeg, s.positives),
  metricValue("credit", s.falsePos, s.negatives),
];

function detailSection(label, ...contents) {
  const section = node("details");
  section.className = "file-report-details";
  section.append(node("summary", label), ...contents);
  return section;
}

function agreementReport(report, choices, onChange) {
  const labels = report.summary.map((s) => s.provider);
  if (labels.length < 2) return node("p", "Add results from a second provider to measure agreement.");
  const section = node("section");
  section.className = "file-chart-panel";
  const selectors = node("div");
  selectors.className = "file-review-controls";
  const select = (label, id) => {
    const wrap = node("label", label);
    const input = node("select");
    input.id = id;
    for (const name of labels) {
      const option = node("option", name);
      option.value = name;
      input.append(option);
    }
    wrap.append(input);
    selectors.append(wrap);
    return input;
  };
  const first = select("First provider / setting", "file-overlap-first");
  const second = select("Second provider / setting", "file-overlap-second");
  if (labels.includes(choices?.[0]) && labels.includes(choices?.[1]) && choices[0] !== choices[1]) {
    [first.value, second.value] = choices;
  } else {
    const identity = (label) => label.split(" · ")[0];
    const matchingMode = (label) => label.split(" · ")[1];
    second.value = labels.find((label) => identity(label) !== identity(first.value) &&
      matchingMode(label) === matchingMode(first.value)) ??
      labels.find((label) => identity(label) !== identity(first.value)) ?? labels[1];
  }
  const output = node("div");
  output.id = "file-overlap-result";
  function draw() {
    for (const item of first.options) item.disabled = item.value === second.value;
    for (const item of second.options) item.disabled = item.value === first.value;
    onChange([first.value, second.value]);
    const { eligible, paired, rejected, rejectedTargets, acceptedTrials, unavailableTrials, lostTrials,
      first: a, second: b, accepted } =
      summarizeProviderAgreement(report.clips, report.details, first.value, second.value);
    const row = (name, n, s, lost = "—") => [name, n, lost, ...metrics(s)];
    output.replaceChildren(
      node("p", `Successful for both: ${paired}/${eligible} trials. Failed or missing for either: ${percentage(unavailableTrials, eligible)}.`),
      node("p", `Invalidated by disagreement: ${percentage(rejected, paired)} of trials with two results (${rejectedTargets} targets). Trials lost under full agreement: ${percentage(lostTrials, eligible)} of all eligible trials, including failed or missing results.`),
      table(["Policy", "Scored trials", "Trials lost / eligible", ...metricLabels], [
        row(first.value + " alone", paired, a), row(second.value + " alone", paired, b),
        row("Only accept full agreement", acceptedTrials, accepted, metricValue("credit", lostTrials, eligible)),
      ]),
      node("p", "Errors in the agreement row are measured only on retained trials. Both providers can agree on the wrong answer."),
    );
  }
  first.onchange = second.onchange = draw;
  section.append(node("h4", "Provider agreement · reject a trial if any target differs"), selectors, output);
  draw();
  return section;
}

export function renderFileReport(container, computed, scope, overlap, onOverlap, filteredReports) {
  container.replaceChildren();
  if (!computed) return;
  const { reports, quality } = computed;
  const all = reports.original.clips.length;
  const report = (filteredReports ?? reports)[scope];
  const { summary, keytermPairs } = report;
  const qualityRows = Object.entries(qualityLabels).map(([key, label]) =>
    [key === "unreviewed" ? "Audio quality not rated" : label, fraction(quality[key], all)]);
  const coverage = detailSection("Audio quality and data coverage",
    table(["Audio quality", "Clips"], [...qualityRows, ["Human transcript corrected (overlaps quality categories)", fraction(quality.corrected, all)]]),
    node("p", "After review excludes unintelligible audio and invalid recordings. The third view also excludes audio marked Difficult but intelligible. Both include clips whose audio quality was not rated."),
  );
  if (!summary.length) {
    container.append(coverage);
    return;
  }
  const mainTable = table(["Provider", "Scored targets", ...metricLabels,
    ...(filteredReports ? ["S-only targets excluded"] : [])],
    summary.map((s) => [s.provider, size(s), ...metrics(s), ...(filteredReports ? [s.excludedTrailingS] : [])]));
  mainTable.id = "file-main-metrics";
  container.append(
    node("h3", "Target-level comparison · " + scopes[scope]),
    node("p", `Common successful clips: ${summary[0].paired}/${report.clips.length}. Every provider is compared on the same clips.`),
    mainTable,
    node("p", "Overall: errors out of all scored targets. Missed: targets said but not credited, out of those said. False credit: targets not said but credited, out of those not said."),
    ...(filteredReports ? [node("p", "S-only disagreements are removed from errors and denominators separately for each model; other target errors still count.")] : []),
    ...(filteredReports ? [node("p", "Provider agreement below is strict and uses the unfiltered target decisions. It does not use the human transcript to waive disagreements.")] : []),
    agreementReport(reports[scope], overlap, onOverlap),
  );
  if (summary.some((s) => s.failed || s.missing)) coverage.append(table(
    ["Provider", "Successful / eligible", "Failed", "Missing"],
    summary.map((s) => [s.provider, `${s.returned}/${s.clips}`, s.failed, s.missing]),
  ));
  if (keytermPairs.length) {
    const change = (a, b, numerator, denominator) => fraction(numerator(a), denominator(a)) + " → " + fraction(numerator(b), denominator(b));
    container.append(detailSection("Keyterms effect · Off → On", table(
      ["Provider", "Same clips", ...metricLabels],
      keytermPairs.map(({ provider, paired, without: a, withTerms: b }) => [provider, paired, change(a, b, errors, size),
        change(a, b, (s) => s.falseNeg, (s) => s.positives), change(a, b, (s) => s.falsePos, (s) => s.negatives)]),
    )));
  }
  container.append(coverage);
}

export function csvMetricRows(computed, filteredReports) {
  const header = ["scope", "subset", "provider", "participant", "eligible_clips", "returned_clips", "failed_clips", "missing_clips",
    "scored_targets", "expected_ones", "expected_zeros", "true_positive", "true_negative", "false_negative", "false_positive",
    "error_pct", "agreement_pct", "false_negative_pct", "false_positive_pct",
    "trailing_s_filter", "excluded_trailing_s_targets"];
  const row = (scope, subset, s, score) => [scope, subset, s.provider, s.speaker, s.clips, s.returned, s.failed, s.missing,
    size(score), score.positives, score.negatives, score.truePos, score.trueNeg, score.falseNeg, score.falsePos,
    pct(errors(score), size(score)), pct(score.truePos + score.trueNeg, size(score)),
    pct(score.falseNeg, score.positives), pct(score.falsePos, score.negatives),
    Boolean(filteredReports), subset === "available" ? (s.excludedTrailingSAvailable ?? 0) : (s.excludedTrailingS ?? 0)];
  return [header, ...Object.entries(filteredReports ?? computed.reports).flatMap(([key, r]) => [
    ...r.summary.flatMap((s) => [
      row(key, "available", s, s.allReturned),
      row(key, "common", { ...s, returned: s.paired, failed: null, missing: null }, s),
    ]),
    ...summarizeSpeakers(r.clips, r.details, r.summary.map((s) => s.provider)).map((s) => row(key, "participant", s, s)),
  ])];
}
