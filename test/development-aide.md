# test/ : checks

Plain Node scripts using `node:assert`. No test framework, no network (the access test starts throwaway local servers on spare ports with their own data folders). `npm test` runs them all in order and stops at the first failure; the GitHub workflow runs `npm test` before every image build.

| File | What it checks |
| --- | --- |
| `syntax.test.mjs` | Every file in `public/js/` and `src/` parses (`node --check`). The server serves page scripts as they are, so this catches typos before a browser does. |
| `sources.test.mjs` | Pure helpers in `src/sources.js`: size parsing (including RoyalLib's Cyrillic units), relevance and ranking with author words, mirror ordering and hedged mirror fetches, timeouts and caching, User-Agent mode, advanced search options. |
| `registry.test.mjs` | The source registry (`src/registry.js`) and its hooks in `sources.js`, with fake sources only (`/search/all?stream=1&sources=<fakeid>`): id rules, labels in streamed and cached answers, meta counts, `/search/<id>`, `needsKey`, keys cut out of errors, `resolve()` for `/resolve` and plain searches. |
| `swedish-sources.test.mjs` | LIBRIS, Litteraturbanken and DiVA (`src/sources/`): parsing recorded answers, the requests they make (language codes, DiVA's redirect and cookie), and what they leave out. |
| `academic-sources.test.mjs` | OpenAlex and SocArXiv (`src/sources/openalex.js`): the request (filters, keys), PDFs only, `needsKey` on 401/429, SocArXiv using OpenAlex's keys. |
| `rename.test.mjs` | Naming templates in `src/rename.js`: tokens, empty tokens dropping their brackets, author name order, junk tags, unsafe characters and path climbing. |
| `slum.test.mjs` | Reading SLUM's status page and ordering mirrors by it (`src/slum.js`). |
| `netguard.test.mjs` | Private, loopback, link-local, carrier-grade NAT and IPv6 forms are refused; public addresses pass (`src/netguard.js`). |
| `zip.test.mjs` | A folder zipped by `zipFolder` unpacks with `extractZip`, and an entry naming a path outside the folder is skipped (`src/zip.js`). |
| `access.test.mjs` | The three access modes end to end: who may reach which route, sign-in, visitors' own shelves, shared copies, quotas and expiry. |

## How the tests are written

- One file per module, named `<module>.test.mjs`, each listed in the `test` script in `package.json`.
- Pure functions are tested directly. Scraper tests hold a small sample of the site's HTML and check what the parser returns, so no test calls a live site.
- `fixtures/` holds answers recorded from live APIs and trimmed (`libris-xsearch.json`, `litteraturbanken-list.json`, `diva-mods.xml`, `openalex-works.json`, `openalex-socarxiv.json`). Registry module tests pass a fake `fetch` in the options instead of reaching the network. When a site changes its answer, record a new sample and say the date in the test's header.
- Tests that touch settings or the shelf set `DATA_DIR` to a fresh temporary folder before importing `src/` modules, as `access.test.mjs` does.
