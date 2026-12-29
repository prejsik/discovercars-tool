import { workbookRows, selectRates, selectReviews, readMarketRows, combineEvidence } from './price-evidence.mjs';
import {MATRIX_BANDS} from './band-matrix.mjs';

function requestOptions(signal) {
  signal?.throwIfAborted();
  const timeout=AbortSignal.timeout(60000);
  return {credentials:'same-origin',cache:'no-store',signal:signal?AbortSignal.any([signal,timeout]):timeout};
}

// The columns selectRates reads. The others would only take memory on a phone.
export const RATE_COLUMNS=['A','D','G','H','I','J','K','L','M','N'];
export function rateRows(bytes) {
  return workbookRows(bytes,'Sheet1',RATE_COLUMNS);
}
const parsers={
  workbook:bytes=>({rates:rateRows(bytes),reviews:workbookRows(bytes,'Recommendations Review')}),
  baseline:rateRows,
  market:readMarketRows,
  summary:bytes=>JSON.parse(new TextDecoder().decode(bytes)),
};

// The cache (a Map) keeps the parsed content of one verified file per kind,
// because reading a workbook takes seconds. One is enough: the server refuses
// every run except the current one. A cached value is never changed.
async function readSource(kind,context,request,{signal,cache}) {
  signal?.throwIfAborted();
  const source=kind==='market'?context.report:context.excel;
  const hash=kind==='market'?source.reportSha256:kind==='workbook'?source.files?.['rates-updated.xlsx']:kind==='baseline'?source.baselineSha256:context.summarySha256;
  const key=/^[a-f0-9]{64}$/.test(hash??'')?JSON.stringify([source.runId,source.revision,hash]):null;
  const cached=()=>{const entry=key===null?null:cache?.get(kind);return entry?.key===key?entry:null;};
  let bytes;
  if(!cached()) {
    bytes=await request(kind);signal?.throwIfAborted();
    if(key===null)return parsers[kind](bytes);
    const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
    signal?.throwIfAborted();
    if(digest!==hash)throw Object.assign(new Error('Źródło cen zmieniło się podczas odczytu. Odśwież panel.'),{status:409});
  }
  // Another query may have parsed the same file during this download.
  const ready=cached();
  if(ready&&!ready.bytes)return ready.value;
  bytes??=ready.bytes;
  cache?.delete(kind); // free the previous run before parsing the next one
  // Cell texts from XML workbooks are slices of the whole sheet XML; a copy lets that text go.
  // Market rows and JSON summaries are already fresh objects without sheet-XML slices.
  const parsed=parsers[kind](bytes);
  const value=kind==='workbook'||kind==='baseline'?structuredClone(parsed):parsed;
  // Report rows kept in memory make the first workbook read twice as slow (V8
  // garbage collection), so until then the report stays as verified bytes.
  cache?.set(kind,kind==='market'&&!cache.has('workbook')&&!cache.has('zones')?{key,bytes}:{key,value});
  return value;
}

// The server may answer with the rows of one zone, prepared by the daily run from
// the same two workbooks. Without them, or for other workbooks, null: read the workbooks.
function zoneRows(context,{zone,excelRunId},cache) {
  let kept=cache?.get('zones');
  if(kept?.run!==excelRunId)kept={run:excelRunId,rows:new Map()};
  const value=context.zoneRates??kept.rows.get(zone),{excel}=context;
  if(!value||value.zone!==zone||!value.workbookSha256||value.workbookSha256!==excel.files?.['rates-updated.xlsx']
    ||!value.baselineSha256||value.baselineSha256!==excel.baselineSha256
    ||![value.base?.rows,value.final?.rows,value.reviews].every(Array.isArray))return null;
  kept.rows.set(zone,value);cache?.set('zones',kept);
  const rates=({rows,date1904})=>Object.assign(rows,{date1904});
  return {base:rates(value.base),rates:rates(value.final),reviews:value.reviews};
}

export async function loadMarketEvidence(query,fetcher=(...args)=>fetch(...args),options={}) {
  const params=new URLSearchParams({mode:'market',reportRunId:query.reportRunId});
  async function request(kind) {
    const response=await fetcher(kind?`/api/report/price-source?${params}&kind=market`:`/api/report/prices?${params}`,requestOptions(options.signal));
    if(!response.ok){const body=await response.json().catch(()=>({}));throw Object.assign(new Error(body.error||'Nie można odczytać raportu rynku.'),{status:response.status});}
    return kind?new Uint8Array(await response.arrayBuffer()):response.json();
  }
  const context=await request();const rows=await readSource('market',context,request,options);
  if((await request()).signature!==context.signature) throw Object.assign(new Error('Raport zmienił się podczas odczytu. Odśwież panel.'),{status:409});
  return {...context,rows};
}

const selectMarket=(rows,query)=>rows.filter(row=>row.duration===query.duration&&row.location===query.location
  &&row.transmission===(query.transmission==='all'?'all':'automatic'))
  .map(row=>({date:row.date,mm:row.mm,competitor:row.competitor,provider:row.provider,rank:row.rankLabel}));

export async function loadPriceEvidence(query, fetcher=(...args)=>fetch(...args),options={}) {
  const params=new URLSearchParams(query);
  async function request(kind,extra='') {
    const url=kind?`/api/report/price-source?${params}&kind=${kind}`:`/api/report/prices?${params}${extra}`;
    const response=await fetcher(url,requestOptions(options.signal));
    if(!response.ok) {
      const data=await response.json().catch(()=>null);
      throw Object.assign(new Error(data?.error||`Odczyt źródła nie powiódł się (HTTP ${response.status}).`),{status:response.status});
    }
    return kind?new Uint8Array(await response.arrayBuffer()):response.json();
  }
  const {cache}=options,kept=cache?.get('zones');
  const known=cache?.has('workbook')||kept?.run===query.excelRunId&&kept.rows.has(query.zone);
  const context=await request(null,known?'':'&rates=zone');const {report,excel,location}=context;const warnings=[];
  const source=kind=>readSource(kind,context,request,options);
  const zone=zoneRows(context,query,cache);
  const {rates:finalRows,reviews:reviewRows}=zone??await source('workbook');
  let baseRows=[];let market=[];let changes=[];
  try {baseRows=zone?zone.base:await source('baseline');}
  catch(error){options.signal?.throwIfAborted();if(error.status===409)throw error;warnings.push('Nie potwierdzono historycznej bazy tego Excela. Nie zastąpiono jej obecną bazą.');}
  try {if(query.mode!=='matrix')market=selectMarket(await source('market'),{...query,location});}
  catch(error){options.signal?.throwIfAborted();if(error.status===409)throw error;warnings.push('Nie można odczytać cen rynkowych. Stawki i uzasadnienia z Excela są nadal dostępne.');}
  if(context.summarySha256) {
    try {
      const summary=await source('summary');
      if(summary.input_workbook_sha256!==excel.baselineSha256)throw new Error('different baseline');
      changes=Array.isArray(summary.changes)?summary.changes:[];
    } catch(error){options.signal?.throwIfAborted();if(error.status===409)throw error;warnings.push('Szczegóły liczbowe decyzji są niedostępne. Dostępne uzasadnienia pochodzą z arkusza rekomendacji.');}
  }
  if((await request()).signature!==context.signature)throw Object.assign(new Error('Wyniki zmieniły się podczas odczytu. Odśwież panel.'),{status:409});
  const dates=[...new Set([...report.startDates,...excel.startDates,...market.map(row=>row.date)])].sort();
  if(query.mode==='matrix')return {query,report,excel,warnings,location,bands:MATRIX_BANDS.map(([duration])=>{
    const selection={...query,duration};
    return {duration,rows:combineEvidence({dates,base:selectRates(baseRows,selection),final:selectRates(finalRows,selection),reviews:selectReviews(reviewRows,selection),changes,market:[],sameRun:report.runId===excel.runId,query:selection})};
  })};
  const base=selectRates(baseRows,query),final=selectRates(finalRows,query),reviews=selectReviews(reviewRows,query);
  return {query,report,excel,warnings,location,
    rows:combineEvidence({dates,base,final,reviews,changes,market,sameRun:report.runId===excel.runId,query}),
    baselineVerified:base.length>0,reviewCount:reviews.length};
}
