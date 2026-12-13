import {overviewRows} from './market-review.mjs';
import {dateRange,plusDays,warsawToday} from './market-model.mjs';
export const reviewReasons={all:'Wszystkie',urgent:'Brak MM lub MM droższe >10 PLN/d',missing:'Brak oferty MM',over:'MM droższe o ponad 10 PLN/d',reserve:'Top1 z zapasem ≥30 PLN/d',unavailable:'Brak potwierdzonych danych'};
export function matchesReview(row,reason) {
 if(reason==='urgent')return matchesReview(row,'missing')||matchesReview(row,'over');
 if(reason==='missing')return row.marketConfirmed&&row.mm===null;
 if(reason==='unavailable')return !row.marketConfirmed;
 if(reason==='over')return row.marketConfirmed&&Number.isFinite(row.mm)&&Number.isFinite(row.competitor)&&row.gap < -10;
 if(reason==='reserve')return row.marketConfirmed&&row.rank===1&&Number.isFinite(row.gap)&&row.gap>=30;
 return true;
}
export function dashboardOverview(data,today=warsawToday(),transmission='automatic') {
 const rows=overviewRows(data,today,transmission),dates=dateRange(today,plusDays(today,13)),locations=new Set(rows.map(row=>row.location));
 const metrics=['missing','over','reserve','unavailable'].map(reason=>{
  const matching=rows.filter(row=>matchesReview(row,reason));
  return {reason,label:reviewReasons[reason],count:matching.length,branches:new Set(matching.map(row=>row.location)).size,days:dates.map(date=>({date,count:matching.filter(row=>row.date===date).length}))};
 });
 return {rows,metrics,locationCount:locations.size,dates};
}

// A missing offer and an unconfirmed read are distinct. Neither is a price comparison.
export function branchRanking(rows) {
  const branches = new Map();
  for (const row of rows) {
    if (!branches.has(row.location)) {
      branches.set(row.location, {location:row.location, missing:0, over:0, reserve:0, unavailable:0, top:0, comparable:0});
    }
    const branch = branches.get(row.location);
    for (const reason of ['missing','over','reserve','unavailable']) {
      if (matchesReview(row, reason)) branch[reason]++;
    }
    if (row.marketConfirmed && Number.isFinite(row.mm) && Number.isFinite(row.competitor)) {
      branch.comparable++;
      if (row.mm <= row.competitor) branch.top++;
    }
  }
  return [...branches.values()].sort((a,b)=>b.missing-a.missing || b.over-a.over || a.location.localeCompare(b.location,'pl'));
}

export function topShare(top, comparable) {
  if (!comparable) return '—';
  return (top === comparable ? 100 : Math.min(99, Math.round(100 * top / comparable))) + '%';
}

// Input is sorted by reserve, date, location and rental length. Retain every
// scenario so the decision for any individual duration is still accessible.
export function groupReserves(rows) {
  const groups=[];
  for (const row of rows) {
    const group=groups.at(-1), last=group?.at(-1);
    if (last && row.provider && row.provider===last.provider && row.location===last.location &&
        row.transmission===last.transmission && row.date===last.date && row.duration===last.duration+1 &&
        row.mm===last.mm && row.competitor===last.competitor) group.push(row);
    else groups.push([row]);
  }
  return groups;
}
