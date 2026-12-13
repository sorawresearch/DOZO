import { LoadingState } from "./ui/LoadingState";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { readJson, unavailableRead } from "./access/api";
import { refreshAuth } from "./auth";
import { handbookExcerpt } from "./handbookExcerpt";
import { handbookHref, type GuideLanguage } from "./handbookLinks";
import { routeAvailable, routeById, routeHref, type RouteId } from "./routes";
import { site, workcellConfigured } from "./site";
import translation from "../../docs/handbook/labels.zh-CN.json";
import "./handbook.css";

type Topic = {title:string; slug:string};
type Index = {groups:{title:string; children:Topic[]}[]};
type Guide = Topic & {html:string; routes:RouteId[]; toc:{id:string;content:string;translation:string}[]};
const installed = (id: RouteId) => routeAvailable(id, site.research_components, workcellConfigured);
type Hit = {id:string;url:string;content:string};
const texts = {
  en: {guide:"User guide", topics:"Topics", onPage:"On this page", search:"Search the guide", open:"Open in DOZO", none:"No results", loading:"Loading guide…", error:"Could not load the guide", retry:"Retry", stale:"Update delayed · showing the last verified guide.", home:"Start here"},
  "zh-CN": translation.reader,
};
const subscribe = (fn:()=>void) => { window.addEventListener("popstate",fn); return ()=>window.removeEventListener("popstate",fn); };
function resultLink(url:string, lang:GuideLanguage) {
  const [pathname,fragment] = url.split("#");
  return handbookHref(pathname.split("/").pop(), lang, fragment && decodeURIComponent(fragment));
}
function useResource<T>(url:string, retry:number) {
  const [result,set] = useState<{url:string; data?:T; error?:boolean; denied?:boolean}>();
  useEffect(()=>{
    const abort = new AbortController();
    readJson<T>(url, {signal:abort.signal}).then(data => {
      if (!abort.signal.aborted) set({url,data});
    }).catch(error => {
      if (abort.signal.aborted) return;
      if (error?.httpStatus === 401) void refreshAuth();
      const denied = error?.httpStatus === 401 || error?.httpStatus === 403;
      set(old => ({url,error:true,denied,data:!unavailableRead(error) && old?.url === url ? old.data : undefined}));
    });
    return ()=>abort.abort();
  },[url,retry]);
  return result?.url === url ? result : undefined;
}
export default function HandbookPage() {
  const params = new URLSearchParams(useSyncExternalStore(subscribe, ()=>location.search));
  const lang:GuideLanguage = params.get("lang") === "zh-CN" ? "zh-CN" : "en";
  const t = texts[lang];
  const topic = params.get("topic") || "start";
  const section = params.get("section");
  const base = "/workbench/handbook/" + lang + "/";
  const [retry,setRetry] = useState(0);
  const index = useResource<Index>(base+"index.json",retry);
  const valid = /^[a-z][a-z0-9-]*$/.test(topic) && !["search","index"].includes(topic);
  const doc = useResource<Guide>(base+(valid ? topic : "unknown-topic")+".json",retry);
  const translatedSection = doc?.data?.toc.find(h=>h.id===section)?.translation;
  const [query,setQuery] = useState("");
  const [searchAttempt, retrySearch] = useState(0);
  const [results,setResults] = useState<{key:string; hits?:Hit[]; error?:boolean}>();
  const term = query.trim();
  const searchKey = lang + ":" + term;
  const article = useRef<HTMLElement>(null);
  useEffect(()=>{
    if (!term || index?.denied) { setResults(undefined); return; }
    let active = true;
    const timer = setTimeout(()=>{
      import("fumadocs-core/search/client/orama-static").then(({staticClient}) => {
        if (!active) return [];
        return staticClient({from:base+"search.json"+(searchAttempt ? "?retry="+searchAttempt : "")}).search(term);
      }).then(hits=>{
        if (active) setResults({key:searchKey,hits:hits.slice(0,16)});
      }).catch(()=>{if (active) setResults({key:searchKey,error:true});});
    },160);
    return ()=>{active=false;clearTimeout(timer);};
  },[base,searchKey,term,searchAttempt,index?.denied]);
  useEffect(()=>{
    if (!doc?.data) return;
    if (section) article.current?.querySelector("#"+CSS.escape(section))?.scrollIntoView({block:"start"});
    else article.current?.closest(".guide-content")?.scrollTo(0,0);
  },[doc?.url, !!doc?.data, section]);
  const failureMessage = (retryRead: () => void) => <p role="alert">{t.error}. <button className="btn" onClick={retryRead}>{t.retry}</button> <a href={handbookHref("start",lang)}>{t.home}</a></p>;
  const failure = failureMessage(() => setRetry(n=>n+1));
  const stale = <p className="label" role="status">{t.stale} <button className="btn sm" onClick={()=>setRetry(n=>n+1)}>{t.retry}</button></p>;
  return <section className="operator-guide" aria-label={t.guide} lang={lang}>
    <header className="guide-bar"><h1>{t.guide}</h1><nav aria-label="Language">{(["en","zh-CN"] as const).map(l=><a key={l} lang={l} aria-current={l===lang?"true":undefined} href={handbookHref(topic,l,l===lang ? section ?? "" : translatedSection)}>{l==="en"?"English":translation.language}</a>)}</nav></header>
    <aside className="guide-index"><input type="search" className="input" value={query} placeholder={t.search} aria-label={t.search} onChange={e=>setQuery(e.target.value)}/>
      {query.trim() ? <div aria-live="polite">{index?.denied ? failure : results?.key!==searchKey ? t.loading : results.error ? failureMessage(() => retrySearch(n=>n+1)) : !results.hits?.length ? t.none : results.hits.map(hit=><a key={hit.id} href={resultLink(hit.url,lang)} onClick={()=>setQuery("")}>{handbookExcerpt(hit.content,term)}</a>)}</div> :
        <nav aria-label={t.topics}>{index?.error && (index.data ? stale : failure)}{!index?.data && !index?.error && <LoadingState label={t.loading} />}{index?.data?.groups.map(group=><section key={group.title}><h2>{group.title}</h2>{group.children.map(item=><a key={item.slug} aria-current={item.slug===topic?"page":undefined} href={handbookHref(item.slug,lang)}>{item.title}</a>)}</section>)}</nav>}</aside>
    <div className="guide-content">{doc?.error && (doc.data ? stale : failure)}{!doc?.data ? doc?.error ? null : <p role="status">{t.loading}</p> : <>
      <h2>{doc.data.title}</h2>
      {/* A guide may document an optional page; link only the pages this installation has. */}
      {doc.data.routes.some(installed) && <nav aria-label={t.open} className="guide-deep-links"><span>{t.open}</span>{doc.data.routes.filter(installed).map(id=><a key={id} href={routeHref(id)}>{routeById[id].label}</a>)}</nav>}
      <article ref={article} dangerouslySetInnerHTML={{__html:doc.data.html}}/></>}</div>
    <aside className="guide-outline"><nav aria-label={t.onPage}><h2>{t.onPage}</h2>{doc?.data?.toc.map(h=><a key={h.id} href={handbookHref(topic,lang,h.id)}>{h.content}</a>)}</nav></aside>
  </section>;
}
