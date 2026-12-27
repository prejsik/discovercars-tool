// GOOD TEST: caught mistakes in our code during local work (12.2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import {zipSync,strToU8} from 'fflate';
import {priceFixture} from './price-fixture.mjs';
import {loadPriceEvidence,loadMarketEvidence,RATE_COLUMNS} from '../src/price-loader.mjs';
import {MATRIX_BANDS} from '../src/band-matrix.mjs';
import {selectRates} from '../src/price-evidence.mjs';

const query={zone:'KRLO',group:'CDMV',duration:3,transmission:'automatic',reportRunId:'123',excelRunId:'123'};

test('changing filters reuses read files but always rechecks publication context',async()=>{
  const transport=await priceFixture({transportOnly:true}),calls=[];const cache=new Map();
  const fetcher=(url,options)=>{calls.push(url);return transport(url,options);};
  const first=await loadPriceEvidence(query,fetcher,{cache});
  const second=await loadPriceEvidence({...query,duration:4},fetcher,{cache});
  assert.equal(first.rows[0].importRate,63);assert.equal(second.rows[0].importRate,63);
  assert.equal(calls.filter(url=>url.startsWith('/api/report/prices?')).length,4);
  for(const kind of ['workbook','baseline','market','summary'])assert.equal(calls.filter(url=>url.endsWith(`kind=${kind}`)).length,1,kind);
  const market=await loadMarketEvidence({reportRunId:'123'},fetcher,{cache});
  assert.equal(market.rows[0].mm,80);
  assert.equal(calls.filter(url=>url.endsWith('kind=market')).length,1);
});

test('abort during a source read stops further downloads instead of becoming a warning',async()=>{
  const transport=await priceFixture({transportOnly:true});const controller=new AbortController(),calls=[];
  const fetcher=async(url,options)=>{
    calls.push(url);
    if(url.endsWith('kind=baseline')){controller.abort();throw controller.signal.reason;}
    return transport(url,options);
  };
  await assert.rejects(loadPriceEvidence(query,fetcher,{signal:controller.signal}),error=>error.name==='AbortError');
  assert.equal(calls.some(url=>url.endsWith('kind=market')),false);
});

test('cached files never bypass changed publication detection',async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map();
  await loadPriceEvidence(query,transport,{cache});
  let contexts=0;
  await assert.rejects(loadPriceEvidence(query,async(url,options)=>{
    const response=await transport(url,options);
    if(url.startsWith('/api/report/prices?')&&++contexts===2){const data=await response.json();return Response.json({...data,signature:'new run'});}
    return response;
  },{cache}),error=>error.status===409);
});

test('a changed hash cannot read cached rows or poison the cached file',async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map();
  await loadPriceEvidence(query,transport,{cache});let downloads=0;
  await assert.rejects(loadPriceEvidence(query,async(url,options)=>{
    const response=await transport(url,options);
    if(url.startsWith('/api/report/prices?')){const data=await response.json();data.excel.files['rates-updated.xlsx']='f'.repeat(64);return Response.json(data);}
    if(url.endsWith('kind=workbook'))downloads++;
    return response;
  },{cache}),error=>error.status===409);
  assert.equal(downloads,1);
  assert.equal((await loadPriceEvidence(query,transport,{cache})).rows[0].importRate,63);
});

const KINDS=['workbook','baseline','market','summary'];
const setHash=(context,kind,hash)=>{
  if(kind==='workbook')context.excel.files['rates-updated.xlsx']=hash;
  if(kind==='baseline')context.excel.baselineSha256=hash;
  if(kind==='market')context.report.reportSha256=hash;
  if(kind==='summary')context.summarySha256=hash;
};
const isContext=url=>url.startsWith('/api/report/prices?');
// Changes the publication context the panel server would send.
const withContext=(transport,edit)=>async(url,options)=>{
  const response=await transport(url,options);if(!isContext(url))return response;
  const context=await response.json();edit(context);return Response.json(context);
};
const kinds=calls=>calls.filter(url=>!isContext(url)).map(url=>new URL(url,'https://x').searchParams.get('kind'));

test('a second selection does not parse any file again',async t=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map();let context;
  await loadPriceEvidence(query,withContext(transport,value=>{context=value;}),{cache});
  // Reading a workbook, report or summary always starts by decoding its bytes.
  const decode=t.mock.method(TextDecoder.prototype,'decode');
  const contextOnly=async url=>{assert.ok(isContext(url),`Downloaded again: ${url}`);return {ok:true,json:async()=>structuredClone(context)};};
  assert.equal((await loadPriceEvidence({...query,duration:4},contextOnly,{cache})).rows[0].importRate,63);
  assert.equal((await loadPriceEvidence({...query,group:'EDMV'},contextOnly,{cache})).rows[0].importRate,null);
  assert.equal((await loadPriceEvidence({...query,mode:'matrix'},contextOnly,{cache})).bands.length,MATRIX_BANDS.length);
  assert.equal((await loadMarketEvidence({mode:'market',reportRunId:'123'},contextOnly,{cache})).rows[0].mm,80);
  assert.equal(decode.mock.callCount(),0,'A file was parsed again');
});

test('a report opened first is kept as bytes until the workbook is read, then as rows',async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map(),calls=[];
  const fetcher=(url,options)=>{calls.push(url);return transport(url,options);};
  const market={mode:'market',reportRunId:'123'};
  const first=await loadMarketEvidence(market,fetcher,{cache});
  assert.ok(cache.get('market').bytes);assert.equal(cache.get('market').value,undefined);
  await loadPriceEvidence({...query,mode:'matrix'},fetcher,{cache});
  assert.ok(cache.get('market').bytes);
  assert.equal((await loadPriceEvidence(query,fetcher,{cache})).rows[0].mm,80);
  assert.equal(cache.get('market').bytes,undefined);assert.equal(cache.get('market').value.length,first.rows.length);
  assert.deepEqual((await loadMarketEvidence(market,fetcher,{cache})).rows,first.rows);
  assert.equal(kinds(calls).filter(kind=>kind==='market').length,1);
});

test('no view changes a cached row, and cached answers equal fresh ones',async()=>{
  const transport=await priceFixture({transportOnly:true});
  const freeze=value=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)){Object.freeze(value);Object.values(value).forEach(freeze);}return value;};
  // Modules are strict, so any write to a frozen cached value throws.
  const cache=new class extends Map {set(key,value){return super.set(key,freeze(value));}}();
  for(let round=0;round<2;round++)for(const change of [{},{duration:4},{group:'EDMV'},{transmission:'all'},{mode:'matrix'},{mode:'market'}]){
    const input={...query,...change},load=input.mode==='market'?loadMarketEvidence:loadPriceEvidence;
    const cached=await load(input,transport,{cache});
    assert.deepEqual(cached,await load(input,transport),JSON.stringify(change));
    assert.deepEqual(cached.warnings??[],[]);
  }
});

test('every column that rate selection reads is kept',()=>{
  const used=new Set();
  const row=new Proxy({A:'CDMV',D:'KRLO',G:'2026-11-04',H:'2026-11-05'},{get(target,column){used.add(column);return target[column];}});
  for(let duration=1;duration<=35;duration++)selectRates([row],{...query,duration});
  assert.deepEqual([...used].sort(),RATE_COLUMNS);
});

test('kept rows still read numeric dates of a 1904 workbook',async()=>{
  const sheet='<worksheet><sheetData><row r="5"><c r="A5" t="str"><v>CDMV</v></c><c r="D5" t="str"><v>KRLO</v></c><c r="G5"><v>44868</v></c><c r="H5"><v>44869</v></c><c r="K5"><v>51.5</v></c></row></sheetData></worksheet>';
  const workbook=zipSync(Object.fromEntries(Object.entries({
    'xl/workbook.xml':'<workbook xmlns:r="urn:r"><workbookPr date1904="1"/><sheets><sheet name="Sheet1" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>','xl/worksheets/sheet1.xml':sheet,
  }).map(([name,text])=>[name,strToU8(text)])));
  const hash=Buffer.from(await crypto.subtle.digest('SHA-256',workbook)).toString('hex');
  const transport=await priceFixture({transportOnly:true}),cache=new Map();
  const fetcher=withContext(async(url,options)=>url.endsWith('kind=workbook')?new Response(workbook):transport(url,options),context=>setHash(context,'workbook',hash));
  for(let i=0;i<2;i++)assert.equal((await loadPriceEvidence(query,fetcher,{cache})).rows[0].importRate,51.5);
});

test('only one read file of each kind is kept when runs change',async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map(),calls=[];
  const run=id=>withContext((url,options)=>{calls.push(url);return transport(url,options);},context=>{context.report.runId=id;context.excel.runId=id;});
  for(const id of ['201','202','203','201'])assert.equal((await loadPriceEvidence(query,run(id),{cache})).rows[0].importRate,63);
  assert.deepEqual([...cache.keys()].sort(),['baseline','market','summary','workbook']);
  assert.equal(kinds(calls).length,16,'Another run never reuses rows of the previous one');
});

test('the previous run is released before the next one is parsed',async()=>{
  const transport=await priceFixture({transportOnly:true});let held;
  const cache=new class extends Map {set(key,value){if(key==='workbook')held=this.has(key);return super.set(key,value);}}();
  await loadPriceEvidence(query,transport,{cache});
  await loadPriceEvidence(query,withContext(transport,context=>{context.excel.runId='999';}),{cache});
  assert.equal(held,false);
});

for(const kind of KINDS)for(const hash of kind==='summary'?['A'.repeat(64)]:[undefined,'unknown'])test(`a ${kind} without a valid hash (${hash}) is never cached`,async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map(),calls=[];
  const fetcher=withContext((url,options)=>{calls.push(url);return transport(url,options);},context=>setHash(context,kind,hash));
  for(let i=0;i<2;i++)assert.equal((await loadPriceEvidence(query,fetcher,{cache})).rows[0].importRate,63);
  assert.equal(cache.has(kind),false);
  assert.equal(kinds(calls).filter(name=>name===kind).length,2);
});

for(const kind of KINDS)test(`a ${kind} that cannot be read leaves nothing behind and the next read recovers`,async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map();
  const broken=new TextEncoder().encode('not a readable file'),hash=Buffer.from(await crypto.subtle.digest('SHA-256',broken)).toString('hex');
  const damaged=withContext(async(url,options)=>url.endsWith(`kind=${kind}`)?new Response(broken):transport(url,options),context=>setHash(context,kind,hash));
  if(kind==='workbook')await assert.rejects(loadPriceEvidence(query,damaged,{cache}));
  else assert.ok((await loadPriceEvidence(query,damaged,{cache})).warnings.length>0);
  assert.equal(cache.has(kind),false);
  const next=await loadPriceEvidence(query,transport,{cache});
  assert.equal(next.rows[0].importRate,63);assert.deepEqual(next.warnings,[]);
});

for(const kind of KINDS)test(`cancelling while the ${kind} downloads keeps only complete files`,async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map(),controller=new AbortController();
  await assert.rejects(loadPriceEvidence(query,async(url,options)=>{
    const response=await transport(url,options);
    if(url.endsWith(`kind=${kind}`))controller.abort();
    return response;
  },{cache,signal:controller.signal}),error=>error.name==='AbortError');
  assert.deepEqual([...cache.keys()],KINDS.slice(0,KINDS.indexOf(kind)));
  assert.deepEqual(await loadPriceEvidence(query,transport,{cache}),await loadPriceEvidence(query,transport));
});

test('two queries at once do not disturb each other when one is cancelled',async()=>{
  const transport=await priceFixture({transportOnly:true}),cache=new Map(),controller=new AbortController();
  let release;const held=new Promise(resolve=>{release=resolve;});
  const cancelled=loadPriceEvidence(query,async(url,options)=>{if(url.endsWith('kind=baseline'))await held;return transport(url,options);},{cache,signal:controller.signal});
  const other=loadPriceEvidence({...query,duration:4},transport,{cache});
  assert.equal((await other).rows[0].importRate,63);
  controller.abort();release();
  await assert.rejects(cancelled,error=>error.name==='AbortError');
  assert.equal((await loadPriceEvidence(query,transport,{cache})).rows[0].importRate,63);
});
