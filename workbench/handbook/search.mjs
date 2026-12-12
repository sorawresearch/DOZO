// Article, sidebar and heading links work without JavaScript. Download the index on the first search.
import { handbookExcerpt } from '../src/handbookExcerpt.ts';

const languageLinks = document.querySelectorAll('header nav a[lang]');
function syncLanguageLinks() {
  const section = Array.from(document.querySelectorAll('.outline a')).find(a => a.hash === location.hash);
  for (const link of languageLinks) {
    link.hash = link.lang === document.documentElement.lang ? location.hash : section?.dataset.translation || '';
  }
}
syncLanguageLinks();
window.addEventListener('hashchange', syncLanguageLinks);

const input=document.getElementById('search');
const output=document.getElementById('results');
const topics=document.getElementById('topics');
let timer, revision=0, retries=0;
input.addEventListener('input',()=>{
  const text=input.value.trim();
  const version=++revision;
  clearTimeout(timer);
  output.replaceChildren();
  topics.hidden=Boolean(text);
  if (!text) return;
  output.textContent=output.dataset.pending;
  timer=setTimeout(async()=>{
    try {
      const {staticClient}=await import('fumadocs-core/search/client/orama-static');
      const source=new URL('search.json',location.href);
      if (retries) source.searchParams.set('retry',String(retries));
      const hits=await staticClient({from:source.href}).search(text);
      if (revision!==version) return;
      output.replaceChildren();
      for (const hit of hits.slice(0,16)) {
        const link=document.createElement('a');
        link.href=hit.url; link.textContent=handbookExcerpt(hit.content,text); output.appendChild(link);
      }
      if (!hits.length) output.textContent=output.dataset.empty;
    } catch { if (revision===version) { retries++; output.textContent=output.dataset.error; } }
  },120);
});
