import React,{useLayoutEffect,useMemo,useRef,useState} from 'react';
import {CalendarDays} from 'lucide-react';
import {computeColumnWindow,eventsForDay,MARKET_MAP_WINDOW_THRESHOLD,warsawToday} from './market-model.mjs';
import {topShare} from './dashboard-model.mjs';
import {locationLabel} from './operations.mjs';
import {signedPrice,weekdayDate,isWeekend} from './visual-format.mjs';

const PL_PLAIN=new Intl.NumberFormat('pl-PL');
const MAX_SCROLL_MEMORY=16;
const savedScrollState=new Map();

function rememberScroll(key,scrollLeft,colWidth) {
 if(!key)return;
 if(!savedScrollState.has(key)&&savedScrollState.size>=MAX_SCROLL_MEMORY){
  savedScrollState.delete(savedScrollState.keys().next().value);
 }
 savedScrollState.set(key,{scrollLeft,colWidth});
}

export const MarketMap=React.memo(function MarketMap({branches,dates,locations,onOpen,renderCell,legend,summaryLabel,tableLabel,regionLabel,scrollKey}) {
 const viewport=useRef(null),legendRef=useRef(null),needsRestore=useRef(true),hadFocusInside=useRef(false);
 const zonesByLoc=useMemo(()=>new Map(locations.map(item=>[item.scraper_label,item.zones??[]])),[locations]);
 const memoryKey=scrollKey??(summaryLabel?'attention':'top1');
 const defaultColWidth=summaryLabel?48:62;
 const defaultStickyWidth=summaryLabel?190:230;
 const useWindow=dates.length>MARKET_MAP_WINDOW_THRESHOLD;
 const [colWindow,setColWindow]=useState(()=>{
  const saved=savedScrollState.get(memoryKey);
  const cw=saved?.colWidth??defaultColWidth;
  return {
   ...computeColumnWindow({total:dates.length,scrollLeft:saved?.scrollLeft??0,viewportWidth:typeof innerWidth==='number'?innerWidth:1440,colWidth:cw,stickyWidth:defaultStickyWidth}),
   colWidth:cw,
  };
 });
 useLayoutEffect(()=>{
  const element=viewport.current;
  if(!element)return;
  let cachedGap=0,cachedPadding=0,measuredCol=savedScrollState.get(memoryKey)?.colWidth??defaultColWidth,measuredSticky=defaultStickyWidth;
  function measureStyles(){
   const av=element.closest('.attention-view'),main=element.closest('main');
   cachedGap=av?parseFloat(getComputedStyle(av).rowGap)||0:0;
   cachedPadding=main?parseFloat(getComputedStyle(main).paddingBottom)||0:0;
   const dateTh=element.querySelector('thead th[data-date]');
   if(dateTh&&dateTh.offsetWidth>=20)measuredCol=dateTh.offsetWidth;
   const stickyTh=element.querySelector('thead th:first-child');
   if(stickyTh&&stickyTh.offsetWidth>=80)measuredSticky=stickyTh.offsetWidth;
  }
  function preserveFocusBeforeWindow(nextStart,nextEnd){
   const active=document.activeElement;
   if(!active||active===element||!element.contains(active))return;
   const cellTd=active.closest('td[data-col-index]');
   if(!cellTd)return;
   const colIndex=Number(cellTd.dataset.colIndex);
   if(Number.isInteger(colIndex)&&(colIndex<nextStart||colIndex>=nextEnd)){
    element.focus({preventScroll:true});
   }
  }
  function updateWindow(){
   if(!useWindow)return;
   const next=computeColumnWindow({total:dates.length,scrollLeft:element.scrollLeft,viewportWidth:element.clientWidth,colWidth:measuredCol,stickyWidth:measuredSticky});
   preserveFocusBeforeWindow(next.start,next.end);
   setColWindow(prev=>prev.start===next.start&&prev.end===next.end&&prev.colWidth===measuredCol?prev:{...next,colWidth:measuredCol});
  }
  function fit(){
   const mobile=innerWidth<=760,table=element.querySelector('table'),head=table?.tHead;
   if(!table||!head)return;
   // Group all DOM reads before any style writes to avoid forced synchronous layout.
   const vpTop=mobile?0:element.getBoundingClientRect().top;
   const legendH=mobile?0:legendRef.current?.offsetHeight??0;
   const box=mobile?table.getBoundingClientRect():null;
   const headH=mobile?head.offsetHeight:0;
   const nextMax=mobile?'none':Math.max(180,innerHeight-vpTop-legendH-cachedGap-cachedPadding-2)+'px';
   if(element.style.maxHeight!==nextMax)element.style.maxHeight=nextMax;
   const nextTx=mobile?`translateY(${Math.max(0,Math.min(-box.top,box.height-headH))}px)`:'';
   if(head.style.transform!==nextTx)head.style.transform=nextTx;
   updateWindow();
  }
  let fitFrame,scrollFrame;
  const scheduleFit=()=>{cancelAnimationFrame(fitFrame);fitFrame=requestAnimationFrame(fit);};
  const onElementScroll=()=>{
   if(element.clientWidth>0)rememberScroll(memoryKey,element.scrollLeft,measuredCol);
   if(!useWindow)return;
   cancelAnimationFrame(scrollFrame);
   scrollFrame=requestAnimationFrame(updateWindow);
  };
  const onResize=()=>{measureStyles();scheduleFit();};
  measureStyles();
  if(needsRestore.current&&dates.length>0&&element.clientWidth>0){
   const saved=savedScrollState.get(memoryKey);
   if(saved&&saved.scrollLeft>0)element.scrollLeft=saved.scrollLeft;
   needsRestore.current=false;
  }
  const observer=new ResizeObserver(onResize);
  const ws=element.closest('.market-workspace');
  if(ws)observer.observe(ws);
  window.addEventListener('resize',onResize);window.addEventListener('scroll',scheduleFit,{passive:true});
  element.addEventListener('scroll',onElementScroll,{passive:true});
  fit();
  return()=>{observer.disconnect();window.removeEventListener('resize',onResize);window.removeEventListener('scroll',scheduleFit);element.removeEventListener('scroll',onElementScroll);cancelAnimationFrame(fitFrame);cancelAnimationFrame(scrollFrame);};
 },[useWindow,dates.length,defaultColWidth,defaultStickyWidth,memoryKey]);
 const startCol=useWindow?Math.min(colWindow.start,Math.max(0,dates.length-1)):0;
 const endCol=useWindow?Math.min(Math.max(colWindow.end,startCol+1),dates.length):dates.length;
 useLayoutEffect(()=>{
  if(hadFocusInside.current&&document.activeElement===document.body){
   viewport.current?.focus({preventScroll:true});
  }
 },[startCol,endCol,dates.length]);
 const activeColW=colWindow.colWidth||defaultColWidth;
 const leftPad=useWindow?Math.round(startCol*activeColW):0;
 const rightPad=useWindow?Math.round((dates.length-endCol)*activeColW):0;
 const visibleDates=useWindow?dates.slice(startCol,endCol):dates;
 const today=warsawToday();
 return <>
  <div ref={viewport} className="attention-map-scroll" tabIndex={0} role="region" aria-label={regionLabel}
   onFocusCapture={()=>{hadFocusInside.current=true;}}
   onBlurCapture={event=>{if(!viewport.current?.contains(event.relatedTarget))hadFocusInside.current=false;}}>
   <table className="attention-map" aria-label={tableLabel}><thead><tr><th scope="col">Oddział</th>{leftPad>0&&<th aria-hidden="true" style={{width:leftPad,minWidth:leftPad,padding:0}}/>}{visibleDates.map(date=>{const [day,short]=weekdayDate(date,true).split(' ');return <th scope="col" key={date} data-date={date} className={isWeekend(date)?'weekend':''} title={weekdayDate(date)}><span className="map-date">{day}</span> <span className="map-date">{short}</span>{date===today&&<small>dziś</small>}</th>;})}{rightPad>0&&<th aria-hidden="true" style={{width:rightPad,minWidth:rightPad,padding:0}}/>}{summaryLabel?<><th scope="col" title="Brak MM w większości długości">Brak</th><th scope="col" title="Mediana powyżej 10 zł bez dni z większościowym brakiem MM">&gt;10 zł</th><th scope="col" title={summaryLabel}>Dni</th></>:<><th scope="col">MM Top1</th><th scope="col">Udział</th></>}</tr></thead>
   <tbody>{branches.map(branch=>{
    const zones=zonesByLoc.get(branch.location)??[];
    const absent=branch.cells?.filter(cell=>cell.tone==='missing').length;
   return <tr key={branch.location}><th scope="row"><button title={`${locationLabel(branch.location)} · ${zones[0]??''}`} onClick={()=>onOpen(branch.location)}><span className="map-branch-name">{locationLabel(branch.location)}</span> <span className="code">{zones[0]}</span></button></th>
     {leftPad>0&&<td aria-hidden="true" style={{width:leftPad,minWidth:leftPad,padding:0}}/>}{visibleDates.map((date,i)=><td key={date} data-col-index={startCol+i}>{renderCell(branch,date,zones,startCol+i)}</td>)}{rightPad>0&&<td aria-hidden="true" style={{width:rightPad,minWidth:rightPad,padding:0}}/>}{summaryLabel?<><td>{absent}</td><td>{branch.problems-absent}</td><td className="map-total">{branch.problems}</td></>:<><td>{branch.top}/{branch.comparable}</td><td className="map-total">{topShare(branch.top,branch.comparable)}</td></>}</tr>;
   })}</tbody></table>
  </div>
  <p ref={legendRef} className="map-legend">{legend}</p>
 </>;
});

export const AttentionMap=React.memo(function AttentionMap({branches,dates,locations,events=[],onOpen}) {
 const hasEvents=events.length>0;
 return <MarketMap branches={branches} dates={dates} locations={locations} onOpen={onOpen} scrollKey="attention"
  regionLabel="Mapa cen oddziałów według dat startu"
  summaryLabel="Liczba dni z brakiem MM w większości długości pasma lub medianą MM − konkurent ponad 10 PLN/dobę"
  legend={<>{[['missing','brak MM'],['over-2','+ MM droższe'],['neutral','do ±5 PLN'],['under-2','− MM tańsze'],['nodata','? brak danych']].map(([tone,label])=><span key={tone}><i className={'legend-square tone-'+tone} aria-hidden="true"/>{label}</span>)}<span><i className="legend-partial" aria-hidden="true"/>częściowy brak MM</span><span>Mediana MM − konkurent · PLN/dobę · dni z brakiem w większości pasma lub medianą &gt;10 zł</span></>}
  renderCell={(branch,date,zones,index)=>{
   const cell=branch.cells[index];
   const entries=hasEvents?eventsForDay(events,date,zones):[];
   const description=(cell.missing?`Brak MM: ${cell.missing}/${cell.total} sprawdzeń, najem ${cell.missingDurations.join(', ')} dni. `:'')+(cell.tone==='missing'?'Brak oferty MM':cell.tone==='nodata'?'Brak potwierdzonych danych':cell.value===0?'Taka sama cena':`MM ${cell.value>0?'droższe':'tańsze'} o ${PL_PLAIN.format(Math.abs(cell.value))} PLN/dobę`);
   const label=`${locationLabel(branch.location)}, ${weekdayDate(date)}: ${description}${entries.length?' · '+entries.map(e=>e.title).join(', '):''}`;
   return <button className={`map-cell tone-${cell.tone}`} aria-label={label} title={label} onClick={()=>onOpen(branch.location,date)}>{cell.tone==='missing'?'brak':cell.tone==='nodata'?'?':signedPrice(cell.value,Number.isInteger(cell.value)?0:2)}{cell.missing>0&&cell.tone!=='missing'&&<span className="partial-missing-dot" title={`Brak MM dla najmu: ${cell.missingDurations.join(', ')} dni`} aria-hidden="true"/>}{entries.length>0&&<CalendarDays size={12}/>}</button>;
  }}/>;
});
