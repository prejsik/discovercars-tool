// GOOD TEST: guards the 2.12.2026 incident, a price list of another rate package used as the base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { SaxesParser } from 'saxes';
import { inspectBaseline, decodeBaseline, compareBaselineCoverage } from '../server/baseline.mjs';
import { readSnapshot } from '../server/snapshot.mjs';
import { GitHubRepository } from '../worker/github.mjs';

const documents = { excel: { apply_groups:['CDMV'], excluded_groups:['FVMD'], omitted_group_zones:{} }, locations:{ locations:[{zones:['KRLO']}] } };
const cell = (address, value) => `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;
function fixture(edit = value => value, extra = {}) {
  const headers=['Group','Description','Rate code','Zone','Booking start date','Booking end date','Pickup start date','Pickup end date',...Array(6).fill('Per day')];
  const row = (number, values) => `<row r="${number}">${values.map((value,index)=>cell(`${String.fromCharCode(65+index)}${number}`,value)).join('')}</row>`;
  const sheet=edit(`<worksheet><sheetData>${row(2,['Min days','','','','Date format:','','','',1,2,3,5,8,21])}${row(3,['Max days','','','','dd-MM-yy','','','',1,2,4,7,20,35])}${row(4,headers)}${row(5,['CDMV','','','KRLO','27-04-26','16-11-26','16-10-26','16-10-26',35,35,35,40,40,100])}${row(6,['FVMD','','','KRLO','27-04-26','16-11-26','16-10-26','16-10-26',400,400,400,400,400,400])}</sheetData></worksheet>`);
  return zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml':'<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    'xl/workbook.xml':'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>',
    'xl/worksheets/sheet1.xml':sheet,...extra,
  }).map(([name,value])=>[name,strToU8(value)])));
}
test('actual baseline preserves all hidden/filtered rows, classes, zones and hash', async () => {
  const snapshot = await readSnapshot();
  const summary = await inspectBaseline(await readFile(new URL('../../input/mm-cars-rental-rates-inclusive-fp.xlsx',import.meta.url)),snapshot.documents);
  assert.equal(summary.sha256,snapshot.baseline.sha256);
  const manifest=JSON.parse(await readFile(new URL('../../input/baseline-manifest.json',import.meta.url),'utf8'));
  assert.deepEqual(summary,manifest.coverage);
});
test('valid workbook produces scope and accepts unchanged complete coverage', async () => {
  const summary=await inspectBaseline(fixture(),documents);
  assert.equal(summary.rowCount,2); assert.equal(summary.firstDate,'2026-10-16');
  compareBaselineCoverage(summary,summary);
  assert.throws(()=>compareBaselineCoverage(summary,{pairs:['CDMV/WA2']}),/CDMV\/WA2/);
  assert.deepEqual(compareBaselineCoverage(summary,{pairs:['CDMV/WA2',...summary.pairs]},['CDMV/WA2']),['CDMV/WA2']);
  assert.throws(()=>compareBaselineCoverage(summary,{pairs:['CDMV/WA2','FVMD/WA2']},['CDMV/WA2']),/nie zgadza sie/);
  assert.throws(()=>compareBaselineCoverage(summary,{pairs:['CDMV/WA2']},['CDMV/WA2','FVMD/WA2']),/nie zgadza sie/);
});
for (const [name,edit] of [
  ['wrong headers',text=>text.replace('>Zone<','>Location<')],
  ['unknown class',text=>text.replace('>CDMV<','>HACK<')],
  ['missing class',text=>text.replace(/<row r="6">[\s\S]*?<\/row>/,'')],
  ['zero rate',text=>text.replace('>35<','>0<')],
  ['invalid date',text=>text.replaceAll('16-10-26','31-02-26')],
  ['unsupported date separators',text=>text.replaceAll('16-10-26','16.10.26')],
  ['duplicate row numbers',text=>text.replace('row r="6"','row r="5"')],
  ['mismatched cell address',text=>text.replace('r="A5"','r="A999"')],
  ['formula',text=>text.replace('<c r="I5"','<c r="I5"').replace('<c r="I5" t="inlineStr">','<c r="I5" t="inlineStr"><f>1+1</f>')],
  ['malformed XML',text=>text.replace('</worksheet>','')],
]) test(`rejects ${name}`,async()=>assert.rejects(inspectBaseline(fixture(edit),documents),error=>error.status===422));
// Plain cells skip the strict parser, so they may only be the ones it would read the same way.
// Each layout below holds the same price list as our files write it; `strict` turns the shortcut off without a change in
// meaning (a row with a namespace of its own is left to the parser), so it is the reference for every damaged sheet.
const layouts={
  openpyxl:{p:'',row:number=>number===6?' s="1"':'',none:' t="n" />',date:' s="1" t="n"',text:value=>` s="0" t="inlineStr"><is><t>${value}</t></is></c>`},
  Excel:{p:'',row:number=>` spans="1:14"${number===5?'':' hidden="1"'} x14ac:dyDescent="0.25"`,none:'/>',date:' s="1"',shared:true},
  OpenXML:{p:'x:',row:()=>' spans="1:14"',none:' s="0" />',date:' s="1"',shared:true},
  'OpenXML with text':{p:'x:',row:()=>'',none:' />',date:' s="1" t="n"',text:value=>` t="str"><x:v>${value}</x:v></x:c>`},
};
function layoutBook({p,row,none,date,text,shared}) {
  const strings=[];const write=text??(value=>{if(!strings.includes(value))strings.push(value);return ` t="s"><${p}v>${strings.indexOf(value)}</${p}v></${p}c>`;});
  const rows=[[2,['Min','','','','','','','',1,2,3,5,8,21]],[3,['Max','','','','','','','',1,2,4,7,20,35]],
    [4,['Group','Description','Rate code','Zone','Booking start date','Booking end date','Pickup start date','Pickup end date',...Array(6).fill('Per day')]],
    [5,['CDMV','a "b"','','KRLO','27-04-26','16-11-26',46311,46312,35,35.5,35,40,40,100]],[6,['FVMD','','','KRLO','2026-04-27','16-11-26','17-10-26',46313,400,400,400,400,400,400]]]
    .map(([number,values])=>`<${p}row r="${number}"${row(number)}>${values.map((value,index)=>{
      const open=`<${p}c r="${String.fromCharCode(65+index)}${number}"`;
      return value===''?open+none:typeof value==='string'?open+write(value):`${open}${value>46000?date:''}><${p}v>${value}</${p}v></${p}c>`;
    }).join('')}</${p}row>`).join('');
  const sheet=`<${p}worksheet xmlns${p&&':x'}="urn:m"${row(5).includes('x14ac:')?' xmlns:x14ac="urn:a"':''}><${p}sheetData>${rows}</${p}sheetData></${p}worksheet>`;
  const extra={'xl/styles.xml':'<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',...(shared?{'xl/sharedStrings.xml':`<sst>${strings.map(value=>`<si><t>${value}</t></si>`).join('')}</sst>`}:{})};
  return {sheet,verdict:async text=>{
    try{const {sha256,...summary}=await inspectBaseline(fixture(()=>text,extra),documents);return summary;}catch(error){return `${error.status}: ${error.message}`;}
  }};
}
const strict=sheet=>sheet.replace(/<(?:[\w.-]+:)?row(?= )/g,'$& xmlns:own="urn:own"');
async function parserText(run) {
  const {write}=SaxesParser.prototype;let seen='';
  SaxesParser.prototype.write=function(chunk){seen+=chunk??'';return write.call(this,chunk);};
  try{await run();return seen;}finally{SaxesParser.prototype.write=write;}
}
for(const [name,layout] of Object.entries(layouts)) {
  const {sheet,verdict}=layoutBook(layout);const {p}=layout;
  const same=async(text,expected)=>{const result=await verdict(text);assert.deepEqual(result,await verdict(strict(text)),text);if(expected)assert.match(String(result),expected,text);};
  test(`${name}: plain cells skip the parser and give the same coverage`,async()=>{
    assert.deepEqual(await verdict(sheet),{rowCount:2,groups:['CDMV','FVMD'],zones:['KRLO'],pairs:['CDMV/KRLO','FVMD/KRLO'],firstDate:'2026-10-16',lastDate:'2026-10-18'});
    await same(sheet);
    // Without this the comparisons below would prove nothing.
    const skipped=await parserText(()=>verdict(sheet)),read=await parserText(()=>verdict(strict(sheet)));
    for(const address of ['B2','A4','A5','B5','G5','N5','A6','C6','N6']){
      assert.ok(!skipped.includes(`"${address}"`),address);assert.ok(read.includes(`"${address}"`),address);
    }
  });
  test(`${name}: refusals of plain cells keep their messages`,async()=>{
    const edit=(from,to)=>{assert.ok(sheet.includes(from),from);return sheet.replace(from,to);};
    const cellOf=address=>sheet.match(new RegExp(`<${p}c r="${address}"[^>]*?(?:/>|>.*?</${p}c>)`))[0];
    const number=(address,value,rest='')=>edit(cellOf(address),`<${p}c r="${address}"${rest}><${p}v>${value}</${p}v></${p}c>`);
    await same(number('I5','0'),/Brak dodatniej stawki w I5/);
    await same(number('N6',''),/Brak dodatniej stawki w N6/);
    await same(number('G5','46311'),/Nieprawidlowa data w G5/);
    await same(number('G5','46311.5',' s="1"'),/Nieprawidlowa data w G5/);
    await same(number('G6','46311'),/Nieprawidlowa data w G6/); // the same number is a date in G5, by its style
    await same(number('A6','99',' t="s"'),/Nieprawidlowy tekst w A6/);
    await same(number('A6','HACK',' t="str"'),/Nieznana klasa HACK w wierszu 6/);
    await same(number('D6','WA2',' t="str"'),/Nieznana lokalizacja WA2 w wierszu 6/);
    await same(edit(cellOf('B6'),cellOf('B6')+cellOf('B6')),/Nieprawidlowe adresy/);
    await same(edit('r="B6"','r="B5"'),/Nieprawidlowe adresy/);
    await same(edit('r="6"','r="5"'),/kolejnosc wierszy/);
    await same(edit('r="6"','r="4"'),/kolejnosc wierszy/);
    // Legal XML that no spreadsheet program writes: a row inside a cell, and rows under other prefixes.
    const inner=address=>`<${p}row r="6"><${p}c r="${address}"><${p}v>1</${p}v></${p}c></${p}row>`;
    await same(edit(cellOf('N5'),`<${p}c r="N5">${inner('B6')}</${p}c>`));
    await same(edit(cellOf('A5'),`<${p}c r="A5"><${p}v>1${inner('B6')}2</${p}v></${p}c>`));
    await same(edit(cellOf('A5'),`<${p}f>${cellOf('A5')}</${p}f>`),/^\[object/);
    await same(edit(cellOf('N6'),`<${p}c r="N6"><${p}v>1<${p}row r="7"><${p}c r="B7"><${p}v></${p}v></${p}c></${p}row><${p}row r="8"/>2</${p}v></${p}c>`),/Brakuje klas/);
    // Rows that only look closed, and a prefix that nobody declared.
    const cell=`<${p}c r="O6"><${p}v>1</${p}v></${p}c>`,step=`</${p}row><${p}row r="7">`;
    await same(edit(cellOf('N6'),`$&<${p}is>${cell}${step}</${p}is>`),/uszkodzony/);
    if(name!=='Excel')await same(sheet.replace(/r="6"[^>]*/,'$& x14ac:dyDescent="0.25"'),/uszkodzony/);
  });
  if(name==='Excel'||name==='OpenXML')test(`${name}: a damaged or unusual fragment at any place gives the strict parser's verdict`,async()=>{
    const from=sheet.indexOf(`<${p}c r="N5"`),to=sheet.indexOf(`<${p}c r="E6"`);
    // Every third place, another third for the next token; the parser alone takes most of the time here.
    const tokens=['<','&','"',' ','7','\u0001',']]>',`</${p}c>`,`<!--</${p}c>-->`,' r="Z9"',' s="1"',`<${p}row xmlns:x="urn:o" r="9">`];
    for(const [index,token] of tokens.entries())for(let at=from+index%3;at<to;at+=3)await same(sheet.slice(0,at)+token+sheet.slice(at));
    for(let at=from;at<to;at+=1){await same(sheet.slice(0,at),/uszkodzony/);await same(sheet.slice(0,at)+sheet.slice(at+1));}
  });
}
test('rejects multi-root <row> XML, handles layout-independent prefixes and avoids quadratic row.ns checks',async()=>{
  const {sheet,verdict}=layoutBook(layouts.openpyxl);
  const same=async(text,expected)=>{const result=await verdict(text);assert.deepEqual(result,await verdict(strict(text)),text);if(expected)assert.match(String(result),expected,text);};
  await same(sheet.replace('</sheetData>','<constructor:row xmlns:constructor="urn:c" r="7"/>$&'),/^\[object/);
  await same(sheet.replace('</sheetData>','<q:rows xmlns:q="urn:q"><q:row r="7"><q:c r="A7"/></q:row></q:rows>$&'),/^\[object/);
  await same(sheet.replace('</sheetData>','<q:rows xmlns:q="urn:q"><q:row r="7"><q:c r="A7"/></q:row><q:row r="8"></row></q:rows>$&'),/uszkodzony/);
  // Multi-root <row> in sheet1.xml or any extra XML part must fail with 422 just like the strict parser.
  await same('<row r="1"></row><row r="2"></row>',/uszkodzony/);
  await assert.rejects(inspectBaseline(fixture(text=>text,{'xl/extra.xml':'<row r="1"></row><row r="2"></row>'}),documents),error=>error.status===422);
  await assert.rejects(inspectBaseline(fixture(text=>text,{'xl/extra-x.xml':'<x:row xmlns:x="urn:m" r="1"></x:row><x:row xmlns:x="urn:m" r="2"></x:row>'}),documents),error=>error.status===422);
  // Many xmlns:* declarations on a row with many cells must stay linear, not quadratic.
  const ns=Array.from({length:4000},(_,i)=>` xmlns:n${i}="urn:${i}"`).join('');
  const cells=Array.from({length:4000},(_,i)=>`<c r="A${i+1}"/>`).join('');
  const manyNsBook=fixture(text=>text,{'xl/many-ns.xml':`<worksheet><sheetData><row r="1"${ns}>${cells}</row></sheetData></worksheet>`});
  const start=performance.now();
  const result=await inspectBaseline(manyNsBook,documents);
  assert.equal(result.rowCount,2);
  assert.ok(performance.now()-start<3000,`expected linear XML scan, took ${Math.round(performance.now()-start)} ms`);
});
test('the current price list is checked mostly without the parser',async()=>{
  const snapshot=await readSnapshot();const bytes=await readFile(new URL('../../input/mm-cars-rental-rates-inclusive-fp.xlsx',import.meta.url));
  const size=unzipSync(new Uint8Array(bytes))['xl/worksheets/sheet1.xml'].length;
  const seen=await parserText(()=>inspectBaseline(bytes,snapshot.documents));
  // If this fails after a new price list was published, only the time of the check grew: its layout is not in plainCells.
  assert.ok(seen.length<size/4,`the parser reads ${seen.length} characters, the sheet has ${size}`);
});
test('requiredPackage accepts only the named rate package in A1',async()=>{
  const titled=title=>fixture(text=>text.replace('<sheetData>',`<sheetData><row r="1">${cell('A1',title)}</row>`));
  const summary=await inspectBaseline(titled('Rental rates for packages: INCLUSIVE FP'),documents,{requiredPackage:'INCLUSIVE FP'});
  assert.equal(summary.rowCount,2);
  await assert.rejects(inspectBaseline(titled('Rental rates for packages: INCLUSIVE POA'),documents,{requiredPackage:'INCLUSIVE FP'}),
    error=>error.status===422&&/INCLUSIVE FP/.test(error.message)&&/INCLUSIVE POA/.test(error.message));
  await assert.rejects(inspectBaseline(fixture(),documents,{requiredPackage:'INCLUSIVE FP'}),/\(pusta\)/);
  await assert.rejects(inspectBaseline(titled('Rental rates for packages: INCLUSIVE FP, INCLUSIVE POA'),documents,{requiredPackage:'INCLUSIVE FP'}),/INCLUSIVE POA/);
  const poaWithOtherErrors=fixture(text=>text.replace('<sheetData>',`<sheetData><row r="1">${cell('A1','Rental rates for packages: INCLUSIVE POA')}</row>`).replace('>CDMV<','>HACK<'));
  await assert.rejects(inspectBaseline(poaWithOtherErrors,documents,{requiredPackage:'INCLUSIVE FP'}),/To nie jest cennik pakietu INCLUSIVE FP/);
  assert.equal((await inspectBaseline(fixture(),documents)).rowCount,2,'stored baselines are inspected without the package check');
});
test('rejects macros, non-xlsx inputs and corrupt zip',async()=>{
  await assert.rejects(inspectBaseline(fixture(undefined,{'xl/vbaProject.bin':'macro'}),documents));
  await assert.rejects(inspectBaseline(new Uint8Array([1,2,3]),documents));
  assert.throws(()=>decodeBaseline({filename:'bad.xls',content:'abcd'}));
});
test('rejects missing workbook declarations and dangling drawing references',async()=>{
  await assert.rejects(inspectBaseline(fixture(undefined,{'[Content_Types].xml':'<Types/>'}),documents),/deklaracji/);
  await assert.rejects(inspectBaseline(fixture(undefined,{'xl/worksheets/_rels/sheet1.xml.rels':'<Relationships><Relationship Target="../drawings/missing.xml"/></Relationships>'}),documents),/brakujacego/);
});
test('accepts workbook content type declared by extension Default',async()=>{
  const types='<Types><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
  const summary=await inspectBaseline(fixture(undefined,{'[Content_Types].xml':types}),documents);
  assert.equal(summary.rowCount,2);
});
test('accepts worksheet content type declared by extension Default',async()=>{
  const types='<Types><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>';
  const summary=await inspectBaseline(fixture(undefined,{'[Content_Types].xml':types}),documents);
  assert.equal(summary.rowCount,2);
});
test('explicit incorrect workbook Override takes precedence over valid Default',async()=>{
  const types='<Types><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
  await assert.rejects(inspectBaseline(fixture(undefined,{'[Content_Types].xml':types}),documents),/deklaracji/);
});
test('numeric Excel dates require a date style readable by openpyxl',async()=>{
  const numeric=sheet=>sheet.replace('<c r="G5" t="inlineStr"><is><t>16-10-26</t></is></c>','<c r="G5" s="0"><v>46311</v></c>');
  await assert.rejects(inspectBaseline(fixture(numeric),documents),/G5/);
  const summary=await inspectBaseline(fixture(numeric,{'xl/styles.xml':'<styleSheet><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>'}),documents);
  assert.equal(summary.firstDate,'2026-10-16');
});
test('baseline publication writes only original binary and its matching manifest atomically',async()=>{
  const calls=[];
  const repository=new GitHubRepository({}, {api:async(path,options={})=>{
    calls.push({path,...options});
    if(path.startsWith('/git/commits/')&&!options.method)return {tree:{sha:'old-tree'}};
    if(path==='/git/blobs')return {sha:'binary-blob'};
    if(path==='/git/trees')return {sha:'new-tree'};
    if(path==='/git/commits')return {sha:'b'.repeat(40)};
    if(path==='/git/refs/heads/main')return {};
    throw new Error(path);
  }});
  await repository.publishBaseline({input:{content:'ORIGINAL_BYTES',filename:'rates.xlsx',importConfirmed:false},summary:{sha256:'a'.repeat(64)},snapshot:{source:{revision:'c'.repeat(40)},baseline:{sha256:'d'.repeat(64)}},approvedAt:'2026-10-15T15:00:00Z'});
  assert.equal(calls.find(call=>call.path==='/git/blobs').body.content,'ORIGINAL_BYTES');
  const tree=calls.find(call=>call.path==='/git/trees').body.tree;
  assert.deepEqual(tree.map(file=>file.path),['input/mm-cars-rental-rates-inclusive-fp.xlsx','input/baseline-manifest.json']);
  assert.equal(JSON.parse(tree[1].content).workbook_sha256,'a'.repeat(64));
  assert.equal(Object.hasOwn(JSON.parse(tree[1].content),'removed_pairs'),false);
  assert.equal(calls.at(-1).body.force,false);
});

const publication={input:{content:'ORIGINAL_BYTES',filename:'rates.xlsx',importConfirmed:true},summary:{sha256:'a'.repeat(64)},snapshot:{source:{revision:'c'.repeat(40)},baseline:{sha256:'d'.repeat(64)}},approvedAt:'2026-12-26T10:00:00Z'};
test('publication uploads the file while it reads the parent commit, then writes in order',async()=>{
  const log=[];const answers={parent:{tree:{sha:'old-tree'}},blob:{sha:'binary-blob'},'/git/trees':{sha:'new-tree'},'/git/commits':{sha:'b'.repeat(40)},'/git/refs/heads/main':{}};
  const repository=new GitHubRepository({}, {api:async(path,{method='GET'}={})=>{
    const name=path==='/git/blobs'?'blob':method==='GET'?'parent':path;
    log.push(`${name} starts`);await new Promise(resolve=>setTimeout(resolve,name==='blob'?20:5));log.push(`${name} ends`);
    return answers[name];
  }});
  assert.equal((await repository.publishBaseline(publication)).revision,'b'.repeat(40));
  assert.deepEqual(log,['blob starts','parent starts','parent ends','blob ends','/git/trees starts','/git/trees ends','/git/commits starts','/git/commits ends','/git/refs/heads/main starts','/git/refs/heads/main ends']);
});
test('main is not touched when any step of the publication fails',async t=>{
  const unhandled=[];const listen=reason=>unhandled.push(reason);
  process.on('unhandledRejection',listen);t.after(()=>process.off('unhandledRejection',listen));
  const steps=['parent','blob','/git/trees','/git/commits'];
  // Each case: which steps fail, whose message is shown, and how long the two parallel calls take.
  for(const [broken,shown,parentMs,blobMs] of [[['parent'],'parent',1,10],[['parent'],'parent',10,1],[['blob'],'blob',10,1],[['blob'],'blob',1,10],
    [['parent','blob'],'parent',10,1],[['parent','blob'],'parent',1,10],[['/git/trees'],'/git/trees',1,1],[['/git/commits'],'/git/commits',1,1]]) {
    const called=[];
    const repository=new GitHubRepository({}, {api:async(path,{method='GET'}={})=>{
      const name=path==='/git/blobs'?'blob':method==='GET'?'parent':path;called.push(name);
      await new Promise(resolve=>setTimeout(resolve,name==='parent'?parentMs:name==='blob'?blobMs:0));
      if(broken.includes(name))throw Object.assign(new Error(`failed: ${name}`),{status:502});
      return {sha:'x',tree:{sha:'old-tree'}};
    }});
    await assert.rejects(repository.publishBaseline(publication),{message:`failed: ${shown}`,status:502});
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(called.sort(),[...new Set(['blob','parent',...steps.slice(0,steps.indexOf(shown)+1)])].sort(),`calls when ${broken} fails`);
  }
  assert.deepEqual(unhandled,[]);
});

test('confirmed pair removal is recorded in the published manifest',async()=>{
  const calls=[];
  const repository=new GitHubRepository({}, {api:async(path,options={})=>{
    calls.push({path,...options});
    if(path.startsWith('/git/commits/')&&!options.method)return {tree:{sha:'old-tree'}};
    return path==='/git/commits'?{sha:'b'.repeat(40)}:{sha:'x'};
  }});
  await repository.publishBaseline({input:{content:'ORIGINAL_BYTES',filename:'rates.xlsx',importConfirmed:true},summary:{sha256:'a'.repeat(64)},snapshot:{source:{revision:'c'.repeat(40)},baseline:{sha256:'d'.repeat(64)}},approvedAt:'2026-11-20T15:00:00Z',removedPairs:['FVMD/GDLO','FVMD/POLO']});
  const manifest=JSON.parse(calls.find(call=>call.path==='/git/trees').body.tree[1].content);
  assert.deepEqual(manifest.removed_pairs,['FVMD/GDLO','FVMD/POLO']);
});

test('location onboarding publishes baseline, registry and frozen markup with one main update', async () => {
  const calls = [];
  const repository = new GitHubRepository({}, { api: async (path, options = {}) => {
    calls.push({ path, ...options });
    if (path.startsWith('/git/commits/') && !options.method) return { tree: { sha: 'old-tree' } };
    if (path === '/git/blobs') return { sha: 'binary-blob' };
    if (path === '/git/trees') return { sha: 'new-tree' };
    if (path === '/git/commits') return { sha: 'b'.repeat(40) };
    if (path === '/git/refs/heads/main') return {};
    throw new Error(path);
  } });
  const onboarding = { documents: { locations: { schema_version: 1, locations: [{ id: 'new' }] } },
    frozen: { brokerMarkupCalibration: { manualOnly: true } }, additions: [{ zone: 'RZLO', query: 'Private search query' }] };
  await repository.publishBaseline({ input: { content: 'ORIGINAL_BYTES', filename: 'rates.xlsx', importConfirmed: true },
    summary: { sha256: 'a'.repeat(64) }, snapshot: { source: { revision: 'c'.repeat(40) }, baseline: { sha256: 'd'.repeat(64) } },
    approvedAt: '2026-10-27T10:00:00Z', onboarding });
  const tree = calls.find(call => call.path === '/git/trees').body.tree;
  assert.deepEqual(tree.map(file => file.path).sort(), ['input/mm-cars-rental-rates-inclusive-fp.xlsx',
    'input/baseline-manifest.json', 'locations.config.json', 'input/broker-markup-frozen.json'].sort());
  assert.deepEqual(JSON.parse(tree.find(file => file.path === 'locations.config.json').content), onboarding.documents.locations);
  assert.deepEqual(JSON.parse(tree.find(file => file.path === 'input/broker-markup-frozen.json').content), onboarding.frozen);
  assert.equal(JSON.stringify(tree).includes('Private search query'), false);
  assert.equal(calls.filter(call => call.path === '/git/refs/heads/main').length, 1);
  assert.equal(calls.at(-1).body.force, false);
});
