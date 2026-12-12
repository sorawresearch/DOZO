// Compile repository-owned operator guides alongside the authenticated workbench release.
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { publicMarkdown, publish, finishPublicSite, publicLink } from './publish.mjs';
import { fileURLToPath } from 'node:url';
import { loader } from 'fumadocs-core/source';
import { createSearchAPI } from 'fumadocs-core/search/server';
import { structure } from 'fumadocs-core/mdx-plugins/remark-structure';
import { renderMermaidSVG } from 'beautiful-mermaid';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeStringify from 'rehype-stringify';
import { visit } from 'unist-util-visit';

const here = path.dirname(fileURLToPath(import.meta.url));
const docs = path.resolve(here, '../../docs');
const catalog = JSON.parse(await readFile(path.join(here, 'catalog.json'), 'utf8'));
// Link files outside the handbook to the repository named in the workbench package metadata.
const source = JSON.parse(await readFile(path.resolve(here, '../package.json'), 'utf8')).repository.url + '/blob/main/';
const groups = {
  orientation: 'Getting started', experiments: 'Workcell and experiments',
  models: 'Data and training', evaluation: 'Evaluation', tools: 'Research tools',
};
const translation = JSON.parse(await readFile(path.join(docs, 'handbook/labels.zh-CN.json'), 'utf8'));
const standalone = process.argv.includes('--standalone');
// Export the public chapters and search corpus for an interactive marketing workbench.
const publicIndex = process.argv.indexOf('--public-workbench');
const previewRoot = publicIndex < 0 ? null : path.resolve(process.argv[publicIndex + 1]);
const publishTarget = path.resolve(here, '../handbook-dist');
const stage = standalone ? await mkdtemp(path.resolve(here, '../.handbook-export-')) : null;
const publicDir = previewRoot ? path.join(previewRoot, 'docs') : standalone ? path.join(stage, 'site') : path.resolve(here, '../dist/docs');
const appBase = (standalone && process.env.DOZO_DOCS_WORKBENCH_URL) || '/workbench/';
if (appBase !== '/workbench/' && (!/^https?:\/\//.test(appBase) || new URL(appBase).username || new URL(appBase).password || /[?#]/.test(appBase))) throw new Error('Provide a public HTTP(S) workbench URL with no credentials, query or fragment.');
const output = previewRoot ? path.join(previewRoot, 'workbench/handbook') : path.resolve(here, '../dist/handbook');
const languages = ['en', 'zh-CN'];
const fileFor = (page, lang) => path.join(docs, lang === "en" && page.englishFile ? page.englishFile : page.guide + "." + lang + ".md");
const guides = new Map(catalog.flatMap(page => languages.map(lang => [fileFor(page, lang), {page, lang}])));
function href(lang, topic, section) {
  const params = new URLSearchParams({lang, topic});
  if (section) params.set('section', section);
  return '/workbench/?' + params + '#handbook';
}
function adaptLinks(filename, lang, page, publicEdition) {
  return function () {
    return function (tree) {
      visit(tree, 'link', node => {
        if (node.url.startsWith('#')) {
          node.url = href(lang, page.slug, decodeURIComponent(node.url.slice(1)));
        } else if (/^(https?:|mailto:)/i.test(node.url)) {
          // Keep publisher links external. In-platform routes are authored relative to the gateway.
          return;
        } else if (/^[a-z][a-z0-9+.-]*:/i.test(node.url)) {
          node.url = '';
        } else if (node.url === '../design/prototype/RAIcon.dc.html') {
          node.url = '/docs/en/ra-mark.html';
        } else if (!node.url.startsWith('/workbench/') && !node.url.startsWith('/docs/examples/world-transfer/')) {
          const [name, anchor] = node.url.split('#');
          const target = path.resolve(path.dirname(filename), decodeURIComponent(name));
          const linked = guides.get(target);
          const known = linked?.page.chapter ? undefined : linked;
          node.url = known ? href(known.lang, known.page.slug, anchor) :
            source + path.relative(path.dirname(docs), target) + (anchor ? '#' + anchor : '');
        }
        if (publicEdition) node.url = publicLink(node.url, appBase);
      });
    };
  };
}
// Fumadocs indexes Markdown slices. Store plain text, keeping the whole paragraph searchable.
const parser = unified().use(remarkParse).use(remarkGfm);
function plainText(markdown) {
  const parts = [];
  visit(parser.parse(markdown), node => {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') parts.push(node.value);
    if (node.type === 'tableCell' || node.type === 'paragraph' || node.type === 'break') parts.push(' ');
  });
  return parts.join('').replace(/\s+/g, ' ').trim();
}

// The paired chapters follow the same outline. Two extra English sections share
// the Chinese section on running and reusing a study.
function pairSections(slug, english, chinese) {
  let index = 0;
  for (const section of english) {
    const merged = slug === 'world-learning' && ['apply-a-saved-skill', 'study-settings'].includes(section.id);
    const counterpart = chinese[merged ? index - 1 : index++];
    if (!counterpart) throw new Error('Missing Chinese guide section for ' + slug + '#' + section.id);
    section.translation = counterpart.id;
    counterpart.translation ??= section.id;
  }
  if (index !== chinese.length) throw new Error('Unpaired Chinese guide sections in ' + slug);
}

async function compile() {
  const editions = [];
  for (const lang of languages) {
    const folder = path.join(output, lang);
    if (!standalone) await mkdir(folder, {recursive:true});
    const save = (file, value) => standalone ? Promise.resolve() : writeFile(path.join(folder, file + '.json'), JSON.stringify(value));
    const files = [];
    const publicPages = [];
    const readerPages = [];
    for (const page of catalog) {
      const title = lang === 'en' ? page.title : translation.titles[page.slug];
      const filename = fileFor(page, lang);
      let markdown = await readFile(filename, 'utf8');
      if (page.chapter) {
        const marker = (lang === 'en' ? page.chapter : translation.chapters[page.slug]) + '\n';
        if (!markdown.includes(marker)) throw new Error('Missing operator chapter in ' + filename);
        markdown = markdown.split(marker)[1].split('\n## ')[0];
      }
      const source = markdown.replace(/^# [^\n]*\n/, '');
      async function render(markdown, publicEdition = false) {
        const structuredData = structure(markdown, [remarkGfm]);
        for (const record of [...structuredData.headings, ...structuredData.contents]) record.content = plainText(record.content);
        const toc = [];
        const processor = unified().use(remarkParse).use(remarkGfm).use(adaptLinks(filename, lang, page, publicEdition))
          .use(() => tree => {
            let heading = 0;
            visit(tree, 'heading', node => {
              const item = structuredData.headings[heading++];
              if (!item) throw new Error('Missing heading in ' + filename);
              node.data = {...node.data, hProperties:{id:item.id}};
              if (node.depth <= 3) toc.push({...item});
            });
            visit(tree, 'code', (node, index, parent) => {
              if (node.lang !== 'mermaid') return;
              const svg = renderMermaidSVG(node.value, {bg:'#181716', fg:'#ede9e0', accent:'#a5b1ff'});
              parent.children[index] = {type:'paragraph',children:[{type:'image',alt:title + ' · ' + (toc.at(-1)?.content ?? title),
                url:'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')}]};
            });
          }).use(remarkRehype).use(rehypeStringify);
        const html = String(await processor.process(markdown));
        return {html, toc, structuredData};
      }
      const { html, toc, structuredData } = await render(source);
      const sections = page.publicSections === 'all' || lang === 'en' ? page.publicSections : translation.publicSections[page.slug];
      const publicSource = publicMarkdown(source, structuredData, unified().use(remarkParse).use(remarkGfm).parse(source), sections);
      const published = await render(publicSource, true);
      if (/\/Users\/[^/\s]+\/|\/dev\/serial\/by-id\/usb-[^\s<"]+|https?:\/\/(?:10\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(JSON.stringify(published))) {
        throw new Error('Private installation details in public guide: ' + lang + '/' + page.slug);
      }
      publicPages.push({slug:page.slug,title,...published});
      const reader = previewRoot ? await render(publicSource) : {toc, html, structuredData};
      readerPages.push({title, slug:page.slug, routes:page.routes, toc:reader.toc, html:reader.html});
      files.push({type:'page', path:page.group + '/' + page.slug + '.md', data:{title, structuredData:reader.structuredData, slug:page.slug}});
    }
    for (const [group, titles] of Object.entries(groups)) files.push({type:'meta',path:group + '/meta.json',data:{title:lang === "en" ? titles : translation.groups[group],pages:catalog.filter(p=>p.group===group).map(p=>p.slug)}});
    files.push({type:'meta',path:'meta.json',data:{pages:Object.keys(groups)}});
    const source = loader({baseUrl:'/manual',source:{files}});
    const pages = source.getPages();
    const byUrl = new Map(pages.map(p=>[p.url,p.data.slug]));
    function tree(items) {
      return items.map(item => item.type === 'folder' ? {title:item.name,children:tree(item.children)} :
        {title:item.name,slug:byUrl.get(item.url)});
    }
    const pageGroups=tree(source.getPageTree().children);
    await save('index',{groups:pageGroups});
    const english = {guide:'User guide', topics:'Topics', onPage:'On this page', search:'Search the guide', none:'No results', error:'Search unavailable. Try again.', loading:'Searching…'};
    editions.push({save, readerPages, outDir:publicDir,groups:pageGroups,pages:publicPages,lang,
      labels:{...(lang === 'en' ? english : translation.reader),language:translation.language}});
    const search = createSearchAPI('advanced',{indexes:pages.map(p=>({id:p.data.slug,title:p.data.title,url:'/manual/' + p.data.slug,structuredData:p.data.structuredData}))});
    await save('search', await (await search.staticGET()).json());
    console.log('Built ' + pages.length + ' operator guides (' + lang + ').');
  }

  for (const key of ['pages', 'readerPages']) {
    const [english, chinese] = editions.map(edition => edition[key]);
    english.forEach((page, i) => pairSections(page.slug, page.toc, chinese[i].toc));
  }
  for (const {save, readerPages, ...edition} of editions) {
    for (const page of readerPages) await save(page.slug, page);
    await publish(edition);
  }
  await finishPublicSite(publicDir, here);
}

try {
  await compile();
  if (standalone) {
    const previous = path.join(stage, 'previous');
    try { await rename(publishTarget, previous); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await rename(publicDir, publishTarget); }
    catch (error) {
      try { await rename(previous, publishTarget); } catch (restoreError) { if (restoreError.code !== 'ENOENT') throw restoreError; }
      throw error;
    }
  }
} finally {
  if (stage) await rm(stage, {recursive:true,force:true});
}
