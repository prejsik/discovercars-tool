const PL2=new Intl.NumberFormat('pl-PL',{minimumFractionDigits:2,maximumFractionDigits:2});
const WARSAW_TODAY_FMT=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Warsaw'});
const validDateCache=new Map();
const MAX_CACHE=4096;
export const money=value=>typeof value==='number'&&Number.isFinite(value)?PL2.format(value):'Brak danych';
export const warsawToday=()=>WARSAW_TODAY_FMT.format(new Date());
export const validDate=value=>{
 if(typeof value!=='string')return false;
 const hit=validDateCache.get(value);
 if(hit!==undefined)return hit;
 const ok=/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number(value.slice(0,4))>=1900&&Number(value.slice(0,4))<=2200&&Number.isFinite(Date.parse(value))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;
 if(validDateCache.size>=MAX_CACHE)validDateCache.clear();
 validDateCache.set(value,ok);
 return ok;
};
export const plusDays=(date,count)=>new Date(Date.parse(date+'T12:00:00Z')+count*86400000).toISOString().slice(0,10);
export function initialMarketWindow(data) {
 const dates=(data?.report?.startDates?.length?data.report.startDates:(data?.rows??[]).map(row=>row.date)).filter(validDate).sort();
 return dates.length?{from:dates[0],to:plusDays(dates[0],13)}:{from:'',to:''};
}
export function dateRange(from,to) {if(!validDate(from)||!validDate(to)||from>to)return [];const days=Math.min(366,Math.round((Date.parse(to)-Date.parse(from))/86400000)+1);return Array.from({length:days},(_,i)=>plusDays(from,i));}
export function monthDates(month) {if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||!validDate(month+'-01'))return [];const [year,m]=month.split('-').map(Number);return dateRange(month+'-01',`${month}-${new Date(Date.UTC(year,m,0)).getUTCDate()}`);}
export function lineSegments(rows,key,x,y) {
  const result=[];let part=[];
  for(let i=0;i<rows.length;i++){const value=rows[i][key];if(typeof value==='number'&&Number.isFinite(value))part.push(`${x(i)},${y(value)}`);else if(part.length){result.push(part.join(' '));part=[];}}
  if(part.length)result.push(part.join(' '));return result;
}
export function eventsForDay(events,date,zones) {return events.filter(e=>e.active!==false&&e.start<=date&&e.end>=date&&(e.zones.includes('*')||zones.some(zone=>e.zones.includes(zone))));}
export function scenarioLink(runId,row) {
  const query=new URLSearchParams({runId,view:row.transmission,from:row.date,to:row.date,duration:String(row.duration),location:row.location,branches:'all'});
  return `/api/report/open?${query}`;
}
export function priceTone(value){
 if(!Number.isFinite(value))return 'nodata';
 if(value>=40)return 'over-4';if(value>=20)return 'over-3';if(value>=10)return 'over-2';if(value>5)return 'over-1';
 if(value<=-30)return 'under-3';if(value<=-20)return 'under-2';if(value < -5)return 'under-1';
 return 'neutral';
}
export const MARKET_MAP_WINDOW_THRESHOLD=21;
export const MARKET_MAP_OVERSCAN=4;
export function computeColumnWindow({total,scrollLeft=0,viewportWidth=1440,colWidth=62,stickyWidth=230,threshold=MARKET_MAP_WINDOW_THRESHOLD,overscan=MARKET_MAP_OVERSCAN}) {
 if(total<=threshold)return {windowed:false,start:0,end:total,leftPad:0,rightPad:0};
 const safeCol=Math.max(1,colWidth);
 const visibleW=Math.max(120,viewportWidth-stickyWidth);
 const clampedScroll=Math.max(0,scrollLeft);
 const start=Math.max(0,Math.min(total-1,Math.floor(clampedScroll/safeCol)-overscan));
 const end=Math.min(total,Math.max(start+1,Math.ceil((clampedScroll+visibleW)/safeCol)+overscan));
 return {windowed:true,start,end,leftPad:Math.round(start*safeCol),rightPad:Math.round((total-end)*safeCol)};
}
