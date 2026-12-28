// Used twice: reportHtml.js calls these functions to write the first tables into the file,
// and inlines this source into the page, which renders every later view with the same code.
function polishPlural(value, one, few, many) {
  const number = Math.abs(Number(value));
  if (number === 1) return one;
  const lastDigit = number % 10;
  const lastTwoDigits = number % 100;
  return lastDigit >= 2 && lastDigit <= 4 && !(lastTwoDigits >= 12 && lastTwoDigits <= 14) ? few : many;
}

const HTML_ESCAPE_RE = /[&<>"]/;
const GAP_FORMATTER = new Intl.NumberFormat("pl-PL", {
  signDisplay: "exceptZero",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function escapeHtml(value) {
  const text = String(value ?? "");
  if (!HTML_ESCAPE_RE.test(text)) return text;
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusTitleForClass(className) {
  if (!className) return "";
  const classes = String(className).split(/\s+/);
  if (classes.includes("mm-top1-gap-30")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o co najmniej 30 PLN/d.";
  if (classes.includes("mm-top1-gap-20")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o 20-29,99 PLN/d.";
  if (classes.includes("mm-top1-gap")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o 10-19,99 PLN/d.";
  if (classes.includes("mm-close")) return "MM Cars Rental jest do 10 PLN/d od wyższej pozycji.";
  if (classes.includes("mm")) return "Oferta MM Cars Rental.";
  return "";
}

function viewSpan(mode, content, className = "", title = "") {
  const classes = className
    ? "offer-view offer-view-" + mode + " " + className
    : "offer-view offer-view-" + mode;
  const resolvedTitle = title || statusTitleForClass(className);
  const safeContent = escapeHtml(content);
  const titleAttributes = resolvedTitle
    ? ' title="' + escapeHtml(resolvedTitle) + '" aria-label="' + safeContent + ". " + escapeHtml(resolvedTitle) + '"'
    : "";
  // Column headers already name the unit; other currencies stay visible.
  const visibleContent = safeContent.endsWith(" PLN/d")
    ? safeContent.slice(0, -6) + '<span class="unit"> PLN/d</span>'
    : safeContent;
  return '<span class="' + classes + '"' + titleAttributes + ">" + visibleContent + "</span>";
}

function viewCell(mode, content, className = "", title = "", cellClass = "") {
  return '<td class="view-cell ' + cellClass + '">'
    + viewSpan(mode, content, className, title)
    + "</td>";
}

function parsePlnGrosze(text) {
  if (typeof text !== "string" || !text.endsWith(" PLN/d")) return null;
  let value = 0;
  let comma = -1;
  const limit = text.length - 6;
  for (let i = 0; i < limit; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      value = value * 10 + (code - 48);
    } else if (code === 44 && comma < 0) {
      comma = i;
    } else if (code === 32 || code === 160 || code === 8239 || code === 9) {
      continue;
    } else {
      return null;
    }
  }
  return comma > 0 && limit - comma === 3 ? value : null;
}

function formatGapCents(gap) {
  const abs = gap < 0 ? -gap : gap;
  if (abs < 1000000) {
    const whole = Math.floor(abs / 100);
    const frac = abs % 100;
    const sign = gap > 0 ? "+" : gap < 0 ? "-" : "";
    return sign + whole + (frac < 10 ? ",0" : ",") + frac;
  }
  return GAP_FORMATTER.format(gap / 100);
}

// Compare the displayed daily PLN amounts in grosze. Other currencies
// and missing quotes are not comparable. The embedded report stays unchanged.
function gapCell(view) {
  const mm = parsePlnGrosze(view[11]);
  if (!(mm > 0)) return '<td class="gap muted">—</td>';
  // buildReportView already marks MM in the class field after each name.
  let cheapestOther = Infinity;
  for (const name of [0, 5, 8]) {
    if (!view[name] || view[name + 1]) continue;
    const value = parsePlnGrosze(view[name + 2]);
    if (value > 0 && value < cheapestOther) cheapestOther = value;
  }
  if (cheapestOther === Infinity) return '<td class="gap muted">—</td>';
  const gap = mm - cheapestOther;
  // Same thresholds as the rules panel: +/-5 PLN stays neutral, stronger from 20 and 40 PLN.
  const absGap = gap < 0 ? -gap : gap;
  const size = absGap <= 500 ? 0 : absGap < 2000 ? 1 : absGap < 4000 ? 2 : 3;
  const tone = size ? (gap > 0 ? "positive-gap" : "negative-gap") + " gap-" + size : "";
  return '<td class="gap ' + tone + '"><span class="' + tone + '">' + formatGapCents(gap) + '</span></td>';
}

function buildRow(row, index, mode) {
  const automatic = row[2];
  const all = row[3];
  const view = mode === "all" ? all : automatic;
  return '<tr class="' + (index % 2 === 0 ? "even" : "odd")
    + '" data-location="' + escapeHtml(row[0])
    + '" data-location-type="' + row[1]
    + '" data-mm-state-automatic="' + automatic[15]
    + '" data-mm-state-all="' + all[15]
    + '" data-top1-high-automatic="' + automatic[16]
    + '" data-top1-high-all="' + all[16] + '">'
    + '<td class="location">' + escapeHtml(row[0]) + "</td>"
    + viewCell(mode, view[11], view[12], "", view[12])
    + viewCell(mode, view[13], view[15] === "missing" ? "muted" : "rank-cell")
    + viewCell(mode, view[14], view[15] === "missing" ? "muted" : "count-cell")
    + gapCell(view)
    + viewCell(mode, view[0], view[1])
    + viewCell(mode, view[2], view[3], view[4])
    + viewCell(mode, view[5], view[6] || (view[5] === "Brak oferty" ? "muted" : ""))
    + viewCell(mode, view[7], view[7] === "Brak oferty" ? "muted" : "")
    + viewCell(mode, view[8], view[9] || (view[8] === "Brak oferty" ? "muted" : ""))
    + viewCell(mode, view[10], view[10] === "Brak oferty" ? "muted" : "")
    + "</tr>";
}

function buildErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return "";
  const items = errors.map((error) => '<li><strong>' + escapeHtml(error.location || "Nieznana lokalizacja") + ":</strong> " + escapeHtml(error.error || error.message || error) + "</li>").join("");
  return '<details class="errors"><summary>Błędy (' + errors.length + ")</summary><ul>" + items + "</ul></details>";
}

const tableHeader = '<table aria-label="Porównanie cen: wszystkie wybrane scenariusze"><colgroup><col class="col-location"><col class="col-mm-rate"><col class="col-rank"><col class="col-count"><col class="col-gap"><col class="col-company"><col class="col-rate"><col class="col-company"><col class="col-rate"><col class="col-company"><col class="col-rate"></colgroup>'
    + '<thead><tr><th scope="col">Lokalizacja</th><th scope="col">MM PLN/d</th><th scope="col">Pozycja MM</th><th scope="col" title="Liczba pojedynczych ofert tańszych od oferty MM Cars Rental">Tańsze oferty</th><th scope="col" title="MM minus najtańszy konkurent w PLN za dobę. Bez tła: różnica do 5 PLN; mocniejszy kolor od 20 i 40 PLN.">MM − konk.</th><th scope="col">Top 1 firma</th><th scope="col">Top 1 PLN/d</th><th scope="col">Top 2 firma</th><th scope="col">Top 2 PLN/d</th><th scope="col">Top 3 firma</th><th scope="col">Top 3 PLN/d</th></tr></thead>';

function buildScenarioBody({ scenario, rows }, mode) {
  const [period, days = ""] = scenario.title.split(" · ");
  const errors = buildErrors(scenario.errors);
  return '<tbody class="scenario" style="--scenario-row-count: ' + rows.length + '" data-date="' + escapeHtml(scenario.date) + '" data-duration="' + escapeHtml(scenario.duration) + '">'
    + '<tr class="scenario-heading"><th scope="rowgroup" colspan="11"><h2>' + (days ? "<strong>" + escapeHtml(days) + "</strong> " : "") + "<span>" + escapeHtml(period) + "</span></h2></th></tr>"
    + rows.map((row, index) => buildRow(row, index, mode)).join("")
    + (errors ? '<tr class="scenario-errors"><td colspan="11">' + errors + '</td></tr>' : '')
    + '</tbody>';
}

if (typeof module !== "undefined") {
  module.exports = { escapeHtml, polishPlural, tableHeader, buildScenarioBody };
}
