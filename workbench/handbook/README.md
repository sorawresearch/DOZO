# Maintaining the operator handbook

The workbench uses the headless Fumadocs source loader, Markdown structure, static search exporter and browser search client. All guide content is built into the same release as its corresponding user interface. The gateway serves signed-in readers on the existing host. The search index is generated at build time and downloaded for the selected language on first search.

Add each topic to the catalog, author both Markdown translations under `docs/`, and map relevant workbench route IDs. Use stable topic slugs, same-host workbench links and relative links to other guides. Only repository-controlled Markdown enters the build. The pipeline removes raw HTML and renders Mermaid diagrams to embedded SVG images at build time. Runtime uploads, imported papers and assistant responses have independent rendering paths.

From the repository root, run `npm --prefix workbench ci` and `make build`. Run `PYTHONPATH=. python3 workbench/tests/settings_fixture.py --handbook-only` using the repository's test environment and installed Chrome. The fixture checks signed-in delivery, both languages, anchors, diagrams and search. Review content when page labels or enabled actions change.

Fumadocs is an exact npm dependency in this workspace. DOZO owns the Markdown chapters, translations, topic catalog and public section selections. The build and search adapters import the framework’s public entry points. Dependabot checks Fumadocs weekly. To try a current release in a DOZO review branch, run the following from the repository root.

```sh
npm --prefix workbench install --workspace dozo-operator-handbook --save-exact fumadocs-core@latest
npm --prefix workbench ci
make build
npm --prefix workbench run docs:publish
PYTHONPATH=. python3 workbench/tests/settings_fixture.py --handbook-only
```

Review the handbook workspace manifest and shared workbench lock together with any adapter changes. The [assistant chapters](../../docs/research-assistant.en.md) also feed the standalone deployment guides. Both standalone editions use the chapter list in [the exporter](../../scripts/export_guides.py). Links to whole chapters in the same edition work offline. Release sealing requires every catalog topic and search index in both languages, for signed-in and public readers. After a content change, run `make refresh-guide` and `python3 scripts/export_guides.py --check`. Use the [headless guide](https://www.fumadocs.dev/docs/headless) when updating the source and search adapters.

## Publish the guide as an independent site

The research gateway serves the public edition under `/docs/`. Each chapter contains its text, headings, navigation and diagrams in the initial HTML. Only a search query loads the search engine and its language index. The full operator edition is available to signed-in readers at `/workbench/?lang=en&topic=start#handbook`.

Run `npm --prefix workbench run docs:publish` and publish the contents of `workbench/handbook-dist/` using a static host. It works under a directory prefix. When publishing on a separate domain, set `DOZO_DOCS_WORKBENCH_URL` to the intended public HTTPS workbench URL at build time for links that open a platform feature. No login service, database, live hardware or application server is required to read or search the exported files.

The catalog explicitly names the source sections approved for the public edition in each language. Review additions for both the article and its search index. Private operator chapters and live workspace data are outside the static export.
