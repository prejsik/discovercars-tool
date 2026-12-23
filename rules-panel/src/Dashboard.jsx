import React,{useMemo} from 'react';
import {ArrowRight,Download,RotateCcw} from 'lucide-react';
import {timestamp} from './display.mjs';
import {weekdayDate} from './visual-format.mjs';
import {warsawToday} from './market-model.mjs';
import {countLabel,locationLabel} from './operations.mjs';
import {nextSchedule} from './change-review.mjs';
import {branchRanking,dashboardOverview,topShare} from './dashboard-model.mjs';
import {reviewDayLabel} from './panel-format.mjs';

const countTone=count=>count?undefined:'zero';

export function Dashboard({workspace,onMarket,market,changeCount=0,largeCount=0,onReview,onDiagnostics,transmission='automatic',onTransmissionChange}) {
 const {report,excel,links={},executions}=workspace?.status??{};
 const {data,busy,error,load}=market;
 const setTransmission=onTransmissionChange;
 const today=warsawToday(),overview=useMemo(()=>dashboardOverview(data,today,transmission),[data,today,transmission]);
 const ranking=useMemo(()=>branchRanking(overview.rows),[overview]);
 const old=report&&Date.now()-Date.parse(report.sourceStartedAt)>86400000;
 const next=nextSchedule(__SCRAPER_PLAN__),last=executions?.latestScrape;
 const latestUnknown=last&&last.runId!==report?.runId;
 const excelState=latestUnknown?'Sprawdź ostatni przebieg':report?.quality==='failure'?'Excel nieopublikowany':excel?'Excel dostępny':'Brak poprawnego Excela';
 const coverage=report?.coverage?.expected>0?(100*report.coverage.found/report.coverage.expected).toLocaleString('pl-PL',{maximumFractionDigits:1})+'% sprawdzeń':null;
 const longDay=reviewDayLabel(today);
 return <section className="operations-dashboard" aria-label="Podsumowanie raportu">
  <div className="dashboard-status">
   <div><span>Raport cen</span><strong>{!report?'Brak potwierdzonego raportu':old?'Starszy niż 24 h':'Aktualny'}</strong><small>{report?.sourceStartedAt?'Zbieranie cen od '+timestamp(report.sourceStartedAt):'Brak czasu odczytu cen'}{coverage&&' · '+coverage}</small></div>
   <div><span>Excel</span><button className="text-button" onClick={onDiagnostics}>{excelState}</button><small>{latestUnknown?'Diagnostyka ostatniego uruchomienia':report?.incident?.title??(excel?timestamp(excel.generatedAt):'Brak plików')}</small></div>
   <div><span>Szkic zasad</span>{changeCount>0?<><button className="text-button" onClick={onReview}>{countLabel(changeCount,'zmiana','zmiany','zmian')} · Przejrzyj</button><small>{largeCount?countLabel(largeCount,'duża zmiana','duże zmiany','dużych zmian'):'Brak dużych zmian'}</small></>:<strong>Brak zmian w szkicu</strong>}</div>
   <div><span>Następny planowany start</span><strong>{next?next.time:'Brak harmonogramu'}</strong><small>{next?weekdayDate(next.date)+' · rolling '+next.rollingDays+' dni':''} · czas polski</small></div>
  </div>
  <header className="dashboard-heading"><div><h2>Przegląd na {longDay}</h2><p>Najbliższe 14 dni · {data?countLabel(overview.locationCount,'oddział','oddziały','oddziałów'):'odczyt oddziałów'} · najem 2–14 dni · {transmission==='automatic'?'automaty':'wszystkie auta'} · {data?overview.rows.length.toLocaleString('pl-PL'):'—'} sprawdzeń</p></div><button className="button primary" onClick={()=>onMarket('all',null,[],transmission)}>Zacznij przegląd<ArrowRight size={17}/></button></header>
  <div className="overview-actions"><div className="segmented" role="group" aria-label="Skrzynia na Pulpicie">{[['all','Wszystkie auta'],['automatic','Automaty']].map(([value,label])=><button key={value} aria-pressed={transmission===value} onClick={()=>setTransmission(value)}>{label}</button>)}</div>
  <div className="review-actions">{excel&&links.import&&<a className="button" href={links.import}><Download size={17}/>Import · {timestamp(excel.generatedAt)}</a>}{excel&&links.recommendations&&<a className="button" href={links.recommendations}><Download size={17}/>Rekomendacje · {timestamp(excel.generatedAt)}</a>}</div></div>
  {excel&&report?.runId!==excel.runId&&<p className="alert">Pliki Excel pochodzą z innego uruchomienia niż raport cen. Nie przedstawiamy ich jako nowych plików tego przebiegu.</p>}
  {busy&&<p role="status">Odczytywanie raportu cenowego…</p>}
  {error&&<div role="alert" className="alert error">{error}<button className="button" onClick={load}><RotateCcw size={16}/>Ponów odczyt cen</button></div>}
  {data&&<><div className="dashboard-metrics">{overview.metrics.map(metric=><button key={metric.reason} className="dashboard-metric" onClick={()=>onMarket(metric.reason,null,[],transmission,metric.reason==='reserve'?{from:overview.dates[0],to:overview.dates.at(-1)}:null)}><span>{metric.label}</span><strong>{metric.count.toLocaleString('pl-PL')}</strong><small>w {metric.branches} z {overview.locationCount} oddziałów</small></button>)}</div>

  <div className="comparison-scroll">
    <table className="comparison ranking" aria-label="Porównanie oddziałów">
      <thead><tr><th>Oddział</th><th>Bez MM</th><th>Drożej &gt;10 zł</th><th>Zapas ≥30 zł</th><th>Top1</th><th>Udział Top1</th><th>Porównano</th><th>Bez danych</th></tr></thead>
      <tbody>{ranking.map(branch=><tr key={branch.location}>
        <th scope="row"><button className="text-button" onClick={()=>onMarket('all',{location:branch.location},[],transmission,{from:overview.dates[0],to:overview.dates.at(-1)})}>{locationLabel(branch.location)}</button></th>
        <td className={!branch.missing?'zero':branch.missing>branch.comparable?'flag severe':'flag'}>{branch.missing}</td><td className={countTone(branch.over)}>{branch.over}</td><td className={countTone(branch.reserve)}>{branch.reserve}</td>
        <td className={countTone(branch.top)}>{branch.top}</td><td>{branch.comparable>0&&<meter min={0} max={branch.comparable} value={branch.top} aria-label="Udział Top1"/>}<span className="share">{topShare(branch.top,branch.comparable)}</span></td>
        <td className={countTone(branch.comparable)}>{branch.comparable}</td><td className={countTone(branch.unavailable)}>{branch.unavailable}</td>
      </tr>)}</tbody>
    </table>
  </div>
  <p className="evidence-note">Top1 obejmuje remisy wśród sprawdzeń z obiema cenami. Zapas dotyczy potwierdzonego pierwszego miejsca. Kwoty w PLN brutto za dobę.</p>
  </>}
 </section>;
}
