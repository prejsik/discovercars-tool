// Used twice: reportHtml.js calls these functions to write the first tables into the file,
// and inlines this source into the page, which renders every later view with the same code.
function polishPlural(value, one, few, many) {
  const number = Math.abs(Number(value));
  if (number === 1) return one;
  const lastDigit = number % 10;
  const lastTwoDigits = number % 100;
  return lastDigit >= 2 && lastDigit <= 4 && !(lastTwoDigits >= 12 && lastTwoDigits <= 14) ? few : many;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusTitleForClass(className) {
  const classes = String(className || "").split(/\s+/);
  if (classes.includes("mm-top1-gap-30")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o co najmniej 30 PLN/d.";
  if (classes.includes("mm-top1-gap-20")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o 20-29,99 PLN/d.";
  if (classes.includes("mm-top1-gap")) return "MM Cars Rental jest Top1; kolejna firma jest droższa o 10-19,99 PLN/d.";
  if (classes.includes("mm-close")) return "MM Cars Rental jest do 10 PLN/d od wyższej pozycji.";
  if (classes.includes("mm")) return "Oferta MM Cars Rental.";
  return "";
}

function viewSpan(mode, content, className = "", title = "") {
  const classes = ["offer-view", "offer-view-" + mode, className].filter(Boolean).join(" ");
  const resolvedTitle = title || statusTitleForClass(className);
  const safeContent = escapeHtml(content);
  const titleAttributes = resolvedTitle
    ? ' title="' + escapeHtml(resolvedTitle) + '" aria-label="' + safeContent + ". " + escapeHtml(resolvedTitle) + '"'
    : "";
  // Column headers already name the unit; other currencies stay visible.
  const visibleContent = safeContent.replace(/ PLN\/d$/, '<span class="unit"> PLN/d</span>');
  return '<span class="' + classes + '"' + titleAttributes + ">" + visibleContent + "</span>";
}

function viewCell(mode, content, className = "", title = "", cellClass = "") {
  return '<td class="view-cell ' + cellClass + '">'
    + viewSpan(mode, content, className, title)
    + "</td>";
}

// Compare the displayed daily PLN amounts in grosze. Other currencies
// and missing quotes are not comparable. The embedded report stays unchanged.
function gapCell(view) {
  function grosze(text) {
    const match = String(text).replace(/\s/g, "").match(/^(\d+),(\d{2})PLN\/d$/);
    return match ? Number(match[1] + match[2]) : null;
  }
  const mm = grosze(view[11]);
  // buildReportView already marks MM in the class field after each name.
  const others = [0,5,8]
    .filter(name => view[name] && !view[name + 1])
    .map(name => grosze(view[name + 2])).filter(value => value > 0);
  if (!(mm > 0) || !others.length) return '<td class="gap muted">—</td>';
  const gap = mm - Math.min(...others);
  // Same thresholds as the rules panel: +/-5 PLN stays neutral, stronger from 20 and 40 PLN.
  const size = Math.abs(gap) <= 500 ? 0 : Math.abs(gap) < 2000 ? 1 : Math.abs(gap) < 4000 ? 2 : 3;
  const tone = size ? (gap > 0 ? "positive-gap" : "negative-gap") + " gap-" + size : "";
  const value = (gap / 100).toLocaleString("pl-PL", {signDisplay:"exceptZero",minimumFractionDigits:2,maximumFractionDigits:2});
  return '<td class="gap ' + tone + '"><span class="' + tone + '">' + value + '</span></td>';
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
