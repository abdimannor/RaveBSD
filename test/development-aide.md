# test/ : checks

Plain Node scripts using `node:assert`. No test framework, no network (the access test starts throwaway local servers on spare ports with their own data folders). `npm test` runs them all in order and stops at the first failure; the GitHub workflow runs `npm test` before every image build.

| File | What it checks |
| --- | --- |
| `syntax.test.mjs` | Every file in `public/js/` and `src/` parses (`node --check`). The server serves page scripts as they are, so this catches typos before a browser does. |
| `sources.test.mjs` | Pure helpers in `src/sources.js`: size parsing (including RoyalLib's Cyrillic units), relevance and ranking with author words and Swedish small words, mirror ordering and hedged mirror fetches, timeouts and caching, User-Agent mode, advanced search options. Parsers against saved pages in `fixtures/`: LibGen rows (covers, series, editions, articles) and its placeholder page, Z-Library cards (including the hidden decoy card live pages carry), RoyalLib formats, Internet Archive file choice. |
| `registry.test.mjs` | The source registry (`src/registry.js`) and its hooks in `sources.js`, with fake sources only (`/search/all?stream=1&sources=<fakeid>`): id rules, labels in streamed and cached answers, meta counts, `/search/<id>`, `needsKey`, keys cut out of errors, `resolve()` for `/resolve` and plain searches. |
| `swedish-sources.test.mjs` | LIBRIS, Litteraturbanken and DiVA (`src/sources/`): parsing recorded answers, the requests they make (language codes, DiVA's redirect and cookie), and what they leave out. |
| `academic-sources.test.mjs` | OpenAlex and SocArXiv (`src/sources/openalex.js`): the request (filters, keys), PDFs only, `needsKey` on 401/429, SocArXiv using OpenAlex's keys. |
| `rename.test.mjs` | Naming templates in `src/rename.js`: tokens, empty tokens dropping their brackets, author name order, junk tags, unsafe characters and path climbing. |
| `slum.test.mjs` | Reading SLUM's status feed and, as the fallback, its page (trimmed live copies in `fixtures/`), and ordering mirrors by them (`src/slum.js`). |
| `netguard.test.mjs` | Private, loopback, link-local, carrier-grade NAT and IPv6 forms are refused; public addresses pass (`src/netguard.js`). |
| `zip.test.mjs` | A folder zipped by `zipFolder` unpacks with `extractZip`, and an entry naming a path outside the folder is skipped (`src/zip.js`). |
| `browser.test.mjs` | Checks for people are recognised and the idle rule. With Chromium installed, against a local server: the private-address guard (first request and redirects, and a refused image on the page not failing the download), a check stopping a download at once, saving outside the lane with progress, cancelling, and abandoned jobs not running. Skips the browser part cleanly without Chromium. |
| `annas.test.mjs` | Anna's member API (`src/annas.js`) against a stand-in fetch: links and counts, each refusal (key, not a member, no downloads left, no fast copy), mirror failover, the key only going to Anna's own domains with no redirect followed, and `redact()`. |
| `download.test.mjs` | Direct downloads in `src/jobs.js` with fetch and DNS replaced: LibGen failover on an expired key and a network error, its placeholder page, the md5 fallback, Anna's key going first while LibGen fails and never for visitors, cancelling, leftover temp files, and filing (audiobook templates without `{track}`, for tracks and one-file books, "Replace it", tidy names, torrent file pick), and visitors not offered md5-only downloads that need the key. |
| `access.test.mjs` | The three access modes end to end: who may reach which route, sign-in, visitors' own shelves, shared copies, quotas and expiry. |
| `opds.test.mjs` | The OPDS catalog (`src/opds.js`) on throwaway servers with a fake shelf: every feed is well-formed XML (a small checker in the file, tested on bad samples too), MIME types per format, escaping, covers, paging, authors, search, ETags, HEAD, and Basic sign-in per mode (and that it opens nothing outside `/opds` and `/files`, and that a remembered sign-in ends with a new password, a removed account or a mode change). |

## How the tests are written

- One file per module, named `<module>.test.mjs`, each listed in the `test` script in `package.json`.
- Pure functions are tested directly. Scraper tests hold a small sample of the site's HTML and check what the parser returns, so no test calls a live site. Samples longer than a few lines live in `fixtures/`, trimmed from a saved live page, with a comment at the top saying where and when it came from (and what was made up, if anything).
- `fixtures/` holds answers recorded from live APIs and trimmed (`libris-xsearch.json`, `litteraturbanken-list.json`, `diva-mods.xml`, `openalex-works.json`, `openalex-socarxiv.json`). Registry module tests pass a fake `fetch` in the options instead of reaching the network. When a site changes its answer, record a new sample and say the date in the test's header.
- Tests that touch settings or the shelf set `DATA_DIR` to a fresh temporary folder before importing `src/` modules, as `access.test.mjs` does.
