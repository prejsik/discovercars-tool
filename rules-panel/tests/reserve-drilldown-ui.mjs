import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from '../../node_modules/playwright/index.mjs';
import {strToU8} from 'fflate';
import {loadPriceContext,loadPriceSource} from '../server/reports.mjs';
import {openMarketFilters,chooseBranch,branchFilterText} from './market-ui-controls.mjs';

const origin=process.env.PANEL_URL??'http://127.0.0.1:4317';
const browser=await chromium.launch({headless:true});
const context=await browser.newContext({viewport:{width:1440,height:1000}});
const page=await context.newPage(),errors=[],writes=[],priceRequests=[];
page.on('pageerror',e=>errors.push(e.message));
context.on('request',r=>{if(r.method()==='POST')writes.push(r.url());if(/\/api\/report\/(prices|price-source)\?/.test(r.url()))priceRequests.push(r.url());});
const price=value=>`${value.toFixed(2).replace('.',',')} PLN/d`;
const values=(mm,competitor)=>['Flex To Go (8)','',price(competitor),'','','MM Cars Rental (8)','',price(mm),'Kaizen','',price(140),price(mm),'',mm<competitor?'Top 1':'Top 2','5','',false];
const scenarios=Array.from({length:15},(_,i)=>[2,3,4,10,14].map(duration=>({date:`2026-11-${String(i+5).padStart(2,'0')}`,duration:String(duration),rows:[
 ['Krakow Airport (KRK)','airport',values(60,duration===3?89.99:duration===4?55:90),values(60,95)],
 ['Warsaw Downtown','branch',values(80,125),values(80,100)]
],errors:[]}))).flat();
const bytes=strToU8(`<script type="application/json" id="report-data">${JSON.stringify({scenarios})}</script>`);
const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
const manifest={run_id:'123',git_sha:'a'.repeat(40),generated_at:'2026-11-04T09:00:00Z',source_started_at:'2026-11-04T08:00:00Z',start_dates:[...new Set(scenarios.map(r=>r.date))],durations:[2,3,4,10,14],status:'failure',report_html_sha256:hash};
const repository={json:async()=>({locations:[{zones:['KRLO'],scraper_label:'Krakow Airport (KRK)'},{zones:['WA1'],scraper_label:'Warsaw Downtown'}]})};
const fetcher=async url=>url.endsWith('run-manifest.json')?Response.json(manifest):new Response(bytes);
try {
 await page.clock.setFixedTime(new Date('2026-11-04T10:00:00Z'));
 const snapshot=await(await context.request.get(`${origin}/policy-snapshot.json`)).json();
 const meta=await loadPriceContext({mode:'market',reportRunId:'123'},repository,fetcher);
 await context.route('**/api/workspace',r=>r.fulfill({json:{snapshot,capabilities:{sharedDraft:true,publish:true},draft:null,history:[],status:{report:meta.report,excel:null,links:{report:'/api/report/open?runId=123'}}}}));
 await context.route(/\/api\/report\/(prices|price-source)\?/,async route=>{
  const query=Object.fromEntries(new URL(route.request().url()).searchParams);assert.equal(query.mode,'market');
  const body=query.kind?await loadPriceSource(query,repository,fetcher):JSON.stringify(await loadPriceContext(query,repository,fetcher));
  return route.fulfill({body:typeof body==='string'?body:Buffer.from(body),contentType:query.kind?'application/octet-stream':'application/json'});
 });
 await context.route('**/api/calendar-events',r=>r.fulfill({json:{items:[]}}));
 await page.goto(`${origin}/?view=prices`);
 await page.locator('.attention-map tbody tr').first().waitFor();
 // Leave unrelated filters behind, then verify the dashboard drill-down replaces them.
 await chooseBranch(page,'Krakow Airport (KRK)');
 await page.locator('.range-picker summary').click();
 await page.getByLabel('Start od',{exact:true}).fill('2026-11-18');
 await page.getByLabel('Start do',{exact:true}).fill('2026-11-19');
 await page.getByRole('button',{name:'Pulpit',exact:true}).click();
 const card=page.locator('.dashboard-metric').filter({hasText:'Top1 z zapasem'});
 assert.equal(await card.locator('strong').innerText(),'104');
 const requestCount=priceRequests.length;
 await card.click();
 assert.equal(await page.getByRole('combobox',{name:'Pokaż',exact:true}).inputValue(),'reserve');
 const list=page.getByRole('region',{name:'Top1 z zapasem ≥30 PLN/d'});
 await list.waitFor();
 assert.match(await list.innerText(),/104 scenariusze/);
 assert.equal(await page.getByRole('combobox',{name:'Skrzynia',exact:true}).inputValue(),'automatic');
 assert.equal(await page.getByLabel('Start od',{exact:true}).inputValue(),'2026-11-04');
 assert.equal(await page.getByLabel('Start do',{exact:true}).inputValue(),'2026-11-17');
 assert.equal(await page.getByRole('group',{name:'Pasmo mapy'}).count(),0);
 assert.equal(await list.locator('tbody tr').count(),20);
 assert.match(await list.locator('tbody tr').first().innerText(),/Warszawa.*45,00/s);
 // Uncheck grouping and expand to 40 rows, then verify state survives switching tabs and returning.
 const groupToggle=list.getByRole('checkbox',{name:/Łącz sąsiednie długości/});
 await groupToggle.uncheck();
 assert.equal(await groupToggle.isChecked(),false);
 await list.getByRole('button',{name:'Pokaż kolejne 20',exact:true}).click();
 assert.equal(await list.locator('tbody tr').count(),40);
 await page.getByRole('button',{name:'Zasady cenowe',exact:true}).click();
 await page.getByLabel('Szukaj zasad',{exact:true}).fill('Krakow');
 await page.getByLabel('Szukaj zasad',{exact:true}).fill('');
 await page.getByRole('button',{name:'Ceny i rynek',exact:true}).click();
 await list.waitFor();
 assert.equal(await groupToggle.isChecked(),false,'ReserveScenarios keeps grouped=false across main tab switch');
 assert.equal(await list.locator('tbody tr').count(),40,'ReserveScenarios keeps 40 expanded rows across main tab switch');
 await page.getByRole('tab',{name:'Stawki Top1',exact:true}).click();
 await page.getByRole('table',{name:'Porównanie stawek Top1'}).waitFor();
 await page.getByRole('tab',{name:'Przegląd rynku',exact:true}).click();
 await list.waitFor();
 assert.equal(await groupToggle.isChecked(),false,'ReserveScenarios keeps grouped=false across market subtab switch');
 assert.equal(await list.locator('tbody tr').count(),40,'ReserveScenarios keeps 40 expanded rows across market subtab switch');
 await groupToggle.check();
 assert.equal(await list.locator('tbody tr').count(),20);
 await list.getByRole('button',{name:'Pokaż kolejne 20',exact:true}).click();
 assert.equal(await list.locator('tbody tr').count(),40);
 await chooseBranch(page,'Krakow Airport (KRK)');
 assert.match(await list.innerText(),/39 scenariuszy/);
 assert.equal(await list.locator('tbody tr').count(),20,'Changing branch resets pagination');
 await list.getByRole('button',{name:'Pokaż kolejne 20',exact:true}).click();
 assert.equal(await list.locator('tbody tr').count(),39);
 const rows=await list.locator('tbody tr').allTextContents();
 assert.ok(rows.every(row=>row.includes('30,00')&&!row.includes('29,99')),'Include exactly 30, exclude 29.99');
 assert.ok(rows.some(row=>row.includes('10 dni'))&&rows.some(row=>row.includes('14 dni')),'Do not restrict results to the map band');
 assert.ok(rows.every(row=>!row.includes('18.11.2026')&&!row.includes('19.11.2026')),'Keep the dashboard window, not the previous market range');
 await list.getByRole('button',{name:/Sprawdź scenariusz/}).first().click();
 await page.getByRole('dialog').waitFor();
 assert.match(await page.locator('.market-detail').innerText(),/60,00.*90,00/s);
 await page.getByRole('button',{name:'Zamknij szczegóły',exact:true}).click();
 await page.getByRole('button',{name:'Pulpit',exact:true}).click();
 await page.getByRole('group',{name:'Skrzynia na Pulpicie'}).getByRole('button',{name:'Wszystkie auta',exact:true}).click();
 assert.equal(await card.locator('strong').innerText(),'65');
 await card.click();
 assert.match(await list.innerText(),/65 scenariuszy/);
 assert.equal(await page.getByRole('combobox',{name:'Skrzynia',exact:true}).inputValue(),'all');
 await chooseBranch(page,'Warsaw Downtown');
 assert.match(await list.innerText(),/Brak scenariuszy/);
 await chooseBranch(page,'*');
 await page.locator('.branch-filter-button').click();
 await page.locator('.branch-filter-pop').getByRole('checkbox',{name:/Warszawa · Miasto/}).uncheck();
 await page.locator('.branch-filter-button').click();
 await list.getByRole('button',{name:/Sprawdź scenariusz/}).first().click();
 await page.getByRole('dialog').waitFor();await page.waitForTimeout(300);
 assert.equal(await page.getByRole('dialog').isVisible(),true,'Branch filter keeps a reserve scenario open');
 await page.getByRole('button',{name:'Zamknij szczegóły',exact:true}).click();
 await chooseBranch(page,'*');
 await mkdir('../output/playwright/reserve-drilldown',{recursive:true});
 for(const width of [1440,1024,390,320]){
  await page.setViewportSize({width,height:1000});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`reserve list overflow ${width}`);
  await page.screenshot({path:`../output/playwright/reserve-drilldown/list-${width}.png`,fullPage:true});
 }
 await openMarketFilters(page);
 await page.getByRole('combobox',{name:'Pokaż',exact:true}).selectOption('all');
 await page.locator('.attention-map').waitFor();
 assert.equal(await list.count(),0,'Can return to the unchanged band map');
 await page.setViewportSize({width:1440,height:1000});
 await page.getByRole('tab',{name:'Stawki Top1',exact:true}).click({timeout:4000});
 const comparison=page.getByRole('table',{name:'Porównanie stawek Top1'});
 assert.equal(await comparison.evaluate(el=>el.classList.contains('attention-map')),true,'Top1 uses the market map');
 assert.match(await comparison.locator('thead').innerText(),/Oddział.*05.11/s);
 await page.getByRole('group',{name:'Długości najmu'}).getByRole('button',{name:'4 d',exact:true}).click();
 await page.locator('.range-picker summary').click();
 await page.getByLabel('Start od',{exact:true}).fill('2026-11-05');
 await page.getByLabel('Start do',{exact:true}).fill('2026-11-05');
 await page.locator('.range-picker summary').click();
 assert.equal(await comparison.locator('tbody tr').count(),2);
 assert.equal(await comparison.getByRole('columnheader').count(),4);
 assert.match(await comparison.locator('tbody tr').first().innerText(),/Kraków.*60,00.*60,00/s);
 assert.match(await comparison.locator('tbody tr').last().innerText(),/Warszawa.*80,00.*80,00/s);
 await page.getByRole('combobox',{name:'Skrzynia',exact:true}).selectOption('automatic');
 const quote=comparison.getByRole('button',{name:/Kraków.*4 dni.*55,00.*Flex To Go/});
 await quote.click();
 assert.match(await page.getByRole('dialog').innerText(),/05.11.2026.*4 dni.*55,00/s);
 await page.getByRole('button',{name:'Zamknij szczegóły',exact:true}).click();
 const fiveDays=page.getByRole('group',{name:'Długości najmu'}).getByRole('button',{name:'5 d',exact:true});
 await fiveDays.click();
 assert.equal(await comparison.getByLabel(/5 dni.*Brak danych/).count(),2);
 await fiveDays.click();
 const picker=page.locator('.branch-filter');
 async function checkPickerLayout(width) {
  const checkbox=picker.getByRole('checkbox',{name:/Kraków · Lotnisko/});
  const {width:boxWidth,height:boxHeight,inline}=await checkbox.evaluate(input=>{
   const box=input.getBoundingClientRect();
   return {width:box.width,height:box.height,inline:getComputedStyle(input.parentElement).display==='flex'};
  });
  assert.ok(boxWidth<=20&&boxHeight<=20,`Checkbox is oversized at ${width}px: ${boxWidth}×${boxHeight}`);
  assert.ok(inline,`Checkbox and branch name are not inline at ${width}px`);
  const all=await picker.getByRole('button',{name:'Wszystkie',exact:true}).boundingBox();
  const clear=await picker.getByRole('button',{name:'Wyczyść',exact:true}).boundingBox();
  assert.ok(all.x+all.width+6<=clear.x||all.y+all.height<=clear.y,`Picker actions touch at ${width}px`);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`Open picker overflow ${width}`);
  await page.screenshot({path:`../output/playwright/reserve-drilldown/top-one-picker-${width}.png`});
 }
 await picker.locator('.branch-filter-button').click();
 await checkPickerLayout(1440);
 await page.getByRole('checkbox',{name:/Warszawa · Miasto/}).uncheck();
 assert.equal(await comparison.getByRole('rowheader').count(),1);
 await page.getByRole('checkbox',{name:/Warszawa · Miasto/}).check();
 await picker.locator('.branch-filter-button').click();
 await comparison.getByRole('button',{name:/Kraków · Lotnisko/}).first().click();
 assert.equal(await comparison.getByRole('rowheader').count(),1);
 await chooseBranch(page,'*');
 assert.equal(await comparison.getByRole('rowheader').count(),2);
 await page.locator('.range-picker summary').click();
 await page.getByLabel('Start do',{exact:true}).fill('2026-11-09');
 await page.locator('.range-picker summary').click();
 assert.equal(await comparison.getByRole('columnheader').count(),8);
 for(const width of [1440,390,320]){
  await page.setViewportSize({width,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`Top1 comparison overflow ${width}`);
  await page.screenshot({path:`../output/playwright/reserve-drilldown/top-one-${width}.png`});
  if(width!==1440){
   await openMarketFilters(page);
   await picker.locator('.branch-filter-button').click();
   await checkPickerLayout(width);
   await picker.locator('.branch-filter-button').click();
  }
 }
 assert.equal(priceRequests.length,requestCount,'Drill-down and details reuse loaded report; no extra price API requests');
 assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);

 // Windowed 45-day map regression: horizontal scroll must not drop focus onto BODY,
 // and switching away to another tab and back must restore scrollLeft.
 const ctx45=await browser.newContext({viewport:{width:1440,height:900}});
 try {
  const page45=await ctx45.newPage(),errors45=[];
  page45.on('pageerror',e=>errors45.push(e.message));
  const start45=Date.parse('2026-11-05T12:00:00Z');
  const scenarios45=Array.from({length:45},(_,i)=>{
   const date=new Date(start45+i*86400000).toISOString().slice(0,10);
   return [2,3,4].map(duration=>({date,duration:String(duration),rows:[
    ['Krakow Airport (KRK)','airport',values(60,90),values(60,95)],
    ['Warsaw Downtown','branch',values(80,125),values(80,100)]
   ],errors:[]}));
  }).flat();
  const bytes45=strToU8(`<script type="application/json" id="report-data">${JSON.stringify({scenarios:scenarios45})}</script>`);
  const hash45=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes45))].map(v=>v.toString(16).padStart(2,'0')).join('');
  const manifest45={run_id:'450',git_sha:'b'.repeat(40),generated_at:'2026-11-04T09:00:00Z',source_started_at:'2026-11-04T08:00:00Z',start_dates:[...new Set(scenarios45.map(r=>r.date))],durations:[2,3,4],status:'success',report_html_sha256:hash45};
  const fetcher45=async url=>url.endsWith('run-manifest.json')?Response.json(manifest45):new Response(bytes45);
  const meta45=await loadPriceContext({mode:'market',reportRunId:'450'},repository,fetcher45);
  await ctx45.route('**/api/workspace',r=>r.fulfill({json:{snapshot,capabilities:{sharedDraft:true,publish:true},draft:null,history:[],status:{report:meta45.report,excel:null,links:{report:'/api/report/open?runId=450'}}}}));
  await ctx45.route(/\/api\/report\/(prices|price-source)\?/,async route=>{
   const query=Object.fromEntries(new URL(route.request().url()).searchParams);
   const body=query.kind?await loadPriceSource(query,repository,fetcher45):JSON.stringify(await loadPriceContext(query,repository,fetcher45));
   return route.fulfill({body:typeof body==='string'?body:Buffer.from(body),contentType:query.kind?'application/octet-stream':'application/json'});
  });
  await ctx45.route('**/api/calendar-events',r=>r.fulfill({json:{items:[]}}));
  await page45.goto(`${origin}/?view=prices`);
  await page45.locator('.attention-map tbody tr').first().waitFor();
  await page45.locator('.range-picker summary').click();
  await page45.getByLabel('Start do',{exact:true}).fill(manifest45.start_dates.at(-1));
  await page45.locator('.range-picker summary').click();
  await page45.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));

  // AttentionMap 45d: focus col 0 cell, scroll right -> focus must stay inside scroll container (never BODY)
  const attResult=await page45.evaluate(async()=>{
   const wrap=document.querySelector('.attention-map-scroll');
   const firstCell=wrap.querySelector('tbody td[data-col-index="0"] button.map-cell');
   firstCell.focus();
   const target=Math.min(1500,wrap.scrollWidth-wrap.clientWidth);
   wrap.scrollLeft=target;
   await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   return {
    target,
    scrollLeft:Math.round(wrap.scrollLeft),
    activeTag:document.activeElement?.tagName,
    activeIsWrap:document.activeElement===wrap,
    col0Present:Boolean(wrap.querySelector('tbody td[data-col-index="0"]')),
   };
  });
  assert.ok(attResult.target>500,`Expected scrollable 45d AttentionMap, got target=${attResult.target}`);
  assert.equal(attResult.col0Present,false,'Column 0 should be windowed out after scrolling right');
  assert.notEqual(attResult.activeTag,'BODY','Focus must not drop to BODY when focused column scrolls out');
  assert.equal(attResult.activeIsWrap,true,'Focus should safely move to scroll container');

  // Switch to Zasady cenowe and back -> AttentionMap scrollLeft preserved
  await page45.getByRole('button',{name:'Zasady cenowe',exact:true}).click();
  await page45.locator('.rules-register').waitFor();
  await page45.getByRole('button',{name:'Ceny i rynek',exact:true}).click();
  await page45.locator('.attention-map tbody tr').first().waitFor();
  await page45.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const attRestored=await page45.evaluate(()=>Math.round(document.querySelector('.attention-map-scroll').scrollLeft));
  assert.ok(Math.abs(attRestored-attResult.scrollLeft)<=5,`AttentionMap scrollLeft should be preserved (${attRestored} vs ${attResult.scrollLeft})`);

  // TopOneComparison 45d: focus col 0 cell, scroll to 1500px -> focus never BODY, scrollLeft preserved across tabs
  await page45.getByRole('tab',{name:'Stawki Top1',exact:true}).click();
  await page45.locator('.top-one-comparison .attention-map tbody tr').first().waitFor();
  await page45.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const top1Result=await page45.evaluate(async()=>{
   const wrap=document.querySelector('.top-one-comparison .attention-map-scroll');
   const firstCell=wrap.querySelector('tbody td[data-col-index="0"] button.map-cell');
   firstCell.focus();
   wrap.scrollLeft=1500;
   await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   return {
    scrollLeft:Math.round(wrap.scrollLeft),
    activeTag:document.activeElement?.tagName,
    activeIsWrap:document.activeElement===wrap,
    col0Present:Boolean(wrap.querySelector('tbody td[data-col-index="0"]')),
   };
  });
  assert.ok(Math.abs(top1Result.scrollLeft-1500)<=5,`Expected Top1 scrollLeft ~1500, got ${top1Result.scrollLeft}`);
  assert.equal(top1Result.col0Present,false,'Top1 column 0 should be windowed out at scrollLeft=1500');
  assert.notEqual(top1Result.activeTag,'BODY','Top1 focus must not drop to BODY when scrolling to 1500px');
  assert.equal(top1Result.activeIsWrap,true,'Top1 focus should safely move to scroll container');

  await page45.getByRole('button',{name:'Zasady cenowe',exact:true}).click();
  await page45.locator('.rules-register').waitFor();
  await page45.getByRole('button',{name:'Ceny i rynek',exact:true}).click();
  await page45.locator('.top-one-comparison .attention-map tbody tr').first().waitFor();
  await page45.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const top1Restored=await page45.evaluate(()=>Math.round(document.querySelector('.top-one-comparison .attention-map-scroll').scrollLeft));
  assert.ok(Math.abs(top1Restored-1500)<=5,`Top1 scrollLeft should stay ~1500 after returning from Zasady cenowe (got ${top1Restored})`);
  assert.deepEqual(errors45,[]);
 } finally {await ctx45.close();}

 console.log('Reserve and Top1 comparison UI passed: dates, transmission, durations, multiple branches, prices, missing data, pagination, responsive widths, no writes or extra price requests.');
} finally {await browser.close();}
