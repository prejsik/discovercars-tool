import { unzipSync, strFromU8 } from 'fflate';
import { SaxesParser } from 'saxes';
import { validDate } from './market-model.mjs';
const fail = text => { throw Object.assign(new Error(text), {status:502}); };
const attr = (node,name) => node.attributes[name]?.value;
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const bands = [[1,1,'I'],[2,2,'J'],[3,4,'K'],[5,7,'L'],[8,20,'M'],[21,35,'N']];
export const rateBand = duration => bands.find(([low,high])=>duration>=low && duration<=high);
// Matches one plain cell, or the step from one plain row to the next, as openpyxl
// and OpenXML write them. Entities, control characters and line ends that XML
// normalises do not match on purpose: the parser reads those cells.
const plainCells = prefix => {
  const p=prefix&&`${prefix.replaceAll('.','\\.')}:`;const text=String.raw`([^<>&\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\ufffe\uffff]*)`;
  return new RegExp(String.raw`<${p}c r="([A-Z]+)\d+"(?: s="\d+")?(?: t="(\w+)")? ?(?:/>|>(?:<${p}v>${text}</${p}v>|<${p}is><${p}t(?: xml:space="preserve")?>${text}</${p}t></${p}is>)?</${p}c>)`
    +String.raw`|</${p}row><${p}row(?: r="\d+")?(?: spans="[\d:]+")?(?: s="\d+")?>`,'y');
};
// `fast` (optional) may read ahead of the parser. It is called where a row start
// or a cell end was just parsed, and returns where the parser should continue.
function xml(bytes, handlers, fast) {
  if (!bytes) fail('Brak wymaganej części XLSX.');
  const parser=new SaxesParser({xmlns:true});
  parser.on('doctype',()=>fail('Niedozwolona deklaracja XML.'));
  let tag=false;
  for (const [event,handler] of Object.entries(handlers)) parser.on(event,value=>{tag=event!=='text';handler(value);});
  const text=strFromU8(bytes);let offset=0;
  const write=end=>{for(;offset<end;offset+=65536)parser.write(text.slice(offset,Math.min(end,offset+65536)));offset=end;};
  const stop=/<(?:\/(?:[\w.-]+:)?c|(?:[\w.-]+:)?row\b[^<>]*)>/g;
  while(fast) {
    stop.lastIndex=offset;if(!stop.test(text))break;
    // Only a tag closed by this very ">" counts, not one quoted in a comment.
    write(stop.lastIndex-1);tag=false;write(stop.lastIndex);
    if(tag)offset=fast(text,offset);
  }
  write(text.length);
  parser.close();
}

// Read-only projection. Hidden/filter state never removes tariff rows.
export function workbookRows(bytes, sheetName) {
  let expanded=0;const names=new Set();
  const meta=unzipSync(bytes,{filter:file=>{
    if(names.has(file.name) || file.name.includes('..')) fail('Nieprawidłowe archiwum XLSX.');
    names.add(file.name);expanded+=file.originalSize;
    if(expanded>96*1024*1024 || names.size>1000) fail('Plik jest zbyt duży do podglądu. Pobierz Excel.');
    return ['xl/workbook.xml','xl/_rels/workbook.xml.rels','xl/sharedStrings.xml'].includes(file.name);
  }});
  let id;let date1904=false;
  xml(meta['xl/workbook.xml'],{opentag:node=>{
    if(node.local==='sheet' && attr(node,'name')===sheetName) id=attr(node,'r:id');
    if(node.local==='workbookPr') date1904=['1','true'].includes(attr(node,'date1904'));
  }});
  if(!id) return [];
  let path;
  xml(meta['xl/_rels/workbook.xml.rels'],{opentag:node=>{
    if(node.local==='Relationship' && attr(node,'Id')===id && attr(node,'TargetMode')!=='External') {
      const target=attr(node,'Target')??'';path=target.startsWith('/')?target.slice(1):`xl/${target}`;
    }
  }});
  if(!path || !/^xl\/worksheets\/[\w.-]+\.xml$/.test(path)) fail('Nieprawidłowe powiązanie arkusza.');
  const strings=[];let capture=false;let value='';
  if(meta['xl/sharedStrings.xml']) xml(meta['xl/sharedStrings.xml'],{
    opentag:node=>{if(node.local==='si')value='';if(node.local==='t')capture=true;},
    text:text=>{if(capture)value+=text;},
    closetag:node=>{if(node.local==='t')capture=false;if(node.local==='si')strings.push(value);},
  });
  const sheet=unzipSync(bytes,{filter:file=>file.name===path});
  const rows=[];let row={};let ref;let type;let formula=false;const open=[];const plain=new Map();
  const store=()=>{row[ref]=formula?null:type==='s'?strings[Number(value)]:type==='inlineStr'||type==='str'||type==='d'?value:value===''?null:Number(value);};
  xml(sheet[path],{
    opentag:node=>{
      open.push(node);
      if(node.local==='row')row={};
      if(node.local==='c'){ref=attr(node,'r')?.replace(/\d/g,'');type=attr(node,'t');value='';formula=false;}
      if(node.local==='f')formula=true;
      if(node.local==='v'||node.local==='t')capture=true;
    },text:text=>{if(capture)value+=text;},
    closetag:node=>{
      open.pop();
      if(node.local==='v'||node.local==='t')capture=false;
      if(node.local==='c' && ref)store();
      if(node.local==='row')rows.push(row);
    },
  },(text,at)=>{
    const parent=open.at(-1);
    // A namespace declared on one row does not reach the next one.
    if(parent?.local!=='row'||capture||Object.keys(parent.ns).length)return at;
    if(!plain.has(parent.prefix))plain.set(parent.prefix,plainCells(parent.prefix));
    const next=plain.get(parent.prefix);next.lastIndex=at;
    for(let match;(match=next.exec(text));at=next.lastIndex) {
      if(match[1]===undefined){rows.push(row);row={};continue;}
      [,ref,type]=match;value=match[3]??match[4]??'';formula=false;store();
    }
    return at;
  });
  rows.date1904=date1904;return rows;
}
function date(value,date1904=false) {
  if(typeof value==='number' && Number.isInteger(value) && value>0 && value<200000)
    return new Date(Date.UTC(date1904?1904:1899,date1904?0:11,date1904?1:30)+value*86400000).toISOString().slice(0,10);
  const text=String(value??'');
  if(/^\d{4}-\d{2}-\d{2}/.test(text))return text.slice(0,10);
  const match=text.match(/^(\d{2})-(\d{2})-(\d{2}|\d{4})$/);
  return match?`${match[3].length===2?'20':''}${match[3]}-${match[2]}-${match[1]}`:null;
}
export function selectRates(rows,query) {
  const band=rateBand(query.duration);
  return rows.filter(row=>row.A===query.group && row.D===query.zone).map(row=>({start:date(row.G,rows.date1904),end:date(row.H,rows.date1904),rate:row[band[2]]==null||row[band[2]]===''?null:number(Number(row[band[2]]))})).filter(row=>row.start&&row.end);
}
const displayedRate = value => {
  const match=String(value??'').match(/^([\d\s\u00a0]+,\d{2}) PLN\/d$/);
  return match?Number(match[1].replace(/\s/g,'').replace(',','.')):null;
};
export function readMarket(bytes,query) {
  return readMarketRows(bytes).filter(row=>row.duration===query.duration&&row.location===query.location
    &&row.transmission===(query.transmission==='all'?'all':'automatic'))
    .map(row=>({date:row.date,mm:row.mm,competitor:row.competitor,provider:row.provider,rank:row.rankLabel}));
}

export function readMarketRows(bytes) {
  const match=strFromU8(bytes).match(/<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/);
  if(!match) fail('Brak obsługiwanych danych rynku w raporcie.');
  const data=JSON.parse(match[1]);
  if(!Array.isArray(data.scenarios)||data.scenarios.length>20000) fail('Nieprawidłowe dane rynku.');
  const result=[];const keys=new Set();
  for(const scenario of data.scenarios) {
    if(!validDate(scenario.date)||!Number.isInteger(Number(scenario.duration))||Number(scenario.duration)<1||Number(scenario.duration)>35||!Array.isArray(scenario.rows)) fail('Nieprawidłowy scenariusz rynku.');
    for(const [location,type,automatic,all] of scenario.rows) {
      if(typeof location!=='string'||!['airport','branch'].includes(type)) fail('Nieprawidłowa lokalizacja rynku.');
      for(const [transmission,values] of [['automatic',automatic],['all',all]]) {
        const key=`${scenario.date}|${scenario.duration}|${location}|${transmission}`;
        if(keys.has(key)) fail('Powtórzone pozycje rynku.');keys.add(key);
        const offers=Array.isArray(values)?[[0,2],[5,7],[8,10]].map(([name,price])=>({provider:values[name],rate:displayedRate(values[price])}))
          .filter(o=>typeof o.provider==='string'&&o.provider&&o.rate!==null&&o.rate>0&&!/mm\s+cars\s+rental/i.test(o.provider)).sort((a,b)=>a.rate-b.rate):[];
        // This exact collector message means all-car offers exist, but none are
        // automatic. Extraction failures and all other errors still fail closed.
        const error=Array.isArray(scenario.errors)&&scenario.errors.some(e=>e?.location===location
          &&!(transmission==='all'&&e.error===`No automatic offers available for location "${location}".`));
        const rawMm=displayedRate(values?.[11]);const mm=!error&&rawMm>0?rawMm:null;
        const competitor=error?null:offers[0]?.rate??null;
        const rankMatch=String(values?.[13]??'').match(/^Top\s+(\d+)$/i);
        const rank=mm!==null&&rankMatch?Number(rankMatch[1]):null;
        const rankLabel=rank?`Top ${rank}`:mm!==null&&values?.[13]==='Poza Top3'?'Poza Top3':null;
        const gap=mm!==null&&competitor!==null?Math.round((competitor-mm)*100)/100:null;
        result.push({key,date:scenario.date,duration:Number(scenario.duration),location,type,transmission,
          mm,competitor,provider:competitor===null?null:offers[0].provider,rank,rankLabel,
          cheaperOffers:mm!==null&&/^\d+$/.test(String(values?.[14]??''))?Number(values[14]):null,
          gap,totalGap:gap===null?null:Math.round(gap*Number(scenario.duration)*100)/100,
          marketConfirmed:!error&&(mm!==null||competitor!==null),error});
      }
    }
  }
  return result;
}
export function selectReviews(rows,query) {
  const [low,high]=rateBand(query.duration);const band=low===high?String(low):`${low}-${high}`;
  return rows.filter(row=>row.E===query.zone && String(row.F).split(/[,;\s]+/).includes(query.group) && String(row.H)===band).map(row=>({
    start:date(row.G),end:date(row.Z)||date(row.G),groups:row.F,status:row.B,notes:row.C,
    reason:row.W,outcome:row.P,type:row.O,markup:row.N,benchmarkProvider:row.Q,benchmark:number(row.R),
    scenario:row.X,cells:row.Y,
  }));
}
const uniqueRate = (rows,day) => {const matches=rows.filter(row=>row.start<=day&&day<=row.end);return matches.length===1?matches[0].rate:null;};
export function combineEvidence({dates,base,final,market,reviews,changes,sameRun,query}) {
  const [low,high]=rateBand(query.duration);
  const relevant=changes.filter(c=>c.group===query.group&&c.zone===query.zone&&c.duration_min_days===low&&c.duration_max_days===high);
  return dates.map(day=>{
    const offer=market.find(row=>row.date===day);
    const importRate=uniqueRate(final,day);const baseline=uniqueRate(base,day);
    const details=relevant.filter(c=>c.pickup_date<=day&&day<=(c.pickup_end_date||c.pickup_date));
    // Only exact final-cell matches may support a group-specific forecast.
    const detail=details.length===1 && details[0].new_rate===importRate?details[0]:null;
    const matches=reviews.filter(row=>row.start<=day&&day<=row.end);
    const review=matches.length===1?matches[0]:null;
    return {date:day,baseline,importRate,mm:offer?.mm??null,competitor:offer?.competitor??null,provider:offer?.provider??null,rank:offer?.rank??null,
      predicted:number(detail?.predicted_site_rate),detail,decision:detail?{...review,reason:detail.reason??review?.reason,outcome:review?.outcome??detail.recommendation_type}:review,
      sameRun,changed:baseline!==null&&importRate!==null?Math.abs(importRate-baseline)>.005:null};
  });
}
