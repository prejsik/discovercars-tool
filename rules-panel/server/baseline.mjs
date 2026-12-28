import { unzipSync, strFromU8 } from 'fflate';
import { xml as parse } from '../src/price-evidence.mjs';
import { decodeBase64 } from './base64.mjs';
import { PanelError } from './workspace-service.mjs';

export const MAX_BASELINE_BYTES = 8 * 1024 * 1024;
const fail = message => { throw new PanelError(422, message); };
const clean = value => String(value ?? '').trim();

const xml = (bytes, handlers = {}, fast) => parse(bytes, { doctype: () => fail('Plik zawiera niedozwolone deklaracje XML.'), ...handlers }, fast);

// Matches one plain cell, or the step from one plain row to the next, in exactly the layouts of our files: openpyxl and
// Excel (no prefix) and OpenXML (x:). Only printable ASCII without & < >: the strict parser reads everything else.
const plainCells = (p, height) => new RegExp(String.raw`<${p}c r="([A-Z]+[1-9]\d*)"(?: s="(\d+)")?(?: t="(n|s|str|inlineStr)")?`
  + String.raw`(?: ?/>|><${p}v>([ -%'-;=?-~]*)</${p}v></${p}c>|><${p}is><${p}t>([ -%'-;=?-~]*)</${p}t></${p}is></${p}c>)`
  + String.raw`|</${p}row><${p}row r="(\d+)"(?: s="\d+"| spans="\d+:\d+")?(?: hidden="1")?${height}>`, 'y');
// Excel adds a row height under a prefix of its own, so it is plain only after a row where the parser accepted that prefix.
const layouts = new Map(['', 'x'].flatMap(prefix => ['', 'x14ac:dyDescent'].map(height =>
  [`${prefix} ${height}`, plainCells(prefix && 'x:', height && String.raw`(?: ${height}="[\d.]+")?`)])));

const hasNamespace = ns => {
  for (const key in ns) if (Object.hasOwn(ns, key)) return true;
  return false;
};

// Reads a part with the strict parser, but takes runs of plain cells itself: `plain` gets each match, in file order.
function xmlWithPlainCells(bytes, { opentag, closetag, ...handlers } = {}, plain) {
  const open = [];
  let rowNext = null;
  xml(bytes, { ...handlers,
    opentag: node => {
      // A root <row> (open.length === 0 before push) must never skip </row><row>, or saxes misses multi-root XML.
      // A namespace declared on one row does not reach the next; check node.ns once on opentag, not per cell.
      const next = open.length >= 1 && node.local === 'row' && !hasNamespace(node.ns)
        ? layouts.get(`${node.prefix} ${node.attributes['x14ac:dyDescent'] ? 'x14ac:dyDescent' : ''}`) ?? null
        : null;
      open.push(next);
      rowNext = next;
      opentag?.(node);
    },
    closetag: node => {
      open.pop();
      rowNext = open.length >= 2 ? open.at(-1) : null;
      closetag?.(node);
    },
  }, (text, at) => {
    if (!rowNext) return at;
    rowNext.lastIndex = at;
    if (!plain) while (rowNext.test(text)) at = rowNext.lastIndex;
    else for (let match; (match = rowNext.exec(text)); at = rowNext.lastIndex) plain(match);
    return at;
  });
}
const attr = (node, name) => Object.values(node.attributes).find(item => item.name === name || item.local === name)?.value;

function dateValue(value, date1904, numericAllowed = false) {
  const text = clean(value);
  let result;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    if (!numericAllowed) return null;
    const serial = Number(text);
    if (serial < 1 || serial > 200000 || !Number.isInteger(serial)) return null;
    result = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 30) + serial * 86400000).toISOString().slice(0, 10);
  } else if (/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z?)?$/.test(text)) result = text.slice(0, 10);
  else {
    const match = text.match(/^(\d{2})-(\d{2})-(\d{2}|\d{4})$/);
    if (match) result = `${match[3].length === 2 ? '20' : ''}${match[3]}-${match[2]}-${match[1]}`;
  }
  if (!result || !Number.isFinite(Date.parse(result)) || new Date(result).toISOString().slice(0, 10) !== result) return null;
  return result;
}

export function validateBaselineBytes(filename, bytes) {
  if (typeof filename !== 'string' || !/\.xlsx$/i.test(filename) || filename.length > 240 || /[\x00-\x1f\\/]/.test(filename)) fail('Wybierz plik Excel .xlsx.');
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BASELINE_BYTES) fail('Plik jest pusty lub przekracza 8 MB.');
  return bytes;
}

export function decodeBaseline(input) {
  if (!input || typeof input.filename !== 'string' || !/\.xlsx$/i.test(input.filename) || input.filename.length > 240 || /[\x00-\x1f\\/]/.test(input.filename)) fail('Wybierz plik Excel .xlsx.');
  if (typeof input.content !== 'string' || input.content.length > Math.ceil(MAX_BASELINE_BYTES / 3) * 4 || /[\t\n\f\r ]/.test(input.content)) fail('Nieprawidlowy plik lub rozmiar przekraczajacy 8 MB.');
  let bytes;
  try { bytes = decodeBase64(input.content); }
  catch {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.content)) fail('Nieprawidlowy plik lub rozmiar przekraczajacy 8 MB.');
    fail('Nieprawidlowe kodowanie pliku.');
  }
  if (!bytes.length || bytes.length > MAX_BASELINE_BYTES) fail('Plik jest pusty lub przekracza 8 MB.');
  return bytes;
}

/**
 * Validates a rate workbook and returns its coverage summary.
 * `requiredPackage` (e.g. 'INCLUSIVE FP') rejects a workbook whose A1 title (`...packages: <name>`) names another package;
 * pass it only for a newly uploaded file, so a stored baseline can always be replaced.
 */
export async function inspectBaseline(bytes, documents, { allowUnknownZones = false, requiredPackage } = {}) {
  let files;
  let expanded = 0;
  const names = new Set();
  try {
    files = unzipSync(bytes, { filter: entry => {
      if (names.has(entry.name) || entry.name.includes('..') || entry.name.startsWith('/')) fail('Nieprawidlowa struktura archiwum XLSX.');
      names.add(entry.name); expanded += entry.originalSize;
      if (expanded > 64 * 1024 * 1024 || names.size > 1000) fail('Plik jest zbyt zlozony do kontroli w panelu.');
      if (/vbaProject|externalLinks/i.test(entry.name)) fail('Plik zawiera makra lub zewnetrzne polaczenia.');
      return /\.xml$|\.rels$|\.vml$/.test(entry.name);
    } });
    for (const data of Object.values(files)) xmlWithPlainCells(data);
  } catch (error) { if (error instanceof PanelError) throw error; fail('Plik XLSX jest uszkodzony. Otworz go w Excelu i zapisz ponownie.'); }
  for (const name of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels']) if (!files[name]) fail('Brakuje wymaganych czesci pliku XLSX.');
  const defaultTypes = new Map(); const overrideTypes = new Map();
  xml(files['[Content_Types].xml'], { opentag: node => {
    if (node.local === 'Default') defaultTypes.set(attr(node, 'Extension'), attr(node, 'ContentType'));
    if (node.local === 'Override') overrideTypes.set(attr(node, 'PartName'), attr(node, 'ContentType'));
  } });
  const contentType = part => overrideTypes.has(`/${part}`) ? overrideTypes.get(`/${part}`) : defaultTypes.get(part.slice(part.lastIndexOf('.') + 1));
  if (contentType('xl/workbook.xml') !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml') fail('Brak prawidlowej deklaracji skoroszytu XLSX.');
  for (const [name, data] of Object.entries(files)) if (name.endsWith('.rels')) {
    const base = `https://xlsx.invalid/${name.slice(0, name.lastIndexOf('_rels/'))}`;
    xml(data, { opentag: node => {
      if (node.local !== 'Relationship' || attr(node, 'TargetMode') === 'External') return;
      const target = attr(node, 'Target');
      if (!target) fail('Puste powiazanie wewnatrz XLSX.');
      const resolved = new URL(target, base);
      if (resolved.origin !== 'https://xlsx.invalid' || !names.has(resolved.pathname.slice(1))) fail('Plik XLSX odwoluje sie do brakujacego elementu.');
    } });
  }
  let sheetId;
  let date1904 = false;
  xml(files['xl/workbook.xml'], { opentag: node => {
    if (node.local === 'sheet' && attr(node, 'name') === 'Sheet1') sheetId = attr(node, 'r:id');
    if (node.local === 'workbookPr') date1904 = ['1', 'true'].includes(attr(node, 'date1904'));
  } });
  if (!sheetId) fail('Brak arkusza Sheet1.');
  let target;
  xml(files['xl/_rels/workbook.xml.rels'], { opentag: node => {
    if (node.local === 'Relationship' && attr(node, 'Id') === sheetId && attr(node, 'TargetMode') !== 'External' && attr(node, 'Type') === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet') target = attr(node, 'Target');
  } });
  const sheetPath = target?.startsWith('/') ? target.slice(1) : `xl/${target}`;
  if (!files[sheetPath] || contentType(sheetPath) !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml') fail('Nie mozna odczytac arkusza Sheet1.');
  const formats = new Map(); const dateStyles = []; const stack = [];
  if (files['xl/styles.xml']) xml(files['xl/styles.xml'], {
    opentag: node => {
      if (node.local === 'numFmt') formats.set(Number(attr(node, 'numFmtId')), attr(node, 'formatCode'));
      if (node.local === 'xf' && stack.at(-1) === 'cellXfs') {
        const id = Number(attr(node, 'numFmtId'));
        const format = (formats.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
        dateStyles.push([14, 15, 16, 17, 22].includes(id) || /[dy]/i.test(format));
      }
      stack.push(node.local);
    }, closetag: () => { stack.pop(); },
  });
  const strings = [];
  if (files['xl/sharedStrings.xml']) {
    let value = ''; let capture = false;
    xml(files['xl/sharedStrings.xml'], {
      opentag: node => { if (node.local === 'si') value = ''; if (node.local === 't') capture = true; },
      text: text => { if (capture) value += text; },
      closetag: node => { if (node.local === 't') capture = false; if (node.local === 'si') strings.push(value); },
    });
  }
  const groups = new Set(); const zones = new Set(); const pairs = new Set();
  const expectedGroups = [...new Set([...documents.excel.apply_groups, ...documents.excel.excluded_groups])];
  const expectedZones = (documents.locations.locations ?? documents.locations).flatMap(location => location.zones);
  const knownZones = new Set([...expectedZones, ...(documents.excel.fixed_import_zones ?? [])]);
  const headers = ['Group', 'Description', 'Rate code', 'Zone', 'Booking start date', 'Booking end date', 'Pickup start date', 'Pickup end date', ...Array(6).fill('Per day')];
  const minimums = [1, 2, 3, 5, 8, 21]; const maximums = [1, 2, 4, 7, 20, 35];
  let row = {}; let rowDateStyles = {}; let rowNumber; let cell; let column; let type; let style; let value = ''; let capture = false; let formula = false;
  let rowCount = 0; let firstDate; let lastDate; let previousRow = 0; const seenHeaders = new Set(); let packageTitle = ''; let packageChecked = !requiredPackage;
  // A1 reads "Rental rates for packages: INCLUSIVE FP"; checked before any row so a wrong package names itself.
  const checkPackage = () => {
    packageChecked = true;
    if (packageTitle.replace(/^.*:/, '').trim().toUpperCase() !== requiredPackage.toUpperCase()) {
      fail(`To nie jest cennik pakietu ${requiredPackage}. Komorka A1: "${packageTitle || '(pusta)'}". Wybierz plik ${requiredPackage}.`);
    }
  };
  // The same few dates repeat in every row, so each one is read once (bounded for adversarial sheets).
  const MAX_KNOWN_DATES = 4096;
  const knownDates = { true: new Map(), false: new Map() };
  const readDate = (value, styled) => {
    const known = knownDates[styled === true];
    if (known.has(value)) return known.get(value);
    const parsed = dateValue(value, date1904, styled);
    if (known.size < MAX_KNOWN_DATES) known.set(value, parsed);
    return parsed;
  };
  const consumeRow = () => {
    if (rowNumber === 1) packageTitle = clean(row.A);
    else if (!packageChecked) checkPackage();
    if ([2, 3, 4].includes(rowNumber)) {
      seenHeaders.add(rowNumber);
      if (rowNumber === 4 && headers.some((header, index) => clean(row[String.fromCharCode(65 + index)]) !== header)) fail('Uklad kolumn nie odpowiada plikowi importowemu (A-N).');
      if (rowNumber < 4 && (rowNumber === 2 ? minimums : maximums).some((days, index) => Number(row[String.fromCharCode(73 + index)]) !== days)) fail('Nieprawidlowe przedzialy najmu. Wymagane: 1, 2, 3-4, 5-7, 8-20, 21-35.');
    }
    if (rowNumber < 5 || Object.values(row).every(value => clean(value) === '')) return;
    const group = clean(row.A); const zone = clean(row.D);
    if (!expectedGroups.includes(group)) fail(`Nieznana klasa ${group || '(pusta)'} w wierszu ${rowNumber}. Najpierw uzgodnij klasy w zasadach.`);
    if (!knownZones.has(zone) && !(allowUnknownZones === true && /^[A-Z0-9]{2,12}$/.test(zone))) fail(`Nieznana lokalizacja ${zone || '(pusta)'} w wierszu ${rowNumber}.`);
    const dates = Object.fromEntries(['E', 'F', 'G', 'H'].map(column => [column, readDate(row[column], rowDateStyles[column])]));
    for (const column of ['E', 'F', 'G', 'H']) if (!dates[column]) fail(`Nieprawidlowa data w ${column}${rowNumber}.`);
    const pickup = dates.G; const end = dates.H;
    if (pickup > end || dates.E > dates.F) fail(`Poczatek okresu jest pozniejszy od konca w wierszu ${rowNumber}.`);
    for (const column of ['I', 'J', 'K', 'L', 'M', 'N']) if (!clean(row[column]) || !Number.isFinite(Number(row[column])) || Number(row[column]) <= 0) fail(`Brak dodatniej stawki w ${column}${rowNumber}.`);
    if ((documents.excel.omitted_group_zones?.[zone] ?? []).includes(group)) fail(`Klasa ${group} jest wykluczona z lokalizacji ${zone}.`);
    groups.add(group); zones.add(zone); pairs.add(`${group}/${zone}`); rowCount++;
    if (!firstDate || pickup < firstDate) firstDate = pickup;
    if (!lastDate || end > lastDate) lastDate = end;
  };
  // The parser and the plain cells go through the same steps, so both give the same refusals in the same order.
  const openRow = number => {
    row = {}; rowDateStyles = {}; rowNumber = Number(number);
    if (!Number.isInteger(rowNumber) || rowNumber <= previousRow) fail('Nieprawidlowa kolejnosc wierszy arkusza.');
    previousRow = rowNumber;
  };
  const openCell = (address, cellType, cellStyle) => {
    cell = address; type = cellType; style = Number(cellStyle ?? 0); value = ''; formula = false;
    const parts = /^([A-Z]+)([1-9]\d*)$/.exec(cell ?? '');
    if (!parts || Number(parts[2]) !== rowNumber) fail('Nieprawidlowe adresy komorek.');
    column = parts[1];
  };
  const closeCell = () => {
    if (formula) fail(`Formula w ${cell}. Baza musi zawierac wartosci.`);
    if (Object.hasOwn(row, column)) fail('Nieprawidlowe adresy komorek.');
    if (type === 's' && strings[Number(value)] === undefined) fail(`Nieprawidlowy tekst w ${cell}.`);
    row[column] = type === 's' ? strings[Number(value)] : value;
    rowDateStyles[column] = (!type || type === 'n') && dateStyles[style] === true;
  };
  xmlWithPlainCells(files[sheetPath], {
    opentag: node => {
      if (node.local === 'row') openRow(attr(node, 'r'));
      if (node.local === 'c') openCell(attr(node, 'r'), attr(node, 't'), attr(node, 's'));
      if (node.local === 'f') formula = true;
      if (node.local === 'v' || node.local === 't') capture = true;
    },
    text: text => { if (capture) value += text; },
    closetag: node => {
      if (node.local === 'v' || node.local === 't') capture = false;
      if (node.local === 'c') closeCell();
      if (node.local === 'row') consumeRow();
    },
  }, ([, address, cellStyle, cellType, number, text = number, nextRow]) => {
    if (nextRow !== undefined) { consumeRow(); openRow(nextRow); return; }
    openCell(address, cellType, cellStyle);
    if (text !== undefined) { value = text; capture = false; }
    closeCell();
  });
  if (!rowCount || seenHeaders.size !== 3) fail('Brak kompletnych naglowkow lub stawek w Sheet1.');
  if (!packageChecked) checkPackage();
  const missing = [...expectedGroups.filter(group => !groups.has(group)), ...expectedZones.filter(zone => !zones.has(zone))];
  if (missing.length) fail(`Brakuje klas/lokalizacji: ${missing.join(', ')}.`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return { sha256: [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join(''), rowCount, groups: [...groups].sort(), zones: [...zones].sort(), pairs: [...pairs].sort(), firstDate, lastDate,
    ...(allowUnknownZones === true ? { unknownZones: [...zones].filter(zone => !knownZones.has(zone)).sort() } : {}) };
}

export const removedBaselinePairs = (next, previous) => previous.pairs.filter(pair => !next.pairs.includes(pair)).sort();

const missingMessage = missing => `W porownaniu z obecna baza brakuje: ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ` oraz ${missing.length - 12} kolejnych` : ''}.`;

// A pair (class/location) may leave the baseline only when the director confirmed exactly this list.
export function compareBaselineCoverage(next, previous, acceptedRemovedPairs) {
  const missing = removedBaselinePairs(next, previous);
  if (!missing.length) return [];
  const accepted = Array.isArray(acceptedRemovedPairs) && acceptedRemovedPairs.every(pair => typeof pair === 'string')
    ? [...new Set(acceptedRemovedPairs)].sort() : null;
  if (accepted?.length === missing.length && accepted.every((pair, index) => pair === missing[index])) return missing;
  if (accepted?.length) fail(`Lista potwierdzonych usuniec nie zgadza sie z plikiem. ${missingMessage(missing)} Sprawdz plik ponownie.`);
  fail(missingMessage(missing));
}
