// Build a portable, read-only edition. Only editorial content is accepted here.
import { createRequire } from 'node:module';
import path from 'node:path';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'vite';
import { createSearchAPI } from 'fumadocs-core/search/server';

const esc = value => String(value).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// A standalone guide can be hosted under any path, including a different origin.
const brandIcon = await readFile(new URL("../src/dozo.svg", import.meta.url));
const iconLink = '<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,' + brandIcon.toString("base64") + '">';

export function publicMarkdown(source, structured, tree, allowed) {
  if (allowed === 'all') return source;
  if (!Array.isArray(allowed) || !allowed.length) throw new Error('Missing public sections');
  const parts = [];
  let current;
  let index = 0;
  const seen = new Set();
  for (const node of tree.children) {
    if (node.type === 'heading') {
      current = structured.headings[index++].id;
      seen.add(current);
    }
    if (allowed.includes(current)) parts.push(source.slice(node.position.start.offset, node.position.end.offset));
  }
  if (allowed.some(id=>!seen.has(id))) throw new Error('A public section was renamed: ' + allowed.filter(id=>!seen.has(id)));
  return parts.join('\n\n');
}

export function publicLink(raw, appBase) {
  if (raw === '/docs/en/ra-mark.html') return '../en/ra-mark.html';
  if (raw.startsWith('/docs/examples/world-transfer/')) return '../' + raw.slice('/docs/'.length);
  if (!raw.startsWith('/workbench/')) return raw;
  const url = new URL(raw, 'https://example.invalid');
  if (url.hash !== '#handbook') return appBase + url.search + url.hash;
  const lang = url.searchParams.get('lang') === 'zh-CN' ? 'zh-CN' : 'en';
  const topic = url.searchParams.get('topic') || 'start';
  const section = url.searchParams.get('section');
  return '../' + lang + '/' + encodeURIComponent(topic) + '.html' + (section ? '#' + encodeURIComponent(section) : '');
}
export async function publish({outDir, groups, pages, lang, labels}) {
  const dir = path.join(outDir, lang);
  await mkdir(dir, {recursive:true});
  if (lang === 'en') {
    // The curated mark artboard consists entirely of HTML and inline SVG inside the design editor wrapper.
    const source = await readFile(new URL('../../design/prototype/RAIcon.dc.html', import.meta.url), 'utf8');
    const artboard = source.match(/<x-dc>\s*<helmet>[\s\S]*?<\/helmet>([\s\S]*?)<\/x-dc>/);
    if (!artboard || /<script\b/i.test(artboard[1])) throw new Error('Expected a static Research Assistant mark artboard.');
    const head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Research Assistant mark · DOZO</title>';
    await writeFile(path.join(dir, 'ra-mark.html'), '<!doctype html><html lang="en"><head>' + head + iconLink +
      '<style>body{margin:0;background:#100f0e}</style></head><body>' + artboard[1] + '</body></html>');
  }
  const sorted = new Map(pages.map(page=>[page.slug,page]));
  const nav = groups.map(group=>'<h2>'+esc(group.title)+'</h2>'+group.children.map(child=>
    '<a href="'+esc(child.slug)+'.html">'+esc(child.title)+'</a>').join('')).join('');
  for (const {slug,title,html,toc} of sorted.values()) {
    const currentNav=nav.replace('href="'+slug+'.html"', 'aria-current="page" href="'+slug+'.html"');
    const article=html;
    const anchor = h=>'<a data-translation="'+esc(h.translation)+'" href="#'+esc(encodeURIComponent(h.id))+'">'+esc(h.content)+'</a>';
    const page='<!doctype html><html lang="'+lang+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+iconLink+'<title>'+esc(title)+' · DOZO</title><link rel="stylesheet" href="../assets/reader.css"><script type="module" src="../assets/search.js"></script></head><body><header><a class="brand" href="start.html">DOZO <span>'+esc(labels.guide)+'</span></a><nav aria-label="Language"><a href="../en/'+slug+'.html" lang="en">English</a><a href="../zh-CN/'+slug+'.html" lang="zh-CN">'+esc(labels.language)+'</a></nav></header><main><aside class="topics"><label for="search">'+esc(labels.search)+'</label><input type="search" id="search" autocomplete="off"><div id="results" aria-live="polite" data-empty="'+esc(labels.none)+'" data-error="'+esc(labels.error)+'" data-pending="'+esc(labels.loading)+'"></div><nav id="topics" aria-label="'+esc(labels.topics)+'">'+currentNav+'</nav></aside><article><h1>'+esc(title)+'</h1>'+article+'</article><aside class="outline"><nav aria-label="'+esc(labels.onPage)+'"><h2>'+esc(labels.onPage)+'</h2>'+toc.map(anchor).join('')+'</nav></aside></main></body></html>';
    await writeFile(path.join(dir, slug + '.html'),page);
  }
  const search = createSearchAPI('advanced',{indexes:pages.map(p=>({id:p.slug,title:p.title,url:p.slug+'.html',structuredData:p.structuredData}))});
  await writeFile(path.join(dir,'search.json'),JSON.stringify(await (await search.staticGET()).json()));
}
export async function finishPublicSite(outDir, here) {
  // Publish only the curated synthetic capture and licensed reference examples.
  const source = path.join(here, 'examples/world-transfer');
  const examples = path.join(outDir, 'examples/world-transfer');
  await mkdir(examples, {recursive: true});
  for (const file of ['scene.json', 'metadata.json', 'rgb.png', 'depth.png', 'provenance.txt', 'sliding-tracks.json', 'contact-tracks.json', 'pendulum-tracks.json', 'pendulum-license.txt', 'charuco-settings.json', 'charuco-board.png', 'charuco-demo.avi', 'charuco-demo-settings.json']) {
    await copyFile(path.join(source, file), path.join(examples, file));
  }
  const capture = JSON.parse(await readFile(path.join(examples, 'metadata.json'), 'utf8'));
  if (capture.origin !== 'simulated') throw new Error('The public example must use a simulated capture.');
  for (const channel of ['rgb', 'depth']) {
    capture[channel + '_png'] = (await readFile(path.join(examples, channel + '.png'))).toString('base64');
  }
  await writeFile(path.join(examples, 'capture.json'), JSON.stringify(capture));
  const assets=path.join(outDir,'assets');
  await build({configFile:false,publicDir:false,logLevel:'error',base:'./',define:{'process.env.NODE_ENV':'"production"'},build:{outDir:assets,emptyOutDir:true,
    lib:{entry:path.join(here,'search.mjs'),formats:['es'],fileName:()=> 'search.js'}}});
  await writeFile(path.join(assets,'reader.css'),await readFile(path.join(here,'reader.css')));
  // The reader uses the workbench's own typefaces, shipped beside its stylesheet.
  await mkdir(path.join(assets,'fonts'),{recursive:true});
  for (const [name,file] of [['figtree.woff2','@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2'],['jetbrains-mono.woff2','@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2']]) {
    await copyFile(createRequire(import.meta.url).resolve(file),path.join(assets,'fonts',name));
  }
  await writeFile(path.join(outDir,'index.html'),'<!doctype html><html lang="en"><head><meta charset="utf-8">'+iconLink+'<title>DOZO user guide</title><meta http-equiv="refresh" content="0;url=en/start.html"></head><body><a href="en/start.html">English</a> · <a href="zh-CN/start.html" lang="zh-CN">Simplified Chinese</a></body></html>');
}
