import {locationLabel,countLabel} from './operations.mjs';
import {LocationSelectOptions} from './LocationSelectOptions.jsx';
import {ImpactReview} from './ImpactReview.jsx';
import {DurationWarnings} from './DurationWarnings.jsx';
import {FamilyDates} from './FamilyDates.jsx';
import {canEditFamilyDates,updateFamilyDates} from './family-dates.mjs';
import {familyTitles} from './editor.mjs';
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowRight,
  CalendarDays,
  Check,
  CheckCheck,
  ChevronRight,
  CircleHelp,
  ClipboardCheck,
  Download,
  FileCheck2,
  GitBranch,
  History,
  Layers3,
  ListFilter,
  LockKeyhole,
  MapPin,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Upload as UploadIcon,
  X,
} from "lucide-react";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-ext-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-ext-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-sans/latin-ext-600.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-ext-500.css";
import {ViewTabs} from "./ViewTabs.jsx";
import "./styles.css";
import * as policy from "./policy.mjs";
import { Dashboard } from "./Dashboard.jsx";
import { useMarketReport } from "./useMarketReport.mjs";
import { missingOfferCount } from './panel-format.mjs';
import { warsawToday } from './market-model.mjs';
import { ChangeTable,PublicationDialog,publishLabel } from "./ChangeReview.jsx";
import { AmountField } from "./AmountField.jsx";
import { amountChange,amountValid,confirmedChanges,requiredConfirmations,ruleDifferences,originalRuleFor,ruleScope,sameConfirmation } from "./change-review.mjs";
import { warningChanges } from "./warning-presentation.mjs";
import { createService } from "./service.mjs";
import { filterRules, groupRuleBands, locationOptions, publishBlocker } from "./editor.mjs";
import { modeLabel, timestamp } from "./display.mjs";
import { BusinessEditor, ReasonField } from "./BusinessEditor.jsx";
import { SharedHistory } from "./WorkspaceViews.jsx";
import { BaselineView } from './BaselineView.jsx';
import { ReportsView } from './ReportsView.jsx';
import { RuleContext } from './RuleContext.jsx';
import { MarketWorkspace } from './MarketWorkspace.jsx';
import './redesign.css';
import { useCalendarEvents } from './CalendarEvents.jsx';
import { RuleCalendar } from './RuleCalendar.jsx';
import {
  DURATION_BANDS,
  createModel,
  buildRules,
  validateModel,
  updateRule,
  addRule,
  removeRule,
  setGroupEnabled,
  toDocuments,
  previewPolicy,
  createPolicyPreviewer,
} from "./policy.mjs";
import {
  diffDocuments,
  readDraft,
  persistDraft,
  createProposal,
  downloadJson,
  withDraftLock,
  DRAFT_KEY,
} from "./draft.mjs";
import "./polish.css";
import "./compact.css";
import logo from "./mm-cars-rental.svg";

const MONEY_FMT = new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 2 });
const DATE_FMT = new Intl.DateTimeFormat("pl-PL");
const SNAPSHOT_FMT = new Intl.DateTimeFormat("pl-PL", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "Europe/Warsaw",
  timeZoneName: "short",
});
const TODAY_FMT = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw" });
const dateCache = new Map();
const MAX_DATE_CACHE = 4096;
const money = (value) => MONEY_FMT.format(value);
const date = (value) => {
  if (!value) return "Bezterminowo";
  let hit = dateCache.get(value);
  if (hit !== undefined) return hit;
  hit = DATE_FMT.format(new Date(`${value}T12:00:00`));
  if (dateCache.size >= MAX_DATE_CACHE) dateCache.clear();
  dateCache.set(value, hit);
  return hit;
};
const snapshotTime = (value) => SNAPSHOT_FMT.format(new Date(value));
const today = () => TODAY_FMT.format(new Date());
const service = createService();
const categories = {
  location: "Minima lokalizacji",
  mandatory: "Minima obowiązkowe",
  protected: "Chronione daty",
  priority: "Cel Top 1",
  legacy: "Reguły uzupełniające",
};
const knownGroups = (model) =>
  [
    ...new Set([...model.excel.apply_groups, ...model.excel.excluded_groups]),
  ].sort();
const nav = [
  ["results", "Pulpit", Download],
  ["prices", "Ceny i rynek", Search],
  ["rules", "Zasady cenowe", SlidersHorizontal],
  ["baseline", "Baza i lokalizacje", UploadIcon],
];
const ruleSections = [
  ["rules", "Reguły", SlidersHorizontal],
  ["groups", "Klasy pojazdów", Layers3],
  ["preview", "Sprawdź minimum i ochronę", ClipboardCheck],
  ["history", "Historia zmian", History],
];
const titles = {
  prices: "Ceny i rynek",
  results: "Pulpit",
  diagnostics: "Diagnostyka",
  rules: "Zasady cenowe",
  groups: "Klasy pojazdów",
  preview: "Sprawdź minimum i ochronę",
  history: "Historia zmian",
  review: "Podgląd zmian",
  baseline: "Baza i lokalizacje",
};
const routeView = () => {
  const requested = new URLSearchParams(window.location.search).get('view');
  if (requested === 'results' && new URLSearchParams(window.location.search).has('runId')) return 'diagnostics';
  return Object.hasOwn(titles, requested) ? requested : 'results';
};
const period = (rule) =>
  rule.startDate || rule.endDate
    ? `${date(rule.startDate)} – ${date(rule.endDate)}`
    : "Bezterminowo";
const days = (rule) =>
  rule.minDays === rule.maxDays
    ? `${rule.minDays} ${rule.minDays === 1 ? "dzień" : "dni"}`
    : `${rule.minDays}–${rule.maxDays} dni`;
const groupText = (rule) =>
  !rule.groups?.length || rule.groups.includes("*")
    ? "Wszystkie klasy"
    : rule.groups.join(", ");
const locationLabelMapCache = new WeakMap();
function zoneLabelMap(model) {
  if (!model) return null;
  let map = locationLabelMapCache.get(model);
  if (!map) {
    map = new Map(locationOptions(model).map(item => [item.value, item.label]));
    locationLabelMapCache.set(model, map);
  }
  return map;
}
const scopeText = (rule, model) => {
  if (rule.kind === "airport") return "Wszystkie lotniska";
  if (rule.kind === "city") return "Poza lotniskami";
  if (!rule.zones?.length || rule.zones.includes("*")) return "Wszystkie lokalizacje";
  const labels = zoneLabelMap(model);
  return rule.zones.map(zone => labels?.get(zone) ?? zone).join(", ");
};
async function fetchSnapshot() {
  const response = await fetch("/policy-snapshot.json", { cache: "no-store" });
  if (!response.ok)
    throw new Error(
      "Nie można odczytać zasad. Sprawdź połączenie i dostęp do panelu, a następnie ponów próbę.",
    );
  const data = await response.json();
  if (data.schemaVersion !== 1 || !data.documents || !data.source?.policyHash)
    throw new Error("Nieobsługiwana wersja danych panelu.");
  return data;
}

function App() {
  const calendarEvents=useCalendarEvents(service);
  const [snapshot, setSnapshot] = useState(null);
  const [workspaceData, setWorkspaceData] = useState(null);
  const remote = Boolean(workspaceData?.capabilities.sharedDraft);
  const [actionError, setActionError] = useState("");
  const [reason, setReason] = useState("");
  const actionRef = useRef(false);
  const pendingModelRef = useRef(null);
  const [clockTick, setClockTick] = useState(Date.now());
  const publicationBlocker = publishBlocker(workspaceData, clockTick);
  const [model, setModel] = useState(null);
  const [history, setHistory] = useState([]);
  const [amountConfirmations,setAmountConfirmations]=useState([]);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [publicationDialog,setPublicationDialog]=useState(null);
  const [view, setView] = useState(routeView);
  const [pricesVisited, setPricesVisited] = useState(() => routeView() === 'prices');
  const [marketRequest,setMarketRequest]=useState(null);
  const market=useMarketReport(service,workspaceData?.status?.report,pricesVisited||view==='results'||view==='baseline');
  const [dashboardTransmission,setDashboardTransmission]=useState('automatic');
  const attentionCount=useMemo(()=>missingOfferCount(market.data,warsawToday(),dashboardTransmission),[market.data,dashboardTransmission,clockTick]);
  const [ruleContext,setRuleContext]=useState(null);
  const [ruleView, setRuleView] = useState('list');
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [rulePeriod, setRulePeriod] = useState("current");
  const [editor, setEditor] = useState(null);
  const [stale, setStale] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(null);
  const [draftConflict, setDraftConflict] = useState(false);
  const revisionRef = useRef(null);
  const blockedDraft = Boolean(stale || draftConflict);
  const mainRef = useRef(null);
  useEffect(() => {
    const back = () => { const next = routeView(); setView(next); if (next === 'prices') setPricesVisited(true); };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  const original = useMemo(
    () => (snapshot ? createModel(snapshot.documents) : null),
    [snapshot],
  );
  const rules = useMemo(() => (model ? buildRules(model) : []), [model]);
  const originalRules = useMemo(
    () => (original ? buildRules(original) : []),
    [original],
  );
  const validation = useMemo(
    () =>
      model ? validateModel(model, original) : { errors: [], warnings: [] },
    [model, original],
  );
  const changes = useMemo(
    () =>
      model ? diffDocuments(toDocuments(original), toDocuments(model)) : [],
    [original, model],
  );
  const changedIds = useMemo(() => {
    const byId = new Map(originalRules.map((item) => [item.id, JSON.stringify(item)]));
    return new Set(
      rules
        .filter((rule) => JSON.stringify(rule) !== byId.get(rule.id))
        .map((rule) => rule.id),
    );
  }, [rules, originalRules]);

  function acceptWorkspace(data) {
    if (!data.snapshot?.documents || !data.capabilities)
      throw new Error("Nieprawidłowa odpowiedź workspace. Zachowano szkic tej karty.");
    const source = createModel(data.snapshot.documents);
    const alreadyPublished = Boolean(data.draft && data.publication?.draftRevision === data.draft.revision && data.publication.policyMatchesCurrent === true);
    const sourceChanged = !alreadyPublished && data.draft && ((data.draft.sourceRevision && data.draft.sourceRevision !== data.snapshot.source.revision) || (data.draft.sourceHash && data.draft.sourceHash !== data.snapshot.source.policyHash));
    const restored = alreadyPublished || sourceChanged ? source : data.draft?.model ?? source;
    const checked = validateModel(restored, source);
    if (checked.errors.length) throw new Error(checked.errors.map(item => item.message).join(" "));
    setWorkspaceData(alreadyPublished ? { ...data, draft: null } : data);
    setSnapshot(data.snapshot);
    setModel(restored);
    setAmountConfirmations(alreadyPublished||sourceChanged?[]:data.draft?.amountConfirmations??[]);
    setHistory(data.history ?? []);
    setSaved(alreadyPublished ? null : data.draft?.savedAt ?? null);
    revisionRef.current = data.draft?.revision ?? null;
    setDraftConflict(false);
    setStale(sourceChanged ? data.draft : null);
    pendingModelRef.current = null;
  }

  async function remoteAction(task) {
    if (actionRef.current) throw new Error("Poczekaj na zakończenie bieżącej operacji.");
    actionRef.current = true; setBusy(true); setActionError("");
    try { return await task(); }
    catch (error) {
      if (error.code === "DRAFT_CONFLICT") setDraftConflict(true);
      setActionError(error.message);
      throw error;
    } finally { actionRef.current = false; setBusy(false); }
  }

  async function publishDraft(approved=false) {
    const blocker = publishBlocker(workspaceData);
    if (blocker) {
      setActionError(blocker);
      go("review"); return;
    }
    if(!approved){setPublicationDialog({revision:revisionRef.current});return;}
    if(publicationDialog?.revision!==revisionRef.current){setActionError("Szkic zmienił się od otwarcia potwierdzenia. Sprawdź zmiany ponownie.");setPublicationDialog(null);return;}
    try {
      await remoteAction(async () => {
        const published = await service.publish(revisionRef.current);
        setNotice(`Opublikowano konfigurację: ${published.revision}. Import stawek nie został potwierdzony.`);
        acceptWorkspace(await service.workspace());
        setPublicationDialog(null);
      });
    } catch { /* The API error is displayed without retrying publication. */ }
  }

  async function rollback(revision) {
    if (!window.confirm(`Przygotować szkic z wersji ${revision}? Bieżący szkic współdzielony zostanie zastąpiony; GitHub main pozostanie bez zmian.`)) return;
    try {
      await remoteAction(async () => {
        acceptWorkspace(await service.rollback(revision, revisionRef.current));
        setNotice("Przygotowano szkic z wybranej wersji. Nie opublikowano zmian.");
      });
    } catch { /* The API error is visible above the history. */ }
  }

  async function load() {
    setLoadError("");
    setActionError("");
    try {
      const workspace = await service.workspace();
      if (workspace.capabilities.sharedDraft) { acceptWorkspace(workspace); return; }
      const data = workspace.snapshot;
      const initial = createModel(data.documents);
      const sourceValidation = validateModel(initial, initial);
      if (sourceValidation.errors.length) throw new Error(`Źródłowe zasady wymagają korekty: ${sourceValidation.errors.map(item=>item.message).join(' ')}`);
      const local = readDraft(localStorage, data.source.policyHash);
      revisionRef.current = local.draft?.revision ?? local.revision ?? null;
      setDraftConflict(false);
      setStale(null);
      setHistory([]);
      setSaved(null);
      let restored = initial;
      if (local.state === "restored") {
        const checked = validateModel(local.draft.model, initial);
        if (checked.errors.length)
          setNotice(
            "Zapisany szkic zawiera błędy. Wczytano zasady źródłowe; szkic pozostał w pamięci przeglądarki.",
          );
        else {
          restored = local.draft.model;
          setHistory(local.draft.history);
          setSaved(local.draft.savedAt);
        }
      }
      if (local.state === "stale") {
        setStale(local.draft);
        setNotice(
          "Źródło zasad zmieniło się od zapisania szkicu. Poprzedni szkic nie został zastosowany.",
        );
      }
      if (local.state === "invalid")
        setNotice(
          "Nie udało się odczytać zapisanego szkicu. Wczytano zasady źródłowe.",
        );
      setSnapshot(data);
      setWorkspaceData(workspace);
      setModel(restored);
      setAmountConfirmations(local.state==="restored"?local.draft.amountConfirmations??[]:[]);
    } catch (error) {
      setLoadError(error.message);
      setNotice(error.message);
      setActionError(error.message);
    }
  }
  function refreshWorkspace() {
    if (pendingModelRef.current && !window.confirm("Wczytać zapis serwera? Niezapisane zmiany tej karty zostaną zastąpione. Możesz najpierw pobrać szkic tej karty.")) return;
    load();
  }
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setClockTick(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (remote) return;
    const changed = (event) => {
      if (event.key !== DRAFT_KEY && event.key !== null) return;
      let revision = null;
      try {
        revision = JSON.parse(event.newValue)?.revision ?? null;
      } catch {
        /* Invalid storage also requires attention. */
      }
      if (revision !== revisionRef.current) setDraftConflict(true);
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [remote]);

  function go(next) {
    setView(next);
    if (next === 'prices') setPricesVisited(true);
    const url = new URL(window.location.href);
    url.searchParams.set('view', next);
    url.searchParams.delete('runId');
    window.history.pushState(null, '', url);
    setTimeout(() => {
      mainRef.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }, 0);
  }
  function openMarket(reason='all',row=null,neighbors=[],transmission=null,range=null) {setMarketRequest({id:crypto.randomUUID(),reason,row,neighbors,transmission,range});go('prices');}
  const openRulesContext = useCallback((query) => { setRuleContext(query); go('rules'); }, []);
  async function commit(next, label, changeReason = reason, confirmations = []) {
    if (blockedDraft)
      throw new Error("Rozpocznij nowy szkic na aktualnej wersji zasad.");
    const expectedRevision = revisionRef.current;
    const checked = validateModel(next, original);
    if (checked.errors.length)
      throw new Error(checked.errors.map((item) => item.message).join(" "));
    const accepted=confirmedChanges(requiredConfirmations(next,original),[...amountConfirmations,...confirmations]);
    const delta = diffDocuments(toDocuments(model), toDocuments(next));
    if (!delta.length) return;
    if (remote) {
      pendingModelRef.current = next;
      await remoteAction(async () => {
        const result = await service.save({ expectedRevision, sourceRevision: snapshot.source.revision, sourceHash: snapshot.source.policyHash, model: next, reason: changeReason, amountConfirmations:accepted });
        if (!result.draft?.revision) throw new Error("Serwer nie potwierdził zapisu szkicu. Zachowano bieżącą wersję.");
        acceptWorkspace(result);
        setReason("");
        setNotice("Zapisano szkic współdzielony. Nie opublikowano konfiguracji ani stawek.");
      });
      return;
    }
    const at = new Date().toISOString();
    const nextHistory = [
      ...history,
      { id: crypto.randomUUID(), at, label, changes: delta },
    ].slice(-50);
    try {
      const record = await withDraftLock(() =>
        persistDraft(localStorage, {
          sourceHash: snapshot.source.policyHash,
          model: next,
          history: nextHistory,
          amountConfirmations:accepted,
          expectedRevision,
        }),
      );
      revisionRef.current = record.revision;
      setSaved(at);
      setNotice(
        "Zapisano szkic lokalny. Działające zasady pozostają bez zmian.",
      );
    } catch (error) {
      if (error.code === "DRAFT_CONFLICT") {
        setDraftConflict(true);
        throw error;
      }
      setNotice(
        "Nie udało się zapisać w przeglądarce. Szkic jest tylko w pamięci tej karty; pobierz propozycję przed zamknięciem.",
      );
      setSaved(null);
    }
    setModel(next);
    setAmountConfirmations(accepted);
    setHistory(nextHistory);
  }
  async function reset() {
    if (remote) {
      if (!window.confirm("Rozpocząć edycję od aktualnego źródła? Poprzedni szkic pozostanie w historii; nowe zmiany wymagają zapisu z powodem.")) return;
      setModel(original); setAmountConfirmations([]); setStale(null); pendingModelRef.current = null;
      setNotice("Rozpoczęto edycję od aktualnego źródła. Szkic współdzielony zostanie zastąpiony dopiero po zapisaniu zmian.");
      return;
    }
    if (
      !window.confirm(
        "Rozpocząć szkic od aktualnych zasad źródłowych? Lokalna historia zmian zostanie wyczyszczona.",
      )
    )
      return;
    const expectedRevision = revisionRef.current;
    try {
      const record = await withDraftLock(() =>
        persistDraft(localStorage, {
          sourceHash: snapshot.source.policyHash,
          model: original,
          history: [],
          expectedRevision,
        }),
      );
      revisionRef.current = record.revision;
      setStale(null);
      setDraftConflict(false);
      setModel(original);
      setAmountConfirmations([]);
      setHistory([]);
      setSaved(null);
      setNotice("Wczytano zasady źródłowe. Produkcja nie została zmieniona.");
    } catch (error) {
      if (error.code === "DRAFT_CONFLICT") setDraftConflict(true);
      setNotice(error.message);
    }
  }
  async function exportProposal() {
    setBusy(true);
    const expectedRevision = revisionRef.current;
    try {
      const fresh = remote ? (await service.workspace()).snapshot : await fetchSnapshot();
      const currentDraft = readDraft(localStorage, snapshot.source.policyHash);
      if (
        blockedDraft ||
        (!remote && (currentDraft.draft?.revision ?? currentDraft.revision ?? null) !==
          expectedRevision)
      ) {
        setDraftConflict(true);
        throw new Error(
          "Szkic zmienił się w innej karcie. Wczytaj aktualną wersję przed eksportem.",
        );
      }
      const proposal = createProposal({
        source: snapshot.source,
        currentHash: fresh.source.policyHash,
        documents: toDocuments(model),
        originalDocuments: toDocuments(original),
        errors: validation.errors,
      });
      downloadJson(proposal, `discovercars-zasady-szkic-${today()}.json`);
      setNotice(
        "Pobrano propozycję. Nie opublikowano zmian w GitHub ani w DiscoverCars.",
      );
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }
  const ruleSearchText = useMemo(() => {
    const map = new Map();
    for (const rule of rules) {
      map.set(
        rule.id,
        `${rule.title} ${groupText(rule)} ${scopeText(rule, model)} ${period(rule)}`.toLocaleLowerCase("pl"),
      );
    }
    return map;
  }, [rules, model]);
  const filtered = useMemo(() => {
    if (!model) return [];
    const needle = search.toLocaleLowerCase("pl");
    return filterRules(rules, { today: today(), period: rulePeriod }).filter(
      (rule) =>
        (category === "all" || rule.category === category) &&
        (!needle || (ruleSearchText.get(rule.id) ?? "").includes(needle)),
    );
  }, [model, rules, rulePeriod, category, search, ruleSearchText]);
  if (!model)
    return (
      <div className="boot">
        <SlidersHorizontal size={28} />
        <h1>Panel zasad DiscoverCars</h1>
        {loadError ? (
          <>
            <p role="alert">{loadError}</p>
            <button className="button primary" onClick={load}>
              Ponów odczyt
            </button>
          </>
        ) : (
          <p role="status">Wczytywanie migawki zasad…</p>
        )}
      </div>
    );
  return (
    <div className={view === "baseline" ? "app-shell" : "app-shell compact"} data-view={view}>
      <a className="skip-link" href="#main">
        Przejdź do treści
      </a>
      <aside className="sidebar">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            go("results");
          }}
          aria-label="MM Cars Rental, zasady DiscoverCars"
        >
          {view === 'baseline' ? <>
          <span className="brand-symbol">
            <SlidersHorizontal size={23} />
          </span>
          <span>
            <strong>MM Cars Rental</strong>
            <span>DiscoverCars</span>
          </span>
          </> : <><img src={logo} width="29" height="29" alt=""/><strong>DiscoverCars</strong></>}
        </a>
        <nav aria-label="Panel DiscoverCars">
          {nav.map(([id, label, Icon]) => (
            <button
              key={id}
              className={`nav-item ${view === id || (id === 'rules' && (view === 'review' || ruleSections.some(([section]) => section === view))) ? "active" : ""}`}
              aria-current={view === id || (id === 'rules' && (view === 'review' || ruleSections.some(([section]) => section === view))) ? "page" : undefined}
              aria-label={label}
              onClick={() => go(id)}
            >
              <Icon size={19} />
              <span>{label}</span>
              {id==="prices"&&attentionCount!==null&&<span className="nav-count" title={`Brak oferty MM · najbliższe 14 dni · ${dashboardTransmission==='automatic'?'automaty':'wszystkie auta'}`} aria-label={`Brak oferty MM · najbliższe 14 dni · ${dashboardTransmission==='automatic'?'automaty':'wszystkie auta'}`}>{attentionCount.toLocaleString('pl-PL')}</span>}
              {id==="rules"&&changes.length>0&&<span className="nav-count">szkic</span>}
            </button>
          ))}
        </nav>
        {view!=='baseline' && workspaceData?.status?.report && <span className="nav-time">Odczyt {timestamp(workspaceData.status.report.sourceStartedAt)}</span>}
      </aside>
      <div className="workspace">
        <main id="main" ref={mainRef} tabIndex={-1}>
          <div className="page-heading">
            <div>
              <h1>{titles[view]}</h1>
            </div>
            <div className="heading-actions">
              {view !== 'review' && changes.length > 0 && <button className="button" onClick={() => go('review')}><FileCheck2 size={17}/>Zmiany do publikacji: {changes.length}</button>}
              {view === "rules" && <button className="button primary" disabled={blockedDraft || busy} onClick={() => setEditor({ isNew: true })}>
                <Plus size={17} />Dodaj regułę
              </button>}
              {view === "review" && <span className="disabled-wrapper" tabIndex={publicationBlocker ? 0 : undefined} title={publicationBlocker || "Publikacja konfiguracji do GitHub main, bez importu stawek."}>
                <button className="button primary" disabled={Boolean(publicationBlocker) || busy || blockedDraft || validation.errors.length > 0} onClick={()=>publishDraft()}>
                  <LockKeyhole size={16} />
                  {publishLabel(changes.length)}
                </button>
              </span>}
            </div>
          </div>
          {(ruleSections.some(([section]) => section === view) || view === 'review') && <div className="context-line">
            <span>{changes.length ? 'Edycja szkicu' : snapshot.capabilities?.mode === 'github' ? 'Opublikowane zasady' : 'Zasady źródłowe'} · {modeLabel(snapshot.capabilities?.mode)}</span>
            {changes.length > 0 && <span className="draft-status" title={saved ? `Zapisano: ${snapshotTime(saved)}` : undefined}>{countLabel(changes.length,'zmiana','zmiany','zmian')} · {remote ? "szkic współdzielony" : "szkic tylko w tej przeglądarce"} · nieopublikowane</span>}
          </div>}
          {(ruleSections.some(([section]) => section === view) || view === 'review') && <ViewTabs items={ruleSections} value={view} onChange={go} label="Sekcje zasad"/>}
          {actionError && <div className="alert error" role="alert"><TriangleAlert size={18} /><div><p>{actionError}</p>{pendingModelRef.current && !draftConflict && <button className="text-button" onClick={() => downloadJson({ sourceHash: snapshot.source.policyHash, model: pendingModelRef.current }, "discovercars-niezapisany-szkic.json")}>Pobierz niezapisane zmiany</button>}{loadError && <button className="text-button" disabled={busy} onClick={refreshWorkspace}>Ponów odczyt</button>}</div></div>}
          {notice && (
            <div className="notice" role="status">
              <CircleHelp size={17} />
              <span>{notice}</span>
              <button
                className="icon-button"
                onClick={() => setNotice("")}
                aria-label="Zamknij komunikat"
              >
                <X size={16} />
              </button>
            </div>
          )}
          {stale && (
            <div className="alert">
              <TriangleAlert size={20} />
              <div>
                <strong>Poprzedni szkic ma inną wersję źródła</strong>
                <div className="inline-actions">
                  <button
                    className="text-button"
                    onClick={() =>
                      downloadJson(stale, "discovercars-poprzedni-szkic.json")
                    }
                  >
                    Pobierz poprzedni szkic
                  </button>
                  <button className="text-button" onClick={reset}>
                    Rozpocznij aktualny szkic
                  </button>
                </div>
              </div>
            </div>
          )}
          {draftConflict && (
            <div className="alert" role="alert">
              <TriangleAlert size={20} />
              <div>
                <strong>{remote ? "Szkic współdzielony ma nowszą wersję" : "Szkic zmieniono w innej karcie"}</strong>
                <p>Ta karta nie nadpisze nowszych zmian.</p>
                <div className="inline-actions">
                  <button
                    className="text-button"
                    onClick={() =>
                      downloadJson(
                        {
                          schemaVersion: 1,
                          sourceHash: snapshot.source.policyHash,
                          model: pendingModelRef.current ?? model,
                          history,
                        },
                        "discovercars-szkic-tej-karty.json",
                      )
                    }
                  >
                    Pobierz szkic tej karty
                  </button>
                  <button
                    className="text-button"
                    onClick={() => {
                      if (
                        window.confirm(
                          "Wczytać nowszy zapis? Otwarty szkic tej karty zostanie zastąpiony.",
                        )
                      ) {
                        setEditor(null);
                        load();
                      }
                    }}
                  >
                    Wczytaj nowszy szkic
                  </button>
                </div>
              </div>
            </div>
          )}
          {validation.errors.length > 0 && (
            <div className="alert error" role="alert">
              <TriangleAlert size={20} />
              <div>
                {validation.errors.map((item) => (
                  <p key={item.path + item.message}>{item.message}</p>
                ))}
              </div>
            </div>
          )}

          {view === "rules" && (
            <>
              <div hidden={Boolean(ruleContext)} className="rules-view-switch" role="group" aria-label="Widok zasad"><button className="button" aria-pressed={ruleView==='list'} onClick={()=>setRuleView('list')}><ListFilter size={17}/>Lista</button><button className="button" aria-pressed={ruleView==='calendar'} onClick={()=>setRuleView('calendar')}><CalendarDays size={17}/>Kalendarz</button></div>
              {ruleContext&&<RuleContext query={ruleContext} model={model} draft={changes.length>0} blocked={blockedDraft||busy} onEdit={rule=>setEditor({rule,context:ruleContext})} onBack={()=>go('prices')} onClear={()=>setRuleContext(null)}/>}
              {!ruleContext&&(ruleView==='calendar'?<RuleCalendar model={model} rules={rules} calendar={calendarEvents} onEdit={rule=>setEditor({rule})} blocked={blockedDraft||busy} draft={changes.length>0}/>:<>
              <div className="section-toolbar">
                <div className="search-control">
                  <Search size={18} />
                  <input
                    aria-label="Szukaj zasad"
                    placeholder="Szukaj reguły, kodu lub klasy…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {search && (
                    <button
                      className="icon-button"
                      aria-label="Wyczyść wyszukiwanie"
                      onClick={() => setSearch("")}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
                <div className="filter-control">
                  <ListFilter size={17} />
                  <select
                    aria-label="Rodzaj reguły"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                  >
                    <option value="all">Wszystkie reguły</option>
                    {Object.entries(categories).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="filter-control"><CalendarDays size={17} /><select aria-label="Okres reguł" value={rulePeriod} onChange={event => setRulePeriod(event.target.value)}><option value="current">Bieżące i nadchodzące</option><option value="expired">Zakończone</option><option value="all">Wszystkie okresy</option></select></div>
              </div>
              <div className="table-caption">
                <span>Stawki brutto · PLN / dobę</span>
                {changes.length > 0 && <span>
                  <span className="legend-dot" />
                  Zmiana w szkicu
                </span>}
              </div>
              <div className="rules-register">
                {[["location", "Minima podstawowe"], ["mandatory", "Minima szczególne"], ["protected", "Chronione terminy"], ["priority", "Cel cenowy"]].map(([id, title]) => {
                  const items = filtered.filter(rule => rule.category === id);
                  return items.length > 0 && <section className="rule-section" aria-labelledby={`section-${id}`} key={id}>
                    <h2 id={`section-${id}`}>{title}</h2>
                    <RuleRows rules={items} model={model} changedIds={changedIds} blocked={blockedDraft || busy} expanded={Boolean(search) || category !== "all"} onEdit={rule => setEditor({ rule })} onDates={family=>setEditor({family})}/>
                  </section>;
                })}
                {filtered.some(rule => rule.category === "legacy") && <details className="supplementary-rules" key={`${search}:${category}:${rulePeriod}`} open={Boolean(search) || category === "legacy"}>
                  <summary>Reguły uzupełniające <span>{filtered.filter(rule => rule.category === "legacy").length}</span></summary>
                  <RuleRows rules={filtered.filter(rule => rule.category === "legacy")} model={model} changedIds={changedIds} blocked={true} expanded={true} onEdit={rule => setEditor({ rule })} />
                </details>}
                {!filtered.length && (
                  <Empty
                    icon={Search}
                    title="Brak pasujących reguł"
                    action={
                      <button
                        className="text-button"
                        onClick={() => {
                          setSearch("");
                          setCategory("all");
                          setRulePeriod("current");
                        }}
                      >
                        Wyczyść filtry
                      </button>
                    }
                  />
                )}
              </div>
              </>)}
            </>
          )}
          {pricesVisited && <div hidden={view !== 'prices'}><MarketWorkspace active={view==='prices'} rulesModel={model} onRules={openRulesContext} model={original} workspace={workspaceData} service={service} calendar={calendarEvents} market={market} request={marketRequest}/></div>}
          {view === "groups" && (
            <>
            <Groups
              model={model}
              stale={blockedDraft || busy}
              onToggle={async (group, enabled, changeReason) => {
                try {
                  await commit(
                    setGroupEnabled(model, group, enabled),
                    `${group}: ${enabled ? "dopuszczenie" : "wyłączenie"} rekomendacji`, changeReason,
                  );
                } catch (error) {
                  setNotice(error.message);
                  setActionError(error.message);
                  throw error;
                }
              }}
            />
            </>
          )}
          {view === "preview" && <Preview model={model} rules={rules} />}
          {view === "review" && (
            <>
            {!remote && <p className="empty-copy">Publikacja niepodłączona. Zmiany pozostają w szkicu tej przeglądarki.</p>}
            {remote && publicationBlocker && <p className="empty-copy">{publicationBlocker}</p>}
            <Review workspace={workspaceData} service={service} onRefresh={refreshWorkspace}
              {...{
                model,
                original,
                rules,
                originalRules,
                amountConfirmations,
                changes,
                validation,
                stale: blockedDraft,
                busy,
                exportProposal,
                reset,
                remote,
              }}
            />
            </>
          )}
          {view === "history" && (
            remote ? <SharedHistory workspace={workspaceData} busy={busy} blocked={blockedDraft} onRollback={rollback} /> :
            <section className="history-view">
              {!history.length ? (
                <Empty
                  icon={History}
                  title="Brak zapisanych zmian"
                  action={
                    <button className="text-button" onClick={() => go("rules")}>
                      Przejdź do zasad <ArrowRight size={15} />
                    </button>
                  }
                />
              ) : (
                <>
                  <div className="section-title">
                    <h2>Ostatnie zmiany</h2>
                    <span>Do 50 wpisów lokalnych</span>
                  </div>
                  <ol className="history-list">
                    {[...history].reverse().map((item) => (
                      <li key={item.id}>
                        <span className="history-icon">
                          <Pencil size={16} />
                        </span>
                        <div>
                          <strong>{item.label}</strong>
                          <span>
                            {new Date(item.at).toLocaleString("pl-PL")} ·{" "}
                            {countLabel(item.changes.length,'zmienione pole','zmienione pola','zmienionych pól')}
                          </span>
                        </div>
                        <span className="badge amber">Szkic</span>
                      </li>
                    ))}
                  </ol>
                </>
              )}
            </section>
          )}
          {view === 'results' && <><Dashboard transmission={dashboardTransmission} onTransmissionChange={setDashboardTransmission} workspace={workspaceData} market={market} changeCount={changes.length} largeCount={requiredConfirmations(model,original).length} onReview={()=>go('review')} onDiagnostics={()=>go('diagnostics')} onMarket={openMarket}/></>}
          {view === 'diagnostics' && <><button className="button" onClick={()=>go('results')}>Powrót do Pulpitu</button><ReportsView workspace={workspaceData ?? {status:{available:false},capabilities:{publish:false}}} service={service} onRefresh={refreshWorkspace} onPublished={async () => acceptWorkspace(await service.workspace())} /><details className="technical-details"><summary>Konfiguracja techniczna</summary><Sources snapshot={snapshot} model={model} remote={remote} capabilities={workspaceData?.capabilities} /></details></>}
          {view === 'baseline' && <BaselineView snapshot={snapshot} workspace={workspaceData} market={market} service={service} enabled={Boolean(remote && workspaceData?.capabilities.publish)} onPublished={async () => acceptWorkspace(await service.workspace())}/>}
        </main>
      </div>
      {publicationDialog&&<PublicationDialog model={model} original={original} confirmations={amountConfirmations} count={changes.length} busy={busy} error={actionError} onClose={()=>setPublicationDialog(null)} onConfirm={()=>publishDraft(true)}/>}
      {editor?.isNew && <BusinessEditor model={model} remote={remote} supported={typeof policy.addFloorMatrix === "function"} onClose={() => setEditor(null)} onSave={async (fields, changeReason) => {
        const next = fields.category === "protected" ? addRule(model, fields) : typeof policy.addFloorMatrix === "function" ? policy.addFloorMatrix(model, fields) : null;
        if (!next) throw new Error("Zapis zakresów oczekuje na integrację silnika reguł.");
        await commit(next, fields.category === "protected" ? "Dodano okres ochronny" : "Dodano minimum dla lokalizacji i klas", changeReason);
        setEditor(null);
      }} />}
      {editor?.family&&<FamilyDates family={editor.family} onClose={()=>setEditor(null)} onSave={async(dates,changeReason)=>{await commit(updateFamilyDates(model,editor.family.map(r=>r.id),dates),'Zmieniono daty całej reguły',changeReason);}}/>}
      {editor && !editor.isNew && !editor.family && (
        <RuleEditor
          key={editor.rule?.id ?? "new"}
          {...editor}
          model={model}
          original={original}
          amountConfirmations={amountConfirmations}
          remote={remote}
          onClose={() => setEditor(null)}
          onSave={async (patch, changeReason, confirmations) => {
            const next = editor.isNew
              ? addRule(model, patch)
              : updateRule(model, editor.rule.id, patch);
            await commit(
              next,
              editor.isNew
                ? "Dodano regułę"
                : `Zmieniono: ${editor.rule.title}`,
              changeReason,
              confirmations,
            );
            setEditor(null);
          }}
          onDelete={async (changeReason) => {
            if (
              window.confirm(
                "Usunąć tę regułę ze szkicu? Działające zasady pozostaną bez zmian.",
              )
            ) {
              await commit(
                removeRule(model, editor.rule.id),
                `Usunięto: ${editor.rule.title}`,
                changeReason,
              );
              setEditor(null);
            }
          }}
        />
      )}
    </div>
  );
}

function RuleRows({ rules, model, changedIds, blocked, expanded, onEdit, onDates }) {
  const families=groupRuleBands(rules);const titles=familyTitles(families);
  const titleByRule=new Map();
  families.forEach((family,i)=>{for(const r of family)titleByRule.set(r,titles[i]);});
  const titleFor=rule=>titleByRule.get(rule);
  const row = rule => <article className={`rule-row ${changedIds.has(rule.id) ? "changed" : ""}`} key={rule.id} data-rule-id={rule.id}>
    <RuleCells rule={rule} title={titleFor(rule)} model={model} changed={changedIds.has(rule.id)} />
    <div className="row-action">
      {rule.editable ? <button className="icon-button" disabled={blocked} aria-label={`Edytuj: ${rule.title}`} title="Edytuj regułę" onClick={() => onEdit(rule)}><Pencil size={17} /></button>
        : <span className="readonly-icon" title="Reguła tylko do odczytu" aria-label="Reguła tylko do odczytu"><LockKeyhole size={16} /></span>}
    </div>
  </article>;
  const matrix=rules.every(rule=>['location','mandatory'].includes(rule.category));
  return <div className={matrix?'rule-table floor-table':'rule-table'}>
    <div className="table-head"><span>Reguła i zakres</span><span>Minimum / dobę</span><span>Najem</span>{matrix&&<div className="floor-columns">{DURATION_BANDS.map(([lo,hi])=><span key={lo}>{lo===hi?lo:lo+'–'+hi} d</span>)}</div>}<span>Daty startu</span><span className="sr-only">Działania</span></div>
    {families.map(family => family.length === 1 ? row(family[0]) : <details className="rule-family" key={`${family[0].id}:${expanded}`} open={expanded || family.some(rule => changedIds.has(rule.id))}>
      <summary className={`rule-row ${family.some(rule => changedIds.has(rule.id)) ? "changed" : ""}`}>
        <RuleCells rule={family[0]} title={titleFor(family[0])} family={family} model={model} changed={family.some(rule => changedIds.has(rule.id))} />
        <ChevronRight className="family-chevron" size={18} />
      </summary>
      {onDates&&canEditFamilyDates(family)&&<button className="button" disabled={blocked} onClick={()=>onDates(family)}><CalendarDays size={17}/>Zmień daty wszystkich przedziałów</button>}
      {family.map(rule=><article className="rule-band-row" data-rule-id={rule.id} key={rule.id}><span>{days(rule)}</span><strong>{money(rule.amount)} PLN</strong><button className="icon-button" disabled={blocked||!rule.editable} aria-label={`Edytuj: ${rule.title}`} onClick={()=>onEdit(rule)}><Pencil size={17}/></button></article>)}
    </details>)}
  </div>;
}

function RuleCells({ rule, title, family, model, changed }) {
  const expired = rule.endDate && rule.endDate < today();
  const amounts = (family ?? [rule]).map(item => item.amount).filter(Number.isFinite);
  const minimum = Math.min(...amounts);
  const maximum = Math.max(...amounts);
  const amount = minimum === maximum ? money(minimum) : `${money(minimum)}–${money(maximum)}`;
  const locationFloor = model.pricing.pricing.locationTypeFloorsPlnDay;
  const airportFloor = locationFloor?.airportMinimumRate8To20PlnDay == null
    ? money(locationFloor?.minimumRatesByKind.airport)
    : `${money(locationFloor.minimumRatesByKind.airport)} (1–7 dni) / ${money(locationFloor.airportMinimumRate8To20PlnDay)} (8–20 dni)`;
  return <>
    <div className="rule-primary"><div>
      <div className="rule-title">{title ?? rule.title}{changed && <span className="draft-tag">Szkic</span>}</div>
      <div className="rule-scope">{rule.zones?.length > 3 && !rule.zones.includes("*") ? family ? <span>{rule.zones.length} lokalizacji</span> : <details className="scope-details"><summary>{rule.zones.length} lokalizacji</summary>{scopeText(rule, model)}</details> : scopeText(rule, model)}</div>
      <div className="rule-groups">{groupText(rule)}</div>
      {rule.overrideProtected && <span className="exception-label">Wyjątek od ochrony dat</span>}
    </div></div>
    <div className="rate-cell" data-label="Minimum / dobę">
      {amounts.length ? <><strong>{amount}</strong><span> PLN</span></> : <span className="muted">Bez zmiany cen</span>}
      {rule.category === "priority" && locationFloor && <small className="subordinate-floor">Nadrzędne: lotnisko {airportFloor} · miasto {money(locationFloor.minimumRatesByKind.city)} PLN</small>}
    </div>
    <div className="duration-cell" data-label="Najem">{family ? <span className="family-bands">{family.map(item=><span key={item.id}>{item.minDays===item.maxDays?`${item.minDays} d`:`${item.minDays}–${item.maxDays}`} <strong>{money(item.amount)}</strong></span>)}</span> : rule.minDays ? days(rule) : "Wszystkie długości"}</div>
    {['location','mandatory'].includes(rule.category)&&<div className="floor-columns">
      {DURATION_BANDS.map(([lo,hi])=>{
        const items=(family??[rule]).filter(item=>item.minDays<=hi&&item.maxDays>=lo);
        return <span key={lo}>{items.length?items.map(item=><span key={item.id}>
          {(item.minDays>lo||item.maxDays<hi)&&<small>{days(item)} </small>}
          {money(item.amount)}
        </span>):'—'}</span>;
      })}
    </div>}
    <div className="dates-cell" data-label="Daty startu">{period(rule)}
      {expired && <span className="status-label muted">Okres zakończony</span>}
      {!expired && rule.startDate > today() && <span className="status-label">Nadchodzący okres</span>}
    </div>
  </>;
}

function Empty({ icon: Icon, title, action }) {
  return (
    <div className="empty-state">
      <Icon size={30} />
      <h2>{title}</h2>
      {action}
    </div>
  );
}
function Groups({ model, onToggle, stale }) {
  const parity = model.excel.group_price_parity;
  const [pending,setPending]=useState(null);
  return (
    <section>
      <div className="info-line">
        <ShieldCheck size={18} />
        <span>
          Wyłączenie rekomendacji rynkowych nie wyłącza obowiązkowych minimów.
          FVMD nie występuje w SZLO.
        </span>
      </div>
      {pending&&<GroupConfirmation pending={pending} onClose={()=>setPending(null)} onSave={onToggle}/>}
      <p className="class-totals">{model.excel.apply_groups.length} z rekomendacją · {knownGroups(model).filter(group=>!model.excel.apply_groups.includes(group)).length} bez rekomendacji · {knownGroups(model).filter(group=>parity.premium_adjustments_pln_day?.[group]!=null).length} z dopłatą</p>
      <div className="group-table">
        <div className="group-head">
          <span>Klasa</span>
          <span>Powiązanie cenowe</span><span>Dopłata / dobę</span>
          <span>Rekomendacje rynkowe</span>
        </div>
        {knownGroups(model).map((group) => {
          const enabled = model.excel.apply_groups.includes(group);
          const premium = parity.premium_adjustments_pln_day?.[group];
          return (
            <div className="group-row" key={group}>
              <strong>{group}</strong>
              <span>
                {parity.base_groups.includes(group)
                  ? "Wspólna cena grupy bazowej"
                  : premium !== undefined
                    ? "Grupa bazowa"
                    : "Stawka z pliku bazowego"}
              </span>
              <span className="group-premium">{premium!=null?`${money(premium)} PLN`:"—"}</span>
              <label className="switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`Rekomendacje dla ${group}`}
                  checked={enabled}
                  disabled={Boolean(stale)}
                  onChange={(e) => setPending({group,enabled:e.target.checked})}
                />
                <span className="switch-track" />
                <span>{enabled ? "Włączone" : "Wyłączone"}</span>
              </label>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function GroupConfirmation({pending,onClose,onSave}) {
 const ref=useRef(null);const [reason,setReason]=useState('');const [saving,setSaving]=useState(false);const [error,setError]=useState('');
 useEffect(()=>{const previous=document.activeElement;const element=ref.current;element.showModal();return()=>{element.close();previous?.focus();};},[]);
 return <dialog ref={ref} className="editor-dialog" aria-labelledby="group-confirm-title" onCancel={e=>{e.preventDefault();if(!saving)onClose();}}><form onSubmit={async e=>{e.preventDefault();setSaving(true);try{await onSave(pending.group,pending.enabled,reason);onClose();}catch(e){setError(e.message);}finally{setSaving(false);}}}><div className="dialog-body"><h2 id="group-confirm-title">{pending.enabled?'Włączyć':'Wyłączyć'} rekomendacje dla {pending.group}?</h2><ReasonField value={reason} onChange={setReason}/>{error&&<p role="alert">{error}</p>}</div><footer className="dialog-footer"><button type="button" className="button" disabled={saving} onClick={onClose}>Anuluj</button><button className="button primary" disabled={saving||reason.trim().length<3}>Zapisz w szkicu</button></footer></form></dialog>;
}
function MinimumComparison({preview,query,onSelect}) {
  const {zone,group,pickupDate}=query;
  const rows = useMemo(()=>{
    const ranges=[];
    // The base rate changes the final correction, not the underlying minimum.
    // Check every duration because eligibility can end inside an Excel band.
    for (let duration=DURATION_BANDS[0][0];duration<=DURATION_BANDS.at(-1)[1];duration++) {
      const {floor,protected:protectedDate,marketAllowed,omitted}=preview({zone,group,pickupDate,duration});
      const previous=ranges.at(-1);
      if (previous && previous.floor===floor && previous.protectedDate===protectedDate &&
          previous.marketAllowed===marketAllowed && previous.omitted===omitted &&
          !DURATION_BANDS.some(([start])=>start===duration)) {
        previous.maxDays=duration;
      } else {
        ranges.push({minDays:duration,maxDays:duration,floor,protectedDate,marketAllowed,omitted});
      }
    }
    return ranges;
  },[preview,zone,group,pickupDate]);
  return <div className="comparison-scroll"><table className="comparison" aria-label="Porównanie minimów według długości najmu">
    <thead><tr><th>Najem</th><th>Minimum</th><th>Ochrona</th><th>Rekomendacje</th></tr></thead>
    <tbody>{rows.map(row=><tr key={row.minDays} className={query.duration>=row.minDays && query.duration<=row.maxDays?'chosen':''}>
      <th scope="row"><button className="text-button" onClick={()=>onSelect(row.minDays)}>{days(row)}</button></th>
      <td>{row.omitted?'Brak pozycji':Number.isFinite(row.floor)?money(row.floor)+' PLN':'Brak minimum'}</td>
      <td>{row.protectedDate?'Tak':'Nie'}</td><td>{row.marketAllowed?'Dozwolone':'Wyłączone'}</td>
    </tr>)}</tbody>
  </table></div>;
}

function Preview({ model, rules }) {
  const zones = locationOptions(model).map(item => ({ zone: item.value, label: item.label }));
  const [query, setQuery] = useState({
    zone: "WR1",
    group: "CDMV",
    pickupDate: today(),
    duration: 3,
    baselineRate: null,
  });
  const preview = useMemo(() => createPolicyPreviewer(model), [model]);
  const result = useMemo(() => preview(query), [preview, query]);
  const queryValid =
    Boolean(query.pickupDate) &&
    (query.baselineRate === null ||
      (Number.isFinite(query.baselineRate) && query.baselineRate >= 0));
  const set = (key, value) => setQuery({ ...query, [key]: value });
  return (
    <section className="preview-layout">
      <div className="query-form">
        <h2>Parametry najmu</h2>
        <label>
          Lokalizacja
          <select
            aria-label="Lokalizacja"
            value={query.zone}
            onChange={(e) => set("zone", e.target.value)}
          >
            <LocationSelectOptions values={zones.map(item=>({value:item.zone,label:item.label}))} locations={model.locations.locations??model.locations}/>
          </select>
        </label>
        <div className="form-grid">
          <label>
            Klasa
            <select
              aria-label="Klasa"
              value={query.group}
              onChange={(e) => set("group", e.target.value)}
            >
              {knownGroups(model).map((group) => (
                <option key={group}>{group}</option>
              ))}
            </select>
          </label>
          <label>
            Długość najmu
            <select
              aria-label="Długość najmu"
              value={query.duration}
              onChange={(e) => set("duration", Number(e.target.value))}
            >
              {Array.from({ length: 35 }, (_, index) => index + 1).map(
                (value) => (
                  <option key={value} value={value}>
                    {value} {value === 1 ? "dzień" : "dni"}
                  </option>
                ),
              )}
            </select>
          </label>
        </div>
        <label>
          Data startu
          <input
            required
            type="date"
            value={query.pickupDate}
            onChange={(e) => set("pickupDate", e.target.value)}
          />
        </label>
        <label>
          Stawka z bazy (PLN / dobę)
          <input
            min="0"
            max="100000"
            type="number"
            step="0.01"
            value={query.baselineRate ?? ""}
            placeholder="Nie podano"
            onChange={(e) =>
              set(
                "baselineRate",
                e.target.value === "" ? null : Number(e.target.value),
              )
            }
          />
        </label>
      </div>
      <div className="preview-result" aria-live="polite">
        <div className="section-title">
          <h2>Wynik sprawdzenia zasad</h2>
          <span className="badge">
            {query.zone} · {query.group}
          </span>
        </div>
        <div className="result-primary">
          <div>
            <span>Obowiązujące minimum</span>
            <strong>
              {!queryValid
                ? "Nieprawidłowe parametry"
                : result.omitted
                  ? "Brak pozycji"
                  : result.floor === null || result.floor === undefined
                    ? "Brak minimum"
                    : `${money(result.floor)} PLN`}
              <small>
                {queryValid && !result.omitted && result.floor !== null
                  ? " / dobę"
                  : ""}
              </small>
            </strong>
          </div>
          <ShieldCheck size={32} />
        </div>
        {queryValid && <MinimumComparison preview={preview} query={query} onSelect={duration=>set("duration",duration)}/>}
        <dl className="result-facts">
          <div>
            <dt>Rekomendacje rynkowe</dt>
            <dd>
              {result.marketAllowed ? (
                <span className="positive">Dozwolone</span>
              ) : (
                <span>Wyłączone</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Chroniona data</dt>
            <dd>{result.protected ? "Tak" : "Nie"}</dd>
          </div>
          <div>
            <dt>Stawka po samych obowiązkowych minimach</dt>
            <dd>
              {result.minimumAfterBaseline === null ||
              result.minimumAfterBaseline === undefined
                ? query.baselineRate === null
                  ? "Brak stawki bazowej"
                  : "Nie dotyczy"
                : `${money(result.minimumAfterBaseline)} PLN / dobę`}
            </dd>
          </div>
        </dl>
        <h3>Rozstrzygnięcie</h3>
        <ul className="reason-list">
          {result.reasons.map((reason, index) => (
            <li key={index}>
              <Check size={16} />
              <span>{reason}</span>
            </li>
          ))}
        </ul>
        <div className="preview-disclaimer">
          <CircleHelp size={17} />
          <span>
            To sprawdzenie reguł, nie rekomendacja rynkowa. Ostateczna cena
            wymaga danych konkurencji, zatwierdzonego narzutu i kontroli jakości
            w scraperze.
          </span>
        </div>
        {result.limitations
          ?.filter((text) => /rozbieżność|discrepancy/i.test(text))
          .map((text, index) => (
            <div key={index} className="alert preview-warning">
              <TriangleAlert size={18} />
              <span>{text}</span>
            </div>
          ))}
        {result.matchedRuleIds?.length > 0 && (
          <div className="matched-rules">
            <h3>Dopasowane reguły</h3>
            {result.matchedRuleIds.map((id) => (
              <span className="badge" key={id}>
                {rules.find((rule) => rule.id === id)?.title ?? id}
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Review({
  workspace, service, onRefresh,
  model,
  original,
  rules,
  originalRules,
  amountConfirmations = [],
  changes,
  validation,
  stale,
  busy,
  exportProposal,
  reset,
  remote,
}) {
  const differences=ruleDifferences(model,original);
  const warnings=warningChanges(model,original);
  const groupDiff = knownGroups(original).filter(
    (group) =>
      original.excel.apply_groups.includes(group) !==
      model.excel.apply_groups.includes(group),
  );
  return (
    <section>
      <ImpactReview workspace={workspace} service={service} onRefresh={onRefresh}/>
      {changes.length === 0 ? (
        <Empty icon={CheckCheck} title="Nie ma jeszcze zmian do sprawdzenia" />
      ) : (
        <>
          <div className="review-banner">
            <CheckCheck size={22} />
            <div>
              <strong>
                {validation.errors.length
                  ? "Szkic wymaga poprawek"
                  : "Szkic przeszedł walidację pól"}
              </strong>
              <span>
                {countLabel(changes.length,'zmienione pole','zmienione pola','zmienionych pól')} · {countLabel(differences.length,'reguła','reguły','reguł')} ·{" "}
                {groupDiff.length} klas
              </span>
            </div>
            <span className="badge amber">Nieopublikowany</span>
          </div>
          <ChangeTable model={model} original={original} confirmations={amountConfirmations}/>
          <section className="warning-list" aria-label="Uwagi do szkicu"><h3>Uwagi do szkicu</h3>
            {warnings.added.length?warnings.added.map(item=><p className="new-warning" key={item.key}><TriangleAlert size={16}/>{item.message}</p>):<p className="positive">Ten szkic nie wprowadza nowych ostrzeżeń.</p>}
            <details><summary>Znane nakładania w obecnych zasadach ({warnings.known.length})</summary>{warnings.known.map(item=><p key={item.key}>{item.message}</p>)}</details>
            <DurationWarnings model={model} original={original}/>
          </section>
          <details className="technical-details">
          <summary>Eksport i przywracanie szkicu</summary>
          <div className="review-actions">
            <button
              className="button primary"
              disabled={busy || Boolean(stale) || validation.errors.length > 0}
              onClick={exportProposal}
            >
              <Download size={17} />
              {busy ? "Sprawdzanie źródła…" : "Pobierz propozycję JSON"}
            </button>
            {!remote && <button className="button" onClick={reset}>
              <RotateCcw size={16} />
              Przywróć zasady źródłowe
            </button>}
          </div>
          <div className="info-line">
            <LockKeyhole size={18} />
            <span>Propozycja JSON nie jest plikiem importowym DiscoverCars.</span>
          </div>
          </details>
        </>
      )}
    </section>
  );
}
function Sources({ snapshot, model, remote, capabilities }) {
  const hostedPreview = snapshot.capabilities?.mode === "hosted-preview";
  return (
    <section>
      <div className="section-title">
        <h2>Połączenia</h2>
        <span className="badge amber">
          {remote ? "Szkic współdzielony" : hostedPreview ? "Podgląd online" : "Tryb lokalny"}
        </span>
      </div>
      <div className="connection-row">
        <GitBranch size={22} />
        <div>
          <strong>prejsik/discovercars-tool</strong>
          <span>
            {snapshot.capabilities?.mode === "github" ? "Źródło GitHub" : hostedPreview ? "Migawka konfiguracji" : "Lokalny odczyt konfiguracji"}
            {" · wersja "}
            {snapshot.source.revision.slice(0, 7)}
          </span>
        </div>
        <span className="badge positive">Odczyt dostępny</span>
      </div>
      <div className="connection-row">
        <LockKeyhole size={22} />
        <div>
          <strong>Publikacja do GitHub</strong>
          <span>{capabilities?.reason || "Wymaga autoryzowanej integracji GitHub App."}</span>
        </div>
        <span className="badge">{capabilities?.publish ? "Dostępna" : remote ? "Nieaktywna" : "Niepodłączona"}</span>
      </div>
      <div className="connection-row">
        <ShieldCheck size={22} />
        <div>
          <strong>Dostęp do podglądu</strong>
          <span>
            {snapshot.capabilities?.authentication === "cloudflare-access"
              ? "Logowanie Cloudflare Access."
              : "Logowanie Cloudflare Access nie jest podłączone lokalnie."}
          </span>
        </div>
        <span className="badge">
          {snapshot.capabilities?.authentication === "cloudflare-access"
            ? "Cloudflare Access"
            : "Niepodłączone"}
        </span>
      </div>
      <div className="section-title spaced">
        <h2>Źródła zasad</h2>
      </div>
      <dl className="source-list">
        <div>
          <dt>{hostedPreview ? "Stan zasad na" : "Odczyt konfiguracji"}</dt>
          <dd>
            <time dateTime={snapshot.source.loadedAt}>
              {snapshotTime(snapshot.source.loadedAt)}
            </time>
          </dd>
        </div>
        <div>
          <dt>Plik bazowy</dt>
          <dd>
            {snapshot.baseline.filename}
            <small>Zatwierdzony {timestamp(snapshot.baseline.approvedAt)}</small>
          </dd>
        </div>
        <div>
          <dt>Reguły cenowe</dt>
          <dd>pricing-rules.config.example.json</dd>
        </div>
        <div>
          <dt>Reguły Excela</dt>
          <dd>excel-rate-update.config.example.json</dd>
        </div>
        <div>
          <dt>Mapowanie lokalizacji</dt>
          <dd>locations.config.json</dd>
        </div>
        <div>
          <dt>Zakres pliku importowego</dt>
          <dd>
            {model.excel.pickup_date_expansion.mode === "source_ranges"
              ? "Wszystkie okresy z pliku bazowego"
              : `${model.excel.pickup_date_expansion.rolling_days} dni`}
          </dd>
        </div>
        <div>
          <dt>Narzut brokera</dt>
          <dd>Stały, zatwierdzony ręcznie. Bez automatycznej kalibracji.</dd>
        </div>
        <div>
          <dt>Wersja zasad</dt>
          <dd className="hash">{snapshot.source.policyHash}</dd>
        </div>
      </dl>
    </section>
  );
}

function RuleEditor({ rule, context, isNew, model, original, amountConfirmations = [], remote, onClose, onSave, onDelete }) {
  const dialog = useRef(null);
  const [form, setForm] = useState(
    rule
      ? { ...rule }
      : {
          category: "mandatory",
          groups: ["*"],
          zones: ["*"],
          kind: "all",
          minDays: 2,
          maxDays: 2,
          amount: 60,
          startDate: "",
          endDate: "",
          overrideProtected: false,
        },
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmations,setConfirmations]=useState(amountConfirmations);
  const before=originalRuleFor(rule,model,original??model)?.amount;
  const amountDelta=amountChange(before,form.amount);
  const currentConfirmation=amountDelta?{ruleId:rule?.id,before:amountDelta.before,after:amountDelta.after}:null;
  const amountBlocked=form.category!=="protected"&&(!amountValid(form.amount)||(amountDelta?.large&&!confirmations.some(item=>sameConfirmation(item,currentConfirmation))));
  const [confirmOverride, setConfirmOverride] = useState(
    Boolean(rule?.overrideProtected),
  );
  const set = (key, value) => setForm({ ...form, [key]: value });
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      previous?.focus();
    };
  }, []);
  async function submit(event) {
    event.preventDefault();
    setError("");
    setSaving(true);
    try {
      if (form.overrideProtected && !confirmOverride)
        throw new Error(
          "Potwierdź świadome zastosowanie minimum w chronionych terminach.",
        );
      if(amountBlocked)throw new Error("Sprawdź i potwierdź kwotę przed zapisem.");
      await onSave(form, reason, confirmations);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }
  const dateEditable =
    form.category === "protected" ||
    rule?.id.startsWith("scoped:") ||
    (!(
      form.zones?.[0] &&
      form.zones[0] !== "*" &&
      form.category === "mandatory"
    ) &&
      form.category !== "location");
  return (
    <dialog
      ref={dialog}
      className="editor-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
      aria-labelledby="editor-title"
    >
      <form onSubmit={submit} noValidate>
        <header className="dialog-header">
          <div>
            <h2 id="editor-title">{isNew ? "Nowa reguła" : rule.title}</h2>
            <p>
              {remote ? "Edycja szkicu współdzielonego" : "Edycja szkicu lokalnego"} · PLN brutto / dobę
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            disabled={saving}
            aria-label="Zamknij edycję"
          >
            <X size={20} />
          </button>
        </header>
        <div className="dialog-body">
          {context&&<div className="alert">Zmiana obejmie pełny zakres reguły, nie tylko wybraną pozycję. {ruleScope(model,form)}</div>}
          {error && (
            <div className="alert error" role="alert">
              <TriangleAlert size={18} />
              {error}
            </div>
          )}
          {isNew && (
            <label>
              Rodzaj reguły
              <select
                aria-label="Rodzaj nowej reguły"
                value={form.category}
                onChange={(e) =>
                  setForm({
                    ...form,
                    category: e.target.value,
                    amount: e.target.value === "protected" ? null : 60,
                    zones: ["*"],
                    groups: ["*"],
                    overrideProtected: false,
                  })
                }
              >
                <option value="mandatory">
                  Minimum klasy we wszystkich lokalizacjach
                </option>
                <option value="protected">Chroniony okres</option>
              </select>
            </label>
          )}
          {isNew && form.category !== "protected" && (
            <div className="form-grid">
              <label>
                Klasa
                <select
                  aria-label="Klasa nowej reguły"
                  value={form.groups[0]}
                  onChange={(e) => set("groups", [e.target.value])}
                >
                  <option value="*">Wszystkie klasy</option>
                  {knownGroups(model).map((group) => (
                    <option key={group}>{group}</option>
                  ))}
                </select>
              </label>
              <div className="readonly-field">
                <span>Lokalizacje</span>
                <strong>Wszystkie</strong>
              </div>
            </div>
          )}
          {!isNew && (
            <div className="editor-scope">
              <MapPin size={17} />
              <div>
                <strong>{scopeText(form, model)}</strong>
                <span>{groupText(form)}</span>
              </div>
            </div>
          )}
          {form.category !== "protected" && (
            <>
              <AmountField label="Stawka minimalna (PLN / dobę)" before={before} value={form.amount} onChange={value=>{set("amount",value);setConfirmations(old=>old.filter(item=>item.ruleId!==rule?.id));}} ruleId={rule?.id} scope={ruleScope(model,form)} confirmations={confirmations} onConfirm={(item,checked)=>setConfirmations(old=>[...old.filter(record=>record.ruleId!==item.ruleId),...(checked?[item]:[])])} autoFocus/>
              {isNew ? (
                <label>
                  Przedział najmu
                  <select
                    aria-label="Przedział najmu nowej reguły"
                    value={`${form.minDays}-${form.maxDays}`}
                    onChange={(e) => {
                      const [min, max] = e.target.value.split("-").map(Number);
                      setForm({ ...form, minDays: min, maxDays: max });
                    }}
                  >
                    {[
                      [1, 1],
                      [2, 2],
                      [3, 4],
                      [5, 7],
                      [8, 20],
                      [21, 35],
                    ].map(([min, max]) => (
                      <option key={min} value={`${min}-${max}`}>
                        {min}–{max} dni
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="readonly-field">
                  <span>Przedział najmu</span>
                  <strong>{days(form)}</strong>
                </div>
              )}
            </>
          )}
          {dateEditable && (
            <div className="form-grid">
              <label>
                Data startu od
                <input
                  required={form.category === "protected"}
                  type="date"
                  value={form.startDate ?? ""}
                  onChange={(e) => set("startDate", e.target.value)}
                />
              </label>
              <label>
                Data startu do
                <input
                  required={form.category === "protected"}
                  type="date"
                  value={form.endDate ?? ""}
                  min={form.startDate || undefined}
                  onChange={(e) => set("endDate", e.target.value)}
                />
              </label>
            </div>
          )}
          {form.category === "mandatory" &&
            (form.zones?.[0] === "*" || !form.zones?.length) && (
              <>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={form.overrideProtected}
                    onChange={(e) => {
                      set("overrideProtected", e.target.checked);
                      setConfirmOverride(false);
                    }}
                  />
                  <span>Minimum obowiązuje także w chronionych terminach</span>
                </label>
                {form.overrideProtected && (
                  <label className="checkbox-label warning-checkbox">
                    <input
                      type="checkbox"
                      checked={confirmOverride}
                      onChange={(e) => setConfirmOverride(e.target.checked)}
                    />
                    <span>
                      Potwierdzam wyjątek od ochrony cen świątecznych.
                    </span>
                  </label>
                )}
              </>
            )}
          {form.category === "mandatory" && form.zones?.[0] !== "*" && !rule?.id.startsWith("scoped:") && (
            <div className="info-line">
              <ShieldCheck size={18} />
              <span>
                Minimum lokalizacji obejmuje wszystkie klasy bezterminowo.
                Ochrona dat może zablokować korektę w eksporcie Excela.
              </span>
            </div>
          )}
          {remote && <ReasonField value={reason} onChange={setReason} />}
        </div>
        <footer className="dialog-footer">
          {!isNew && ["mandatory", "protected"].includes(form.category) && (
            <button
              type="button"
              className="icon-button danger"
              title="Usuń regułę ze szkicu"
              aria-label="Usuń regułę ze szkicu"
              onClick={async () => {
                setSaving(true);
                try {
                  await onDelete(reason);
                } catch (err) {
                  setError(err.message);
                } finally {
                  setSaving(false);
                }
              }}
              disabled={saving}
            >
              <Trash2 size={18} />
            </button>
          )}
          <button type="button" className="button" disabled={saving} onClick={onClose}>
            Anuluj
          </button>
          <button type="submit" className="button primary" disabled={saving||amountBlocked}>
            <Check size={17} />
            Zapisz w szkicu
          </button>
        </footer>
      </form>
    </dialog>
  );
}

createRoot(document.getElementById("root")).render(<App />);
