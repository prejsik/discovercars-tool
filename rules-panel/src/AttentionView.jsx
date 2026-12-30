import React,{useMemo,useState,useEffect} from 'react';
import {ChevronLeft,ChevronRight} from 'lucide-react';
import {AttentionMap} from './AttentionMap.jsx';
import {buildAttentionMap} from './attention-map.mjs';
import {validDate,dateRange} from './market-model.mjs';
import {branchOverview,countLabel,locationLabel} from './operations.mjs';
import {BandMatrix} from './BandMatrix.jsx';
import {ReserveScenarios} from './ReserveScenarios.jsx';
export const AttentionView=React.memo(function AttentionView({data,onSelect,request,model,workspace,service,calendar,onRules,onExcel,active=true,rulesModel=model,filters,onFilters,band,reason,excelSelection,mapLocations=null}) {
 const {from,to,transmission}=filters;
 const location=filters.location==='*'?'':filters.location;
 const setLocation=value=>onFilters({location:value||'*'});
 const [highlight,setHighlight]=useState(request?.row?.date??'');
 const rangeValid=validDate(from)&&validDate(to)&&from<=to&&Date.parse(to)-Date.parse(from)<366*86400000;
 const keepMounted=Boolean(location)||reason==='reserve';
 const needRows=Boolean(active)||keepMounted;
 const rows=useMemo(()=>needRows&&rangeValid?(data?.rows??[]).filter(r=>r.transmission===transmission&&r.duration>=2&&r.duration<=14&&r.date>=from&&r.date<=to):[],[data,from,to,transmission,rangeValid,needRows]);
 const branches=useMemo(()=>branchOverview(rows),[rows]);
 useEffect(()=>{onSelect(null);},[from,to,transmission,location,reason,onSelect]);

 const dates=useMemo(()=>rangeValid?dateRange(from,to):[],[from,to,rangeValid]);
 const map=useMemo(()=>active?buildAttentionMap(rows,dates,band,data?.report?.durations):[],[rows,dates,band,data?.report?.durations,active]);
 // The branch filter narrows the map and prev/next; a branch outside it, or picked alone, steps through all branches.
 const picked=useMemo(()=>mapLocations===null?map:map.filter(branch=>mapLocations.includes(branch.location)),[map,mapLocations]);
 const visibleMap=reason==='all'?picked:picked.filter(branch=>branch.cells.some(cell=>cell.problem));
 const navigation=picked.length>1&&picked.some(item=>item.location===location)?picked:map;
 // Stable reference: ReserveScenarios resets paging and selection whenever its rows change.
 const reserveRows=useMemo(()=>location||mapLocations===null?rows:rows.filter(row=>mapLocations.includes(row.location)),[rows,location,mapLocations]);
 function openBranch(name,date=''){setLocation(name);setHighlight(date);}
 const position=navigation.findIndex(item=>item.location===location),summary=branches.find(item=>item.location===location);
 if(!active&&!keepMounted)return null;
 if(reason==='reserve')return <ReserveScenarios rows={reserveRows} location={location} onSelect={onSelect}/>;
 return <section className="attention-view" aria-label="Przegląd oddziałów">
 {location?<header className="branch-header"><div className="branch-breadcrumb">
  <button className="text-button branch-back" aria-label="Wszystkie oddziały ›" onClick={()=>setLocation('')}><span>Wszystkie oddziały ›</span><span className="mobile-back-label">Oddziały ›</span></button>
  <button className="icon-button" title="Poprzedni oddział" aria-label="Poprzedni oddział" disabled={position<=0} onClick={()=>openBranch(navigation[position-1].location)}><ChevronLeft size={18}/></button>
  <h2 title={locationLabel(location)}>{locationLabel(location)}</h2>
  <button className="icon-button" title="Następny oddział" aria-label="Następny oddział" disabled={position<0||position>=navigation.length-1} onClick={()=>openBranch(navigation[position+1].location)}><ChevronRight size={18}/></button>
  <span className="branch-position">{position+1} z {navigation.length}</span>
 </div>{summary&&<p>{countLabel(summary.missingDates,'dzień','dni','dni')} bez MM · MM droższe o ponad 10 zł/d w {summary.over} z {summary.comparable} porównań · bez danych {summary.unavailable}</p>}</header>:<h2>Przegląd oddziałów</h2>}
 {!rangeValid&&<p role="alert">Początek zakresu musi poprzedzać koniec.</p>}
 {!location?<AttentionMap branches={visibleMap} dates={dates} locations={data?.locations??[]} events={calendar?.items??[]} onOpen={openBranch}/>:<>{data&&<BandMatrix group={excelSelection.group} zone={excelSelection.zone} activeView={active} rulesModel={rulesModel} data={data} rows={rows.filter(r=>r.location===location)} dates={dates} location={location} transmission={transmission} model={model} workspace={workspace} service={service} onSelect={onSelect} highlight={highlight} onRules={onRules} onExcel={onExcel}/>}</>}
 {!rows.length&&<p>Brak danych w wybranym zakresie.</p>}
 {!location&&rows.length>0&&!picked.length&&<p>Wybierz co najmniej jeden oddział.</p>}
 {!location&&rows.length>0&&picked.length>0&&reason==='problems'&&!visibleMap.length&&<p>Brak oddziałów z problemami w wybranym paśmie.</p>}
 </section>;
});
