// Optional shortcut for the first pick of a branch. The daily run writes the rows
// of every zone, read by the panel's own reader, to one archive with one small file
// per zone. It holds nothing that the two published price lists do not contain.
// usage: node zone-rates.mjs <output directory> <baseline workbook>
import {createHash} from 'node:crypto';
import {readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import {strToU8,zipSync} from 'fflate';
import {workbookRows} from '../src/price-evidence.mjs';
import {rateRows} from '../src/price-loader.mjs';
import {ZONE_RATES_FILE,ZONE_RATES_VERSION} from './reports.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
function byZone(rows,column) {
  const zones=new Map();
  for(const row of rows) {
    if(!/^[A-Z0-9]{2,8}$/.test(row[column]??''))continue;
    if(!zones.has(row[column]))zones.set(row[column],[]);
    zones.get(row[column]).push(row);
  }
  return zones;
}

export function buildZoneRates(workbook,baseline) {
  const workbookSha256=sha256(workbook),baselineSha256=sha256(baseline);
  const base=rateRows(baseline),final=rateRows(workbook);
  const baseZones=byZone(base,'D'),finalZones=byZone(final,'D'),reviewZones=byZone(workbookRows(workbook,'Recommendations Review'),'E');
  const files={};
  for(const zone of [...new Set([...baseZones.keys(),...finalZones.keys(),...reviewZones.keys()])].sort()) {
    const value={zone,workbookSha256,baselineSha256,base:{date1904:base.date1904,rows:baseZones.get(zone)??[]},
      final:{date1904:final.date1904,rows:finalZones.get(zone)??[]},reviews:reviewZones.get(zone)??[]};
    const text=JSON.stringify(value);
    if(!isDeepStrictEqual(JSON.parse(text),value))throw new Error(`Rows of ${zone} cannot be saved without a change.`);
    files[`${zone}.json`]=strToU8(text);
  }
  if(!Object.keys(files).length)throw new Error('No zones in the workbooks.');
  return zipSync(files,{mtime:new Date('2000-01-01T00:00:00Z')});
}

export function writeZoneRates(directory,baselinePath) {
  const manifestPath=join(directory,'run-manifest.json'),manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  const workbook=new Uint8Array(readFileSync(join(directory,'rates-updated.xlsx'))),baseline=new Uint8Array(readFileSync(baselinePath));
  const workbookSha256=sha256(workbook),baselineSha256=sha256(baseline);
  if(manifest.excel_files?.['rates-updated.xlsx']!==workbookSha256||manifest.baseline?.workbook_sha256!==baselineSha256)throw new Error('The manifest describes other workbooks.');
  const archive=buildZoneRates(workbook,baseline);
  writeFileSync(join(directory,ZONE_RATES_FILE),archive);
  // The manifest changes last and in one move: a failure before it leaves the run as it was.
  manifest.panel_zone_rates={version:ZONE_RATES_VERSION,sha256:sha256(archive),workbook_sha256:workbookSha256,baseline_sha256:baselineSha256};
  writeFileSync(`${manifestPath}.tmp`,`${JSON.stringify(manifest,null,2)}\n`);
  renameSync(`${manifestPath}.tmp`,manifestPath);
  return archive.length;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)console.log(`${ZONE_RATES_FILE}: ${writeZoneRates(process.argv[2],process.argv[3])} bytes`);
