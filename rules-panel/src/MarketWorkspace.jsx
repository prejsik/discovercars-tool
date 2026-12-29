import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, ChartLine, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, FileSpreadsheet, ListFilter, Search, Table2, TriangleAlert } from 'lucide-react';
import {PriceCalendar,DurationChips} from './PriceCalendar.jsx';
import {monthLabel,weekdayDate,signedPrice} from './visual-format.mjs';
import {ViewTabs} from './ViewTabs.jsx';
import { MarketDetail } from './MarketDetail.jsx';
import { AttentionView } from './AttentionView.jsx';
import { TopOneComparison } from './TopOneComparison.jsx';
import { BranchFilter,branchSummary } from './BranchFilter.jsx';
import { gapLabel,priceScale } from './market-review.mjs';
import { PricesView } from './PricesView.jsx';
import { CalendarEvents } from './CalendarEvents.jsx';
import { timestamp } from './display.mjs';
import { dateRange, eventsForDay, lineSegments, money, monthDates, initialMarketWindow, scenarioLink, validDate, warsawToday } from './market-model.mjs';
import './market.css';
import {locationLabel} from './operations.mjs';
import {knownGroups} from './policy.mjs';
import {reportFreshness} from './panel-format.mjs';

const dayLabel=day=>`${day.slice(8)}.${day.slice(5,7)}.${day.slice(0,4)}`;
const SHORT_MONEY_STD=new Intl.NumberFormat('pl-PL',{maximumFractionDigits:0,notation:'standard'});
const SHORT_MONEY_CMP=new Intl.NumberFormat('pl-PL',{maximumFractionDigits:0,notation:'compact'});
const shortMoney=value=>value===null?'—':(value>=10000?SHORT_MONEY_CMP:SHORT_MONEY_STD).format(value);
const tabs=[['attention','Przegląd rynku',ListFilter],['top-one','Stawki Top1',Table2],['chart','Wykres',ChartLine],['calendar','Kalendarz cen',CalendarDays],['excel','Stawki w Excelu',FileSpreadsheet]];

export const MarketWorkspace = React.memo(function MarketWorkspace({model,workspace,service,calendar,market,request,onRules,active=true,rulesModel=model}) {
  const [view,setView]=useState('attention');const {data,busy,error,load}=market;const handledRequest=useRef(null);
  const [location,setLocation]=useState('*');const [transmission,setTransmission]=useState('automatic');
  const [durations,setDurations]=useState([3]);const [from,setFrom]=useState('');const [to,setTo]=useState('');const [month,setMonth]=useState(warsawToday().slice(0,7));
  const [calendarDuration,setCalendarDuration]=useState(3);
  const [band,setBand]=useState('3-4'),[reason,setReason]=useState('all');
  const [filtersOpen,setFiltersOpen]=useState(false);
  const [mapLocations,setMapLocations]=useState(null);
  const shownDuration=durations.includes(calendarDuration)?calendarDuration:durations[0];
  // Back to the map from a branch picked alone in the filter shows all branches again; from a map row it keeps the filter.
  const changeFilters=useCallback(patch=>{if('from' in patch)setFrom(patch.from);if('to' in patch)setTo(patch.to);if('transmission' in patch)setTransmission(patch.transmission);if('location' in patch){setLocation(patch.location);if(patch.location==='*')setMapLocations(old=>old?.length===1?null:old);}},[]);
  const [selected,setSelected]=useState(null);const neighbors=useRef([]);const selectRow=useCallback((row,items=[])=>{neighbors.current=items;setSelected(row);},[]);
  /** The branch filter: null = all; one branch opens it (detail, chart, calendar, Excel); several narrow the map and Top1. */
  function changeLocations(values){setMapLocations(values);setLocation(values?.length===1?values[0]:'*');selectRow(null);}
  const [excelGroup,setExcelGroup]=useState(undefined);
  const [excelVisited,setExcelVisited]=useState(false);const [excelZone,setExcelZone]=useState('');const [excelDuration,setExcelDuration]=useState(3);
  const marketLocations=model.locations.locations??model.locations;
  const branchZones=marketLocations.find(l=>l.scraper_label===location)?.zones??[];
  const groups=knownGroups(model),group=excelGroup??(groups.includes('CDMV')?'CDMV':groups[0]);
  const zone=branchZones.includes(excelZone)?excelZone:branchZones[0]??'';
  useEffect(()=>{if(view==='excel')setExcelVisited(true);},[view]);
  const excelDurationResolved=durations.includes(excelDuration)?excelDuration:durations[0]??3;
  const excelSelection=useMemo(()=>({group,zone,duration:excelDurationResolved,transmission,from,to}),[group,zone,excelDurationResolved,transmission,from,to]);
  const attentionFilters=useMemo(()=>({from,to,transmission,location}),[from,to,transmission,location]);
  function changeExcel(patch) {
    if ('group' in patch) setExcelGroup(patch.group);
    if ('zone' in patch) {setExcelZone(patch.zone);const item=marketLocations.find(l=>l.zones.includes(patch.zone));if(item){setLocation(item.scraper_label);}}
    if ('duration' in patch) {setExcelDuration(patch.duration);setDurations([patch.duration]);}
    if ('transmission' in patch) setTransmission(patch.transmission);
    if ('from' in patch) {setFrom(patch.from);if(validDate(patch.from))setMonth(patch.from.slice(0,7));}
    if ('to' in patch) setTo(patch.to);
  }
  const report=workspace?.status?.report;
  const freshness=reportFreshness(data?.report??report);
  useEffect(()=>{if(!data)return;const initial=initialMarketWindow(data);if(initial.from&&!from&&!to){setFrom(initial.from);setTo(initial.to);setMonth(initial.from.slice(0,7));}setLocation(old=>old==='*'||data.rows.some(row=>row.location===old)?old:'*');setSelected(null);},[data]);
  const locations=useMemo(()=>[...new Set((data?.rows??[]).map(r=>r.location))].sort(),[data]);
  const rangeValid=validDate(from)&&validDate(to)&&from<=to&&Date.parse(to)-Date.parse(from)<366*86400000;
  const rows=useMemo(()=>rangeValid?(data?.rows??[]).filter(r=>r.transmission===transmission&&(location==='*'||r.location===location)&&durations.includes(r.duration)&&r.date>=from&&r.date<=to):[],[data,location,transmission,durations,from,to,rangeValid]);
  const scale=useMemo(()=>priceScale(rows),[rows]);
  const days=useMemo(()=>rangeValid?dateRange(from,to):[],[from,to,rangeValid]);
  const applicableZones=data?.locations?.find(l=>l.scraper_label===location)?.zones??[];
  const series=(duration,calendarMonth=false)=>{const source=calendarMonth?(data?.rows??[]).filter(r=>r.transmission===transmission&&r.location===location):rows;const calendarDays=calendarMonth?monthDates(month).filter(day=>data.report.startDates.includes(day)):days;const found=new Map(source.filter(r=>r.duration===duration).map(r=>[r.date,r]));return calendarDays.map(date=>found.get(date)??{date,duration,location,transmission,mm:null,competitor:null,marketConfirmed:false,gap:null,missingScenario:true});};
  const countRows=data&&view==='calendar'?series(shownDuration,true).filter(row=>!row.missingScenario):rows;
  useEffect(()=>{setSelected(null);},[location,transmission,durations,from,to,view,active]);
  useEffect(()=>{if(!request||handledRequest.current===request.id||!data||!from||!to)return;handledRequest.current=request.id;setView('attention');setReason(request.reason==='reserve'?'reserve':!request.reason||request.reason==='all'?'all':'problems');if(request.transmission)setTransmission(request.transmission);if(request.range){setFrom(request.range.from);setTo(request.range.to);}setLocation(request.row?.location??'*');setMapLocations(null);selectRow(null);},[request,data,from,to,selectRow]);
  function changeMonth(value){if(monthDates(value).length)setMonth(value);}
  function shiftMonth(step){const [y,m]=month.split('-').map(Number);changeMonth(new Date(Date.UTC(y,m-1+step,1)).toISOString().slice(0,7));}
  function openExcel(row){const zones=data.locations.find(l=>l.scraper_label===row.location)?.zones??[];if(zones.length){changeExcel({zone:row.excelSelection?.zone??zones[0],group:row.excelSelection?.group??excelGroup,duration:row.duration,transmission:row.transmission,from:row.date,to:row.date});setView('excel');}}
  const reportLink=report?`/api/report/open?runId=${report.runId}`:null;
  const chosenLocations=location!=='*'?[location]:mapLocations;
  const filterSummary=[data?branchSummary(locations,data.locations,chosenLocations):locationLabel(location),transmission==='automatic'?'Automaty':'Wszystkie auta',view==='attention'&&reason==='reserve'?'Top1 · zapas ≥30':view==='attention'&&location==='*'?band.replace('-','–'):view==='attention'?group:durations.join(', ')+' dni'].join(' · ');
  return <section className={`market-workspace ${selected?'has-detail':''}`}>
    {data&&<><button className="mobile-market-filter-toggle" aria-label={`Filtry rynku: ${filterSummary}`} aria-expanded={filtersOpen} aria-controls="shared-market-filters" onClick={()=>setFiltersOpen(open=>!open)}><span>{filterSummary}</span><ChevronDown size={16}/></button><div id="shared-market-filters" className={`market-filters shared-market-filters ${filtersOpen?'is-open':'is-collapsed'}`} aria-label="Filtry rynku">
      <BranchFilter values={locations} locations={data.locations} selected={chosenLocations} onChange={changeLocations}/>
      <label>Skrzynia<select value={transmission} onChange={e=>setTransmission(e.target.value)}><option value="automatic">Automaty</option><option value="all">Wszystkie auta</option></select></label>
      {view!=='calendar'&&<details key={view} className="range-picker"><summary>{dayLabel(from)} – {dayLabel(to)}</summary><div><label>Start od<input type="date" value={from} onChange={e=>{setFrom(e.target.value);if(validDate(e.target.value))setMonth(e.target.value.slice(0,7));}}/></label><label>Start do<input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label></div></details>}
      {view==='attention'&&location==='*'&&reason!=='reserve'&&<div><span className="filter-label">Pasmo Excela</span><div className="segmented" role="group" aria-label="Pasmo mapy">{[['2','2'],['3-4','3–4'],['5-7','5–7'],['8-20','8–20']].map(([value,label])=><button key={value} aria-pressed={band===value} onClick={()=>setBand(value)}>{label}</button>)}</div></div>}
      {view==='attention'&&(location==='*'||reason==='reserve')&&<label>Pokaż<select value={reason} onChange={e=>setReason(e.target.value)}><option value="all">Wszystkie oddziały</option><option value="problems">Tylko z problemami</option><option value="reserve">Top1 z zapasem ≥30 PLN/d</option></select></label>}
      {view==='attention'&&location!=='*'&&reason!=='reserve'&&<><label>Klasa w tabeli<select value={group} onChange={e=>setExcelGroup(e.target.value)}>{groups.map(g=><option key={g}>{g}</option>)}</select></label><div>{branchZones.length===1?<span className="code" aria-label="Kod w tabeli">{zone}</span>:<><span className="filter-label">Kod w tabeli</span><div className="segmented zone-segments" role="group" aria-label="Kod w tabeli">{branchZones.map(z=><button key={z} className="code" aria-pressed={zone===z} onClick={()=>setExcelZone(z)}>{z}</button>)}</div></>}</div></>}
      {view==='calendar'||view==='top-one'?<DurationChips values={durations} onChange={setDurations}/>:view==='chart'?<details className="duration-select"><summary>Długość najmu: {durations.length?durations.join(', '):'brak'} dni</summary><fieldset><legend>Długości najmu</legend>{[...new Set([...(data?.report?.durations?.length?data.report.durations:Array.from({length:13},(_,i)=>i+2)).filter(d=>d>=2&&d<=14),...durations])].sort((a,b)=>a-b).map(d=><label key={d}><input type="checkbox" checked={durations.includes(d)} onChange={e=>setDurations(old=>e.target.checked?[...old,d].sort((a,b)=>a-b):old.filter(n=>n!==d))}/>{d} dni</label>)}</fieldset></details>:null}
    </div></>}
    <div className="market-toolbar"><ViewTabs items={tabs} value={view} onChange={value=>{setView(value);setFiltersOpen(false);}} label="Widok cen"/>{view!=='excel'&&<div className="market-source compact-market-source" title={`Zbieranie cen od ${timestamp(data?.report.sourceStartedAt??report?.sourceStartedAt)}. Ceny na DiscoverCars: PLN brutto/dobę, najtańsze oferty niezależnie od klasy. Dokładne czasy poszczególnych odczytów nie są zapisane.`}><span>{report||data?freshness.label:'Brak potwierdzonego raportu cenowego.'}</span>{freshness.stale&&<span className="source-stale"><TriangleAlert size={14}/>starsze niż 24 h</span>}<button className="text-button" disabled={busy||!report} onClick={load}><Search size={15}/>{busy?'Odczytywanie…':data?'Wczytaj najnowsze':'Wczytaj raport'}</button></div>}{reportLink&&<a className="text-button" href={reportLink} target="_blank" rel="noreferrer"><ExternalLink size={16}/>Pełny raport HTML</a>}</div>
    {excelVisited&&<div hidden={view!=='excel'}><PricesView active={active&&view==='excel'} sharedFilters zones={branchZones} selection={excelSelection} onSelectionChange={changeExcel} model={model} workspace={workspace} service={service}/></div>}
    <div hidden={view==='excel'} className={view==='top-one'?'top-one-content':undefined}>

      {error&&<div className="alert error" role="alert">{error}</div>}
      {busy&&<p role="status">Odczytywanie raportu cenowego…</p>}

      {data&&<>
        {data.report.quality==='failure'&&<div className="alert">Dane rynku są dostępne. Ten przebieg nie opublikował nowych plików Excel.</div>}
      </>}
      <div hidden={view!=='attention'||!data}><AttentionView excelSelection={excelSelection} active={active&&view==='attention'} rulesModel={rulesModel} onRules={onRules} onExcel={openExcel} band={band} reason={reason} filters={attentionFilters} mapLocations={mapLocations} onFilters={changeFilters} calendar={calendar} model={model} workspace={workspace} service={service} key={request?.id??"default"} request={request} data={data} onSelect={selectRow} selected={selected}/></div>
      {data&&<>
        {view!=='calendar'&&!rangeValid&&<p className="alert error">Wybierz prawidłowy zakres dat, nie dłuższy niż rok.</p>}
        {!durations.length&&<p className="alert">Wybierz co najmniej jedną długość najmu.</p>}
        {active&&view==='top-one'&&<TopOneComparison data={data} locations={locations} selected={chosenLocations} days={days} durations={durations} transmission={transmission}
         events={calendar.items} onOpen={name=>changeLocations([name])} onSelect={selectRow}/>}
        <div hidden={view==='attention'||view==='top-one'} className="market-counts"><span><strong>{countRows.length}</strong> sprawdzeń w filtrze</span><span>Top1: <strong>{countRows.filter(r=>r.rank===1&&r.marketConfirmed).length}/{countRows.filter(r=>r.rankLabel&&r.marketConfirmed).length}</strong> ocenionych</span><span>Brak MM: <strong>{countRows.filter(r=>r.marketConfirmed&&r.mm===null).length}</strong></span><span>Bez potwierdzonych danych: <strong>{countRows.filter(r=>!r.marketConfirmed).length}</strong></span></div>
        {!active?null:(view==='chart'||view==='calendar')&&location==='*'?<p>Wybierz jeden oddział: w filtrze „Oddział” kliknij „tylko” przy jego nazwie. Zestawienie wielu oddziałów jest w „Przegląd rynku”.</p>:view==='chart'?durations.map(duration=><PriceChart key={duration} rows={series(duration)} scale={scale} duration={duration} onSelect={row=>selectRow(row,series(duration))}/>):view==='calendar'?<>
          <div className="calendar-month"><button className="icon-button" aria-label="Poprzedni miesiąc cen" title="Poprzedni miesiąc" onClick={()=>shiftMonth(-1)}><ChevronLeft size={18}/></button><strong>{monthLabel(month)}</strong><button className="icon-button" aria-label="Następny miesiąc cen" title="Następny miesiąc" onClick={()=>shiftMonth(1)}><ChevronRight size={18}/></button></div>
          {durations.length>=2&&<div className="segmented" role="group" aria-label="Długość widocznego kalendarza">{durations.map(d=><button key={d} aria-pressed={shownDuration===d} onClick={()=>setCalendarDuration(d)}>{d} dni</button>)}</div>}
          {[shownDuration].filter(Boolean).map(duration=><PriceCalendar key={duration} showDurationHeading={durations.length>1} month={month} rows={series(duration,true)} duration={duration} events={calendar.items} zones={applicableZones} reportDates={data.report.startDates} onSelect={row=>selectRow(row,series(duration,true))}/>)}
          <p className="evidence-note">PLN/dobę, ceny na siatce zaokrąglone. + MM droższe · − MM tańsze · białe tło: różnica do ±5 PLN · brak MM: potwierdzony brak oferty · ?: brak danych · sam numer dnia: poza raportem lub filtrem dat. Dokładne kwoty w szczegółach.</p>
          {calendar.error&&<p className="freshness-warning">Nie potwierdzono oznaczeń wydarzeń. {calendar.error}</p>}
          <details className="technical-details"><summary>Wydarzenia i święta</summary><CalendarEvents calendar={calendar} model={model}/></details>
        </>:null}
        {selected&&<MarketDetail onRules={query=>{setSelected(null);onRules(query);}} model={model} workspace={workspace} service={service} row={selected} data={data} calendar={calendar} canExplain={Boolean(workspace?.status?.excel&&data.locations.some(l=>l.scraper_label===selected.location&&l.zones?.length))} onExcel={()=>{openExcel(selected);setSelected(null);}} onClose={()=>setSelected(null)} neighbors={neighbors.current} onSelect={selectRow}/>}
      </>}
    </div>
  </section>;
});

function PriceChart({rows,duration,scale,onSelect}) {
  const container=useRef(null);const [width,setWidth]=useState(800);const [hovered,setHovered]=useState(null);
  useEffect(()=>{const observer=new ResizeObserver(entries=>setWidth(Math.max(220,Math.floor(entries[0].contentRect.width))));observer.observe(container.current);return()=>observer.disconnect();},[]);
  const height=245,left=48,right=16,top=20,bottom=35;
  const {min,max}=scale;
  const x=i=>left+(width-left-right)*(rows.length<=1?.5:i/(rows.length-1));const y=v=>top+(height-top-bottom)*(1-(v-min)/(max-min));
  const every=Math.max(1,Math.ceil(rows.length*56/(width-left-right)));
  const roughStep=(max-min)/4,magnitude=10**Math.floor(Math.log10(roughStep));
  const tickStep=magnitude*[1,2,2.5,5,10].find(n=>n*magnitude>=roughStep);
  const ticks=Array.from({length:6},(_,i)=>(Math.ceil(min/tickStep)+i)*tickStep).filter(value=>value<=max);
  const peak=Math.max(1,...rows.map(row=>Math.abs(row.gap??0)));
  const bar=Math.min(32,(width-left-right)/Math.max(1,rows.length)*.62);
  const cheaper=rows.some(row=>row.marketConfirmed&&row.gap>0),gapHeight=cheaper?128:72;
  const current=rows.find(r=>r.date===hovered)??null;
  return <section className="market-chart" ref={container} aria-label={`Porównanie cen, ${duration} dni`}><div className="chart-heading"><h2>{duration} dni</h2><div className="chart-legend"><span className="mm-line">MM Cars</span><span className="competitor-line">Najtańszy konkurent</span><span>PLN/dobę</span></div></div>
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} aria-label={`Ceny według dat startu, ${duration} dni`}>
      {ticks.map(value=><g key={value}><line x1={left} x2={width-right} y1={y(value)} y2={y(value)} className="chart-grid"/><text x={left-8} y={y(value)+4} textAnchor="end">{shortMoney(value)}</text></g>)}
      {['mm','competitor'].map(key=>lineSegments(rows,key,x,y).map((points,i)=><polyline className={`chart-line ${key}`} key={key+i} points={points}/>))}
      {rows.map((row,i)=><g key={row.date} role="button" tabIndex={0} aria-label={`${dayLabel(row.date)}, MM ${money(row.mm)} PLN, konkurencja ${money(row.competitor)} PLN`} onMouseEnter={()=>setHovered(row.date)} onFocus={()=>setHovered(row.date)} onClick={()=>onSelect(row)} onKeyDown={e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();onSelect(row);}}}><title>{dayLabel(row.date)} · MM {money(row.mm)} · {row.provider??'Konkurencja'} {money(row.competitor)}</title><rect x={x(i)-Math.max(4,(width-left-right)/Math.max(1,rows.length)/2)} y={top} width={Math.max(8,(width-left-right)/Math.max(1,rows.length))} height={height-top-bottom} fill="transparent"/>{['mm','competitor'].map(key=>row[key]!==null?<circle key={key} className={`chart-point ${key}`} cx={x(i)} cy={y(row[key])} r={row.date===hovered?5:3}/>:null)}</g>)}
      {rows.map((row,i)=>i%every===0&&<text key={row.date} x={x(i)} y={height-9} textAnchor="middle">{row.date.slice(8)}.{row.date.slice(5,7)}</text>)}
    </svg>
    <div className="gap-title">MM − konkurent · PLN/dobę</div>
    <svg width="100%" height={gapHeight} viewBox={`0 0 ${width} ${gapHeight}`} aria-label="Różnica cen w PLN za dobę">
      <line className="chart-grid" x1={left-16} x2={width} y1="64" y2="64"/>
      <text x="12" y="68">0</text>
      {rows.map((row,i)=>{
        const missing=!Number.isFinite(row.gap)||!row.marketConfirmed;
        const value=missing?0:-row.gap;
        const size=Math.abs(value)*46/peak;
        return <g key={row.date}>
          <title>{dayLabel(row.date)} · {gapLabel(row.gap)}</title>
          <rect x={x(i)-bar/2} y={value>0?64-size:64} width={bar} height={size} fill={value>0?'#ab3725':'#17633c'}/>
          {bar>=23&&<text x={x(i)} y={value>=0?57-size:79+size} textAnchor="middle">{!missing?signedPrice(value,0):row.marketConfirmed&&row.mm===null?'brak':'?'}</text>}
        </g>;
      })}
    </svg>
    <div className="comparison-scroll"><table className="comparison daily-prices" aria-label="Dokładne stawki według daty odbioru">
      <thead><tr><th>Odbiór</th>{rows.map(row=><th key={row.date}>{weekdayDate(row.date,true)}</th>)}</tr></thead>
      <tbody>{[['mm','MM'],['competitor','Konkurent'],['gap','MM − konk.']].map(([key,label])=><tr key={key}><th>{label}</th>
        {rows.map(row=><td key={row.date}>{!row.marketConfirmed?'?':key==='mm'&&row.mm===null?'brak MM':key==='gap'?Number.isFinite(row.gap)?signedPrice(-row.gap):'—':money(row[key])}</td>)}
      </tr>)}</tbody>
    </table></div>
    <div className="chart-readout" aria-live="polite">{current?<><strong>{dayLabel(current.date)}</strong><span>MM: {money(current.mm)}</span><span>{current.provider??'Konkurencja'}: {money(current.competitor)}</span><span>{gapLabel(current.gap)} · {gapLabel(current.totalGap,true)}</span></>:<span>{rows.length?`${dayLabel(rows[0].date)} – ${dayLabel(rows.at(-1).date)}`:'Brak dat w wybranym zakresie'}</span>}</div>
  </section>;
}


