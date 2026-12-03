import React,{useEffect,useId,useRef,useState} from 'react';
import {ChevronDown,Search} from 'lucide-react';
import {groupedLocations} from './panel-format.mjs';

const plural=n=>n===1?'oddział':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'oddziały':'oddziałów';

/** Branches as one alphabetical list with the presets that match them (all, airports, other). */
export function branchOptions(values,locations) {
 const groups=groupedLocations(values,locations);
 const items=groups.flatMap(group=>group.items).sort((a,b)=>a.label.localeCompare(b.label,'pl'));
 const presets=groups.length>1?groups.map(group=>({label:group.label,values:group.items.map(item=>item.value)})):[];
 return {items,presets};
}

/** Short text for the filter button and the mobile filter summary; `selected` null means all branches. */
export function branchSummary(values,locations,selected) {
 const {items,presets}=branchOptions(values,locations);
 const chosen=selected?.filter(value=>values.includes(value))??values;
 if(selected===null||chosen.length===values.length&&values.length>1)return 'Wszystkie oddziały';
 if(!chosen.length)return 'Nie wybrano oddziału';
 if(chosen.length===1)return items.find(item=>item.value===chosen[0])?.label??chosen[0];
 const preset=presets.find(item=>item.values.length===chosen.length&&item.values.every(value=>chosen.includes(value)));
 return preset?`${preset.label} (${chosen.length})`:`${chosen.length} ${plural(chosen.length)}`;
}

/**
 * The only branch filter in "Ceny i rynek". `selected` null means all branches; one branch opens its
 * detail (and is what Wykres, Kalendarz and Excel need), several narrow the map and Top1.
 * Checkboxes keep the list open; "tylko" and the presets pick at once.
 */
export function BranchFilter({values,locations,selected,onChange}) {
 const [open,setOpen]=useState(false),[query,setQuery]=useState('');
 const root=useRef(null),search=useRef(null),labelId=useId(),listId=useId();
 const {items,presets}=branchOptions(values,locations);
 const chosen=selected?.filter(value=>values.includes(value))??values;
 const all=selected===null||chosen.length===values.length&&values.length>1;
 const same=list=>list.length===chosen.length&&list.every(value=>chosen.includes(value));
 const needle=query.trim().toLocaleLowerCase('pl');
 const shown=needle?items.filter(item=>item.label.toLocaleLowerCase('pl').includes(needle)||item.value.toLocaleLowerCase('pl').includes(needle)):items;
 useEffect(()=>{
  if(!open)return;
  if(matchMedia('(pointer: fine)').matches)search.current?.focus();
  const outside=event=>{if(!root.current?.contains(event.target))setOpen(false);};
  const escape=event=>{if(event.key==='Escape'){setOpen(false);root.current?.querySelector('.branch-filter-button')?.focus();}};
  document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
  return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);};
 },[open]);
 useEffect(()=>{if(!open)setQuery('');},[open]);
 // Every branch ticked means "all"; with a single branch in the report, picking it still opens that branch.
 function pick(list,close=false){onChange(list.length===values.length&&list.length>1?null:list);if(close)setOpen(false);}
 return <div className="branch-filter" ref={root}>
  <span className="filter-label" id={labelId}>Oddział</span>
  <button type="button" className="branch-filter-button" aria-labelledby={labelId} aria-describedby={`${labelId}-value`} aria-expanded={open} aria-controls={listId} onClick={()=>setOpen(value=>!value)}>
   <span id={`${labelId}-value`}>{branchSummary(values,locations,selected)}</span><ChevronDown size={16} aria-hidden="true"/>
  </button>
  {open&&<div className="branch-filter-pop" id={listId} role="group" aria-label="Wybór oddziałów">
   <label className="branch-filter-search"><Search size={15} aria-hidden="true"/><input ref={search} type="search" placeholder="Szukaj oddziału lub kodu" aria-label="Szukaj oddziału" value={query} onChange={event=>setQuery(event.target.value)}/></label>
   <div className="branch-filter-presets" role="group" aria-label="Szybki wybór oddziałów">
    <button type="button" aria-pressed={all} onClick={()=>{onChange(null);setOpen(false);}}>Wszystkie</button>
    {presets.map(preset=><button type="button" key={preset.label} aria-pressed={!all&&same(preset.values)} onClick={()=>pick(preset.values,true)}>{preset.label}</button>)}
   </div>
   <ul className="branch-filter-list">
    {shown.map(item=><li key={item.value}>
     <label><input type="checkbox" checked={chosen.includes(item.value)} onChange={event=>pick(event.target.checked?[...chosen,item.value]:chosen.filter(value=>value!==item.value))}/><span>{item.label}</span></label>
     <button type="button" className="branch-only" aria-label={`Tylko ${item.label}`} onClick={()=>pick([item.value],true)}>tylko</button>
    </li>)}
    {!shown.length&&<li className="branch-filter-empty">Brak oddziału „{query.trim()}”.</li>}
   </ul>
   <div className="branch-filter-footer"><span>Zaznaczone: {chosen.length} z {values.length}</span><button type="button" className="text-button" disabled={!chosen.length} onClick={()=>pick([])}>Wyczyść</button></div>
  </div>}
 </div>;
}
