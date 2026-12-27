// GOOD TEST: caught mistakes in our code during local work (12.2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { SaxesParser } from 'saxes';
import { workbookRows, selectRates, readMarket, readMarketRows, combineEvidence } from '../src/price-evidence.mjs';
import { loadPriceEvidence } from '../src/price-loader.mjs';
import { PriceEvidenceReader } from '../server/price-evidence-reader.mjs';
import { priceFixture } from './price-fixture.mjs';
const {buildReportData}=createRequire(import.meta.url)('../../src/reportHtml.js');

for(const failure of ['automatic-absence','timeout','both','extraction-failure'])test(`both market readers agree on real report errors: ${failure}`,()=>{
  const location='Gdansk Airport (GDN)';
  const offer=(provider_name,rate)=>({location,provider_name,total_price:rate*3,rental_days:3,currency:'PLN'});
  const mm=offer('MM Cars Rental',70),other=offer('Competitor',60);
  const empty={top_3:[],mm_cars_rental:null},all={top_3:[other,mm],mm_cars_rental:mm};
  const absence={location,error:`No automatic offers available for location "${location}".`};
  const timeout={location,error:'timeout'};
  const errors=failure==='automatic-absence'?[absence]:failure==='both'?[absence,timeout]:failure==='timeout'?[timeout]
    :[{location,error:'No automatic offers could be extracted from the results page.'}];
  const data=buildReportData({locations:[location],scenarios:[{start_date:'2026-11-13',rental_days:3,
    offer_views_by_location:{[location]:{automatic:empty,all}},errors}]});
  const bytes=strToU8(`<script type="application/json" id="report-data">${JSON.stringify(data)}</script>`);
  for(const transmission of ['automatic','all']){
    const valid=transmission==='all'&&failure==='automatic-absence';
    const overview=readMarketRows(bytes).find(row=>row.transmission===transmission);
    const detail=readMarket(bytes,{location,duration:3,transmission})[0];
    assert.equal(overview.marketConfirmed,valid);
    assert.equal(detail.mm,valid?70:null);
    assert.equal(detail.competitor,valid?60:null);
    for(const field of ['mm','competitor','provider'])assert.equal(detail[field],overview[field],field);
    assert.equal(detail.rank,overview.rankLabel);
  }
});

test('browser reader and private source endpoints bind workbook, report, baseline and summary hashes',async()=>{
  const result=await priceFixture();
  assert.equal(result.rows[0].baseline,65);assert.equal(result.rows[0].importRate,63);
  assert.equal(result.rows[0].competitor,74);assert.equal(result.rows[0].predicted,73);
  assert.deepEqual(result.warnings,[]);
  await assert.rejects(priceFixture({wrongWorkbook:true}),error=>error.status===409);
  await assert.rejects(priceFixture({changeDuringRead:true}),error=>error.status===409);
  const unverified=await priceFixture({wrongBaseline:true});
  assert.equal(unverified.rows[0].baseline,null);assert.equal(unverified.warnings.length,1);
});

const zip = sheet => zipSync(Object.fromEntries(Object.entries({
  'xl/workbook.xml':'<workbook xmlns:r="urn:r"><sheets><sheet name="Sheet1" r:id="r1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml':sheet,
}).map(([key,value])=>[key,strToU8(value)])));
const cell=(ref,value)=>`<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const row={A:'CDMV',D:'KRLO',G:'2026-11-01',H:'2026-12-31',K:60};
const query={zone:'KRLO',group:'CDMV',duration:3};
test('read all workbook rows including hidden filtered rows, without changing bytes',()=>{
  const bytes=zip(`<worksheet><sheetData><row r="5" hidden="1">${Object.entries(row).map(([k,v])=>cell(k+'5',v)).join('')}</row></sheetData></worksheet>`);
  const before=bytes.slice();
  assert.equal(workbookRows(bytes,'Sheet1')[0].K,'60');
  assert.deepEqual(bytes,before);
});
test('select exact group, zone and duration column and preserve full source interval',()=>{
  assert.deepEqual(selectRates([row,{...row,A:'PDAH',K:250}],query),[{start:'2026-11-01',end:'2026-12-31',rate:60}]);
});
test('extract market as data only and keep automatic and all-car offers separate',()=>{
  const auto=['Flex','','74,00 PLN/d','','','MM Cars Rental','','80,00 PLN/d','','','Brak oferty','80,00 PLN/d','','Top 2'];
  const all=[...auto];all[2]='70,00 PLN/d';
  const html=`<script type="application/json" id="report-data">${JSON.stringify({scenarios:[{date:'2026-11-04',duration:'3',rows:[['Krakow Airport (KRK)','airport',auto,all]]}]})}</script>`;
  assert.equal(readMarket(strToU8(html),{location:'Krakow Airport (KRK)',duration:3,transmission:'automatic'})[0].competitor,74);
  assert.equal(readMarket(strToU8(html),{location:'Krakow Airport (KRK)',duration:3,transmission:'all'})[0].competitor,70);
});
test('ambiguous base intervals never become a made-up rate; different run market never proves a decision',()=>{
  const result=combineEvidence({dates:['2026-11-04'],base:[{start:'2026-11-01',end:'2026-12-31',rate:60},{start:'2026-11-04',end:'2026-11-04',rate:70}],final:[{start:'2026-11-01',end:'2026-12-31',rate:65}],market:[{date:'2026-11-04',mm:80,competitor:74}],reviews:[],changes:[],sameRun:false,query});
  assert.equal(result[0].baseline,null);
  assert.equal(result[0].importRate,65);
  assert.equal(result[0].predicted,null);
  assert.equal(result[0].decision,null);
});
test('group-specific saved explanation wins, null prices stay null, no recalibration',()=>{
  const changes=[{zone:'KRLO',group:'CDMV',pickup_date:'2026-11-04',duration_min_days:3,duration_max_days:4,old_rate:60,new_rate:63,predicted_site_rate:73,minimum_rate_pln_day:30,controlling_duration_days:4,reason:'Saved reason'}];
  const out=combineEvidence({dates:['2026-11-04'],base:[],final:[{start:'2026-11-04',end:'2026-11-04',rate:63}],market:[],reviews:[],changes,sameRun:true,query});
  assert.equal(out[0].predicted,73);assert.equal(out[0].decision.reason,'Saved reason');assert.equal(out[0].mm,null);
});
test('reject XML entity declarations and missing workbook metadata',()=>{
  assert.throws(()=>workbookRows(zip('<!DOCTYPE x><worksheet/>'),'Sheet1'));
  assert.throws(()=>workbookRows(zipSync({}),'Sheet1'));
});

// The fast path may only take cells that the XML parser would read the same way.
// `reference` is the reader without the fast path: the parser sees every cell.
const book=(sheet,meta='')=>zipSync(Object.fromEntries(Object.entries({
  'xl/workbook.xml':`<workbook xmlns:r="urn:r">${meta}<sheets><sheet r:id="r1" name="Sheet1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Target="worksheets/sheet1.xml" Id="r1"/></Relationships>',
  'xl/sharedStrings.xml':'<x:sst xmlns:x="urn:m"><x:si><x:t>zero</x:t></x:si><x:si><x:r><x:t>Krak</x:t></x:r><x:r><x:t>ów &amp; ok</x:t></x:r></x:si></x:sst>',
  'xl/worksheets/sheet1.xml':sheet,
}).map(([key,value])=>[key,strToU8(value)])),{level:0});
const sheetOf=(rows,p='')=>`<${p}worksheet xmlns${p&&':'+p.slice(0,-1)}="urn:m" xmlns:q="urn:q"><${p}sheetData>${rows}</${p}sheetData></${p}worksheet>`;
function parsed(xml,strings=['zero','Kraków & ok']) {
  const rows=[];let row={},ref,type,value='',formula=false,capture=false;
  const parser=new SaxesParser({xmlns:true});
  parser.on('doctype',()=>{throw new Error('doctype');});
  parser.on('text',text=>{if(capture)value+=text;});
  parser.on('opentag',({local,attributes})=>{
    if(local==='row')row={};
    if(local==='c'){ref=attributes.r?.value.replace(/\d/g,'');type=attributes.t?.value;value='';formula=false;}
    if(local==='f')formula=true;
    if(local==='v'||local==='t')capture=true;
  });
  parser.on('closetag',({local})=>{
    if(local==='v'||local==='t')capture=false;
    if(local==='c'&&ref)row[ref]=formula?null:type==='s'?strings[Number(value)]:['inlineStr','str','d'].includes(type)?value:value===''?null:Number(value);
    if(local==='row')rows.push(row);
  });
  parser.write(xml.replace(/^\ufeff/,'')).close();
  return rows;
}
const reference=xml=>{try{return parsed(xml).map(Object.entries);}catch{return 'refused';}};
const outcome=xml=>{try{return [...workbookRows(book(xml),'Sheet1')].map(Object.entries);}catch{return 'refused';}};
const plainRows=p=>`<${p}row r="5" spans="1:4"><${p}c r="A5" s="4" t="s"><${p}v>1</${p}v></${p}c><${p}c r="B5"><${p}v>1.5</${p}v></${p}c><${p}c r="C5" t="n" /></${p}row><${p}row r="6" s="2"><${p}c r="D6" s="1" t="inlineStr"><${p}is><${p}t> a "b", c's</${p}t></${p}is></${p}c><${p}c r="E6" s="1" /><${p}c r="AF6"><${p}v>-2</${p}v></${p}c></${p}row><${p}row r="7"/>`;
test('plain cells keep their exact values for every supported layout and namespace prefix',()=>{
  const expected=[[['A','Kraków & ok'],['B',1.5],['C',null]],[['D',' a "b", c\'s'],['E',null],['AF',-2]],[]];
  for(const p of ['','x:','a.b:']){
    assert.deepEqual(outcome(sheetOf(plainRows(p),p)),expected,p);
    assert.deepEqual(reference(sheetOf(plainRows(p),p)),expected,p);
    // Every cell in this sheet must take the fast path, or the damage below proves nothing.
    const {seen}=parserText(()=>workbookRows(book(sheetOf(plainRows(p),p)),'Sheet1'));
    for(const ref of ['A5','B5','C5','D6','E6','AF6'])assert.equal(seen.includes(`"${ref}"`),p==='a.b:',`${p}${ref}`);
  }
  for(const [meta,date1904] of [['',false],['<workbookPr date1904="1"/>',true],["<workbookPr codeName='a' date1904='true'/>",true],['<workbookPr date1904="0"/>',false]])
    assert.equal(workbookRows(book(sheetOf(plainRows('')),meta),'Sheet1').date1904,date1904);
});
test('unusual but valid cells between plain ones are read by the XML parser',()=>{
  const v=(cell,before='',after='')=>outcome(sheetOf(`<row r="1"><c r="A1"><v>1</v></c>${before}${cell}${after}<c r="C1"><v>3</v></c></row><row r="2"><c r="A2"><v>4</v></c></row>`));
  const reads=(cell,value,...rest)=>assert.deepEqual(v(cell,...rest),[[['A',1],...(value===undefined?[]:[['B',value]]),['C',3]],[['A',4]]],cell);
  const inline=text=>`<c r="B1" t="inlineStr"><is>${text}</is></c>`;
  reads(inline('<t>a &lt; b &amp; &#65;&#x1F697;</t>'),'a < b & A🚗');
  reads(inline('<r><rPr><b/></rPr><t>rich</t></r><r><t> text</t></r>'),'rich text');
  reads(inline('<t>a\r\nb\rc</t>'),'a\nb\nc');
  reads(inline('<t>a > b</t>'),'a > b');
  reads(inline('<t xml:space="preserve"> żółć 🚗 </t>'),' żółć 🚗 ');
  reads('<c r="B1"></c>',null);
  reads('<c r="B1" t="b"><v>1</v></c>',1);
  reads('<c r="B1"><v>1.5E-3</v></c>',0.0015);
  reads('<c r="B1"><v>007</v></c>',7);
  reads(inline('<t>a<!-- <c r="Z1"><v>9</v></c> -->b</t>'),'ab');
  reads(inline('<t>a<![CDATA[</c>]]>b</t>'),'ab'); // CDATA was never captured; unchanged
  reads('<c r="B1"><f>A1+1</f><v>2</v></c>',null);
  reads('<c r="B1" t="e"><v>#N/A</v></c>',NaN);
  reads("<c t='s' s='2' r='B1'><v>1</v></c>",'Kraków & ok');
  reads('<c r="B1" q:note="a>b" t="str"><v>x</v></c>','x');
  reads('<c><v>7</v></c>',undefined);
  reads('<c r="B1"><v>2</v></c>',2,'<!-- <row r="8"> </c> -->\r\n','<?note <row> </c>?>');
  assert.deepEqual(outcome('\ufeff<?xml version="1.0"?>'+sheetOf('<row r="1" ht="15" customHeight="1"><c r="A1"><v>1</v></c></row>')),[[['A',1]]]);
  // Legal XML that no spreadsheet program writes: rows and cells in odd places.
  const same=(xml,expected)=>{assert.deepEqual(outcome(xml),reference(xml),xml);if(expected)assert.deepEqual(outcome(xml),expected,xml);};
  same(sheetOf('<row><c r="A1"><row><c r="B1"><v>1</v></c></row><v>2</v></c></row>'));
  same(sheetOf('<row><c r="A1"><v>5<row><c r="B1"><v>1</v></c></row>7</v></c></row>'));
  same(sheetOf('<row r="1"><c r="A1"><v>1</v></c ><!-- </c><c r="B1"><v>9</v></c> --></row>'),[[['A',1]]]);
  same(sheetOf('<row r="1"><is><c r="A1" q:n="1"></c></row><row r="2"></is></row>'),'refused');
  for(const end of ['\u0085','\u2028'])
    same('<?xml version="1.1"?>'+sheetOf(`<row r="1"><c r="A1" t="str"><v>a${end}b</v></c></row>`),[[['A','a\nb']]]);
});
test('damage inside a run of plain cells is refused, never skipped',()=>{
  const good=sheetOf(plainRows('x:'),'x:');
  const damaged=(from,to)=>{assert.ok(good.includes(from),from);return good.replace(from,to);};
  const text='c\'s</x:t>';
  for(const [from,to] of [['1.5</x:v>','1.5'],['1.5','1&5'],['1.5','1&nbsp;5'],['1.5','1\u00015'],['1.5','1]]>5'],['1.5','1<5'],
    [text,'c&s</x:t>'],[text,'c&nbsp;s</x:t>'],[text,'c\u0001s</x:t>'],[text,'c\uffffs</x:t>'],[text,'c]]>s</x:t>'],[text,'c<s</x:t>'],
    ['</x:c><x:c r="C5"','<x:c r="C5"'],['</x:c><x:c r="C5"','</x:v><x:c r="C5"'],['</x:row><x:row r="6"','</x:row></x:row><x:row r="6"'],['<x:c r="E6"','<x:c r="E6" r="F6"'],
    ['<x:c r="E6" s="1"','<x:c r="E6" s="1" s="1"'],['<x:c r="E6"','<x:c r="E6"t="n"'],['<x:c r="E6"','<x:c r="E6" u:s="1"'],['<x:c r="E6"','<!DOCTYPE x><x:c r="E6"']])
    assert.equal(outcome(damaged(from,to)),'refused',to);
  assert.equal(outcome(sheetOf('<zz:row r="1"><zz:c r="A1"><zz:v>1</zz:v></zz:c></zz:row>')),'refused');
  assert.equal(outcome(sheetOf('<x:row xmlns:x="urn:m" r="1"><x:c r="A1"><x:v>1</x:v></x:c></x:row><x:row r="2"></x:row>')),'refused');
  assert.equal(outcome(sheetOf(plainRows('a.b:'),'a.b:').replace('<a.b:c r="E6" s="1" />','<aXb:c r="E6" s="1" />')),'refused');
  for(let end=good.indexOf('<x:row');end<good.length;end++)assert.equal(outcome(good.slice(0,end)),'refused',`cut at ${end}`);
});
test('every inserted fragment gives the same result with and without the fast path',()=>{
  const good=sheetOf(plainRows('x:'),'x:');
  for(const token of ['<','>','"','&','&#65;',']]>','\r','\u0001','\u0085','é','x:','</x:c>','</x:row>','<x:row r="9">','<x:row xmlns:x="urn:o">','<x:f>1</x:f>','<![CDATA[7]]>',' r="Z9"',' s="1"',' t="str"'])
    for(let at=good.indexOf('<x:row');at<=good.length;at+=1){
      const sheet=good.slice(0,at)+token+good.slice(at);
      assert.deepEqual(outcome(sheet),reference(sheet),`${JSON.stringify(token)} at ${at}`);
    }
});
test('multi-byte text and rows across read blocks, and one very long cell, stay intact',()=>{
  const cells=Array.from({length:9000},(_,i)=>`<row r="${i+1}"><c r="A${i+1}" t="inlineStr"><is><t>ż🚗${i}</t></is></c>${i%700?'':`<c r="B${i+1}" t="str"><v>&amp;${i}</v></c>`}</row>`).join('');
  const rows=workbookRows(book(sheetOf(cells)),'Sheet1');
  assert.equal(rows.length,9000);
  rows.forEach((row,i)=>assert.deepEqual(row,i%700?{A:`ż🚗${i}`}:{A:`ż🚗${i}`,B:`&${i}`}));
  const long='ż'.repeat(3_000_000);
  assert.equal(workbookRows(book(sheetOf(`<row r="1"><c r="A1" t="str"><v>${long}</v></c></row>`)),'Sheet1')[0].A===long,true);
});
test('oversized archives are refused before the sheet is unpacked',()=>{
  const many=zipSync(Object.fromEntries(Array.from({length:1001},(_,i)=>[`f${i}`,new Uint8Array(1)])),{level:0});
  assert.throws(()=>workbookRows(many,'Sheet1'),/zbyt duży/);
  // A small archive that declares 96 MB + 1 byte in its directory.
  const big=Buffer.from(book(sheetOf('')));
  big.writeUInt32LE(96*1024*1024+1,big.lastIndexOf(Buffer.from('PK\x01\x02'))+24);
  assert.throws(()=>workbookRows(big,'Sheet1'),/zbyt duży/);
});
test('report and summary travel as compressible text, workbooks as binary, and hashes match after gzip in transit',async()=>{
  const digest=async bytes=>Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex');
  const rate=value=>book(sheetOf(`<row r="5">${cell('A5','CDMV')}${cell('D5','KRLO')}${cell('G5','2026-11-04')}${cell('H5','2026-12-31')}<c r="K5"><v>${value}</v></c></row>`));
  const values=['Flex','','74,00 PLN/d','','','MM Cars Rental','','80,00 PLN/d','','','Brak oferty','80,00 PLN/d','','Top 2'];
  const baseline=rate(65);
  const files={'rates-updated.xlsx':rate(63),'report.html':strToU8(`<!doctype html><p>Zażółć</p><script type="application/json" id="report-data">${JSON.stringify({scenarios:[{date:'2026-11-04',duration:'3',rows:[['Krakow Airport (KRK)','airport',values,values]]}]})}</script>`)};
  files['excel-rate-update-summary.json']=strToU8(JSON.stringify({input_workbook_sha256:await digest(baseline),changes:[]}));
  const manifest={run_id:'123',git_sha:'a'.repeat(40),generated_at:'2026-11-03T12:00:00Z',source_started_at:'2026-11-03T09:00:00Z',start_dates:['2026-11-04'],durations:[3],status:'success',
    baseline:{workbook_sha256:await digest(baseline)},excel_files:{'rates-updated.xlsx':await digest(files['rates-updated.xlsx'])},report_html_sha256:await digest(files['report.html']),excel_summary_sha256:await digest(files['excel-rate-update-summary.json'])};
  const upstream=async url=>{const name=new URL(url).pathname.split('/').at(-1);return name==='run-manifest.json'?Response.json(manifest):new Response(files[name]);};
  const reader=new PriceEvidenceReader(()=>({json:async()=>({locations:[{zones:['KRLO'],scraper_label:'Krakow Airport (KRK)'}]}),baselineBytes:async()=>baseline}),upstream);
  const types={};
  // Stands in for Cloudflare: gzips text and JSON on the way out.
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://panel');const input={...Object.fromEntries(url.searchParams),duration:Number(url.searchParams.get('duration'))};
    const response=await reader.read(input,url.pathname.endsWith('/price-source'));const body=Buffer.from(await response.arrayBuffer());
    const type=response.headers.get('content-type');const zip=/^(text\/plain|application\/json)/.test(type);
    if(input.kind)types[input.kind]=[type,response.headers.get('cache-control')];
    res.writeHead(response.status,{'Content-Type':type,...(zip?{'Content-Encoding':'gzip'}:{})}).end(zip?gzipSync(body):body);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const result=await loadPriceEvidence({...query,transmission:'automatic',reportRunId:'123',excelRunId:'123'},(url,options)=>fetch(`http://127.0.0.1:${server.address().port}${url}`,options));
    assert.deepEqual(result.warnings,[]);
    assert.deepEqual([result.rows[0].baseline,result.rows[0].importRate,result.rows[0].competitor],[65,63,74]);
  }finally{server.closeAllConnections();server.close();}
  const cache='private, no-store';
  assert.deepEqual(types,{workbook:['application/octet-stream',cache],baseline:['application/octet-stream',cache],
    market:['text/plain; charset=utf-8',cache],summary:['application/json; charset=utf-8',cache]});
});

// Collects what the fast path leaves to the XML parser: no timing, so no noise.
function parserText(read) {
  const {write}=SaxesParser.prototype;let seen='';
  SaxesParser.prototype.write=function(chunk){seen+=chunk??'';return write.call(this,chunk);};
  try{const rows=read();return {rows,seen};}finally{SaxesParser.prototype.write=write;}
}
const sharedStrings=xml=>{
  const strings=[];let value='',capture=false;const parser=new SaxesParser({xmlns:true});
  parser.on('text',text=>{if(capture)value+=text;});
  parser.on('opentag',({local})=>{if(local==='si')value='';if(local==='t')capture=true;});
  parser.on('closetag',({local})=>{if(local==='t')capture=false;if(local==='si')strings.push(value);});
  parser.write(xml).close();return strings;
};
// If one of these fails after a new workbook was saved, first compare the cells.
// Equal cells but a high parser share mean: correct, but slow on phones again.
for(const [name,file,sheet,part,cells] of [
  ['current baseline (OpenXML)','input/mm-cars-rental-rates-inclusive-fp.xlsx','Sheet1','xl/worksheets/sheet1.xml',100000],
  ['published recommendations (openpyxl)','manual-reports/morning-2026-08-21--2026-09-09/recommendations-2026-08-21--2026-09-09.xlsx','Recommendations Review','xl/worksheets/sheet3.xml',10000],
])test(`real workbook: ${name}, every cell equals the XML parser and the fast path is in use`,()=>{
  const bytes=new Uint8Array(readFileSync(new URL(`../../${file}`,import.meta.url)));
  const parts=unzipSync(bytes,{filter:({name})=>[part,'xl/sharedStrings.xml'].includes(name)});
  const xml=strFromU8(parts[part]);
  const expected=parsed(xml,parts['xl/sharedStrings.xml']?sharedStrings(strFromU8(parts['xl/sharedStrings.xml'])):[]);
  const {rows,seen}=parserText(()=>workbookRows(bytes,sheet));
  assert.equal(rows.length,expected.length);let compared=0;
  for(let i=0;i<rows.length;i++){
    const keys=Object.keys(expected[i]);compared+=keys.length;
    if(keys.join()!==Object.keys(rows[i]).join()||keys.some(key=>!Object.is(rows[i][key],expected[i][key])))assert.deepEqual(rows[i],expected[i],`row ${i+1}`);
  }
  assert.ok(compared>cells,`only ${compared} cells compared`);
  assert.ok(seen.length<xml.length/4,`parser still reads ${seen.length} of ${xml.length} characters`);
});
