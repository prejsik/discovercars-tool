// GOOD TEST: caught mistakes in our code during local work (12.2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {strToU8,zipSync} from 'fflate';
import {PriceEvidenceReader} from '../server/price-evidence-reader.mjs';
import {ZONE_RATES_FILE} from '../server/reports.mjs';
import {writeZoneRates} from '../server/zone-rates.mjs';
import {loadPriceEvidence} from '../src/price-loader.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const row=(n,cells)=>`<row r="${n}">${Object.entries(cells).map(([c,v])=>typeof v==='number'?`<c r="${c}${n}"><v>${v}</v></c>`:`<c r="${c}${n}" t="inlineStr"><is><t>${v}</t></is></c>`).join('')}</row>`;
const sheet=rows=>`<worksheet><sheetData>${rows.map((cells,i)=>row(i+4,cells)).join('')}</sheetData></worksheet>`;
const book=(rates,reviews)=>zipSync(Object.fromEntries(Object.entries({
  'xl/workbook.xml':`<workbook xmlns:r="urn:r"><sheets><sheet name="Sheet1" r:id="r1"/>${reviews?'<sheet name="Recommendations Review" r:id="r2"/>':''}</sheets></workbook>`,
  'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml':sheet(rates),...(reviews?{'xl/worksheets/sheet2.xml':sheet(reviews)}:{}),
}).map(([name,text])=>[name,strToU8(text)])),{mtime:new Date('2000-01-01T00:00:00Z')}); // same bytes in every setup, whatever the clock says
const rate=(group,zone,start,end,value)=>({A:group,D:zone,G:start,H:end,J:value,K:value+1,L:value+2,M:value+3,N:value+4});
const tariff=(shift)=>[{A:'Klasa',D:'Zone'},
  rate('CDMV','KRLO','2026-11-04','2026-11-04',60+shift),rate('CDMV','WALO','2026-11-04','2026-11-05',70+shift),
  rate('CDMV','KRLO',46331,'2026-11-06',62.5+shift),rate('EDMV','KRLO','2026-11-04','2026-11-06',50+shift),
  rate('EDMV','KRLO','2026-11-05','2026-11-05',51+shift)]; // two rows for one day: no single rate, as in the workbook
const review=(zone,groups,band)=>({A:1,B:'applied',C:'Uwaga',E:zone,F:groups,G:'2026-11-04',H:band,N:1.2,O:'cap',P:'lowered',Q:'Flex',R:55.5,W:`Powód ${zone}`,X:'s',Y:'K5',Z:'2026-11-05'});
const locations=[{zones:['KRLO'],scraper_label:'Krakow'},{zones:['WALO'],scraper_label:'Warsaw'},{zones:['NOWA'],scraper_label:'New'}];

function setup(t,{generate=true,edit,published={}}={}) {
  const directory=mkdtempSync(join(tmpdir(),'zone-rates-'));t.after(()=>rmSync(directory,{recursive:true}));
  const save=(name,bytes)=>writeFileSync(join(directory,name),bytes),baseline=book(tariff(5)),workbook=book(tariff(0),[review('KRLO','CDMV, EDMV','3-4'),review('WALO','CDMV','2')]);
  const report=`<script type="application/json" id="report-data">${JSON.stringify({scenarios:[]})}</script>`;
  const summary=JSON.stringify({input_workbook_sha256:sha256(baseline),changes:[{zone:'KRLO',group:'CDMV',pickup_date:'2026-11-04',duration_min_days:3,duration_max_days:4,new_rate:61,predicted_site_rate:73,reason:'Zapisana decyzja'}]});
  save('baseline.xlsx',baseline);save('rates-updated.xlsx',workbook);save('report.html',report);save('excel-rate-update-summary.json',summary);
  save('run-manifest.json',JSON.stringify({run_id:'123',git_sha:'a'.repeat(40),generated_at:'2026-11-03T12:00:00Z',source_started_at:'2026-11-03T09:00:00Z',start_dates:['2026-11-04','2026-11-05','2026-11-06'],durations:[3],status:'success',
    baseline:{workbook_sha256:sha256(baseline)},excel_files:{'rates-updated.xlsx':sha256(workbook)},report_html_sha256:sha256(report),excel_summary_sha256:sha256(summary)}));
  const generateNow=()=>writeZoneRates(directory,join(directory,'baseline.xlsx'));
  if(generate)generateNow();
  const manifest=()=>JSON.parse(readFileSync(join(directory,'run-manifest.json')));
  if(edit){const value=manifest();edit(value);save('run-manifest.json',JSON.stringify(value));}
  const upstream=[],asked=[];
  const reader=new PriceEvidenceReader(()=>({json:async()=>({locations}),baselineBytes:async()=>new Uint8Array(baseline)}),async url=>{
    const name=new URL(url).pathname.split('/').at(-1);upstream.push(name);
    if(published[name])return published[name](readFileSync(join(directory,name)));
    try{return new Response(readFileSync(join(directory,name)));}catch{return new Response('',{status:404});}
  });
  const transport=async url=>{
    const {pathname,searchParams}=new URL(url,'https://panel.example'),input={...Object.fromEntries(searchParams),duration:Number(searchParams.get('duration'))};
    asked.push(input.kind??'context');return reader.read(input,pathname.endsWith('/price-source'));
  };
  return {directory,manifest,generateNow,upstream,asked,transport};
}
const query={zone:'KRLO',group:'CDMV',duration:3,transmission:'all',reportRunId:'123',excelRunId:'123'};
const workbooks=asked=>asked.filter(kind=>['workbook','baseline'].includes(kind));

test('branch rows from the daily run give the same answers as both workbooks, without downloading them',async t=>{
  const fast=setup(t),old=setup(t,{generate:false}),fastCache=new Map(),oldCache=new Map();
  for(const zone of ['KRLO','WALO','KRLO'])for(const group of ['CDMV','EDMV'])for(const change of [{duration:1},{duration:2},{duration:3},{duration:6},{duration:9},{duration:30},{mode:'matrix'}]){
    const input={...query,zone,group,...change};
    const expected=await loadPriceEvidence(input,old.transport,{cache:oldCache});
    assert.deepEqual(await loadPriceEvidence(input,fast.transport,{cache:fastCache}),expected,JSON.stringify(input));
    assert.deepEqual(expected.warnings,[]);
  }
  const {rows}=await loadPriceEvidence(query,fast.transport,{cache:fastCache});
  assert.deepEqual(rows.map(item=>[item.baseline,item.importRate]),[[66,61],[68.5,63.5],[68.5,63.5]]);
  assert.equal(rows[0].decision.reason,'Zapisana decyzja');
  assert.deepEqual(workbooks(old.asked),['workbook','baseline']);assert.deepEqual(workbooks(fast.asked),[]);
  assert.equal(fast.upstream.filter(name=>name===ZONE_RATES_FILE).length,1,'The server keeps the archive of the current run');
});

for(const [name,options] of Object.entries({
  'an older run without the archive':{generate:false},
  'an archive that was not published':{published:{[ZONE_RATES_FILE]:()=>new Response('',{status:404})}},
  'a damaged archive':{published:{[ZONE_RATES_FILE]:bytes=>{bytes[bytes.length>>1]^=1;return new Response(bytes);}}},
  'an archive cut in the middle':{published:{[ZONE_RATES_FILE]:bytes=>new Response(bytes.subarray(0,bytes.length>>1))}},
  'a lost connection to the archive':{published:{[ZONE_RATES_FILE]:()=>{throw new TypeError('network');}}},
  'an archive made from another workbook':{edit:value=>{value.panel_zone_rates.workbook_sha256='b'.repeat(64);}},
  'an archive made from another baseline':{edit:value=>{value.panel_zone_rates.baseline_sha256='b'.repeat(64);}},
  'an archive in an unknown format':{edit:value=>{value.panel_zone_rates.version=2;}},
  'a verified archive that is not a zip':{edit:value=>{value.panel_zone_rates.sha256=sha256('x');},published:{[ZONE_RATES_FILE]:()=>new Response('x')}},
}))test(`${name} leaves the reader exactly as before`,async t=>{
  t.mock.method(console,'warn',()=>{});
  const {transport,asked}=setup(t,options),old=setup(t,{generate:false}),cache=new Map();
  for(const input of [query,{...query,mode:'matrix'},{...query,zone:'WALO'}])
    assert.deepEqual(await loadPriceEvidence(input,transport,{cache}),await loadPriceEvidence(input,old.transport));
  assert.deepEqual(workbooks(asked),['workbook','baseline']);
});

test('a branch that is in no workbook still ends in the workbooks',async t=>{
  t.mock.method(console,'warn',()=>{});
  const fast=setup(t),old=setup(t,{generate:false}),input={...query,zone:'NOWA'};
  assert.deepEqual(await loadPriceEvidence(input,fast.transport),await loadPriceEvidence(input,old.transport));
  assert.deepEqual(workbooks(fast.asked),['workbook','baseline']);
});

for(const [name,edit] of Object.entries({
  zone:rows=>{rows.zone='WALO';},workbook:rows=>{rows.workbookSha256='b'.repeat(64);},baseline:rows=>{rows.baselineSha256=undefined;},shape:rows=>{delete rows.final;},
}))test(`the browser does not trust rows with a wrong ${name}`,async t=>{
  const {transport,asked}=setup(t),old=setup(t,{generate:false}),cache=new Map();
  const spoiled=async url=>{const response=await transport(url);if(!url.includes('rates=zone'))return response;const data=await response.json();edit(data.zoneRates);return Response.json(data);};
  assert.deepEqual(await loadPriceEvidence(query,spoiled,{cache}),await loadPriceEvidence(query,old.transport));
  assert.deepEqual(workbooks(asked),['workbook','baseline']);assert.equal(cache.has('zones'),false);
});

test('rows kept from one run are never used for another one',async t=>{
  const {transport}=setup(t),cache=new Map();
  await loadPriceEvidence(query,transport,{cache});
  const next=async url=>{const response=await transport(url.replaceAll('RunId=124','RunId=123'));if(!url.startsWith('/api/report/prices?'))return response;
    const data=await response.json();data.excel.runId='124';data.excel.files['rates-updated.xlsx']='b'.repeat(64);return Response.json(data);};
  await assert.rejects(loadPriceEvidence({...query,reportRunId:'124',excelRunId:'124'},next,{cache}),error=>error.status===409);
  assert.equal((await loadPriceEvidence(query,transport,{cache})).rows[0].importRate,61);
});

test('a run published between the two checks is still refused',async t=>{
  const {transport}=setup(t);let contexts=0;
  await assert.rejects(loadPriceEvidence(query,async url=>{
    const response=await transport(url);if(!url.startsWith('/api/report/prices?')||++contexts<2)return response;
    return Response.json({...await response.json(),signature:'new run'});
  }),error=>error.status===409);
});

test('a failed preparation changes neither the manifest nor the workbooks',t=>{
  for(const spoil of [
    directory=>writeFileSync(join(directory,'baseline.xlsx'),book(tariff(9))),
    directory=>rmSync(join(directory,'rates-updated.xlsx')),
    directory=>{const bytes=strToU8('not a workbook'),path=join(directory,'run-manifest.json'),value=JSON.parse(readFileSync(path));
      writeFileSync(join(directory,'rates-updated.xlsx'),bytes);value.excel_files['rates-updated.xlsx']=sha256(bytes);writeFileSync(path,JSON.stringify(value));},
  ]){
    const {directory,generateNow}=setup(t,{generate:false});spoil(directory);
    const read=()=>readdirSync(directory).map(name=>[name,sha256(readFileSync(join(directory,name)))]);
    const before=read();assert.throws(generateNow);assert.deepEqual(read(),before);
  }
});
