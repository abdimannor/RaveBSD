# src/sources/ : registry sources

Libraries added through the source registry (`src/registry.js`), one module each. `index.js` imports them and registers them; `sources.js` imports `index.js`, so they join every search, the `/search/<id>` route, Settings and the page's loading bar without any other list being edited. The 13 built-in scrapers stay in `src/sources.js`.

| File | Id | What it searches |
| --- | --- | --- |
| `libris.js` | `libris` | LIBRIS, the Swedish national catalogue (KB), through Xsearch, e-resources only (`mat:eresurser`, `SPR:<code>` for a language). Only links in a record's `free` list count. A free link that is a file (`.epub`, `.pdf`, DiVA's `/FULLTEXTnn`) becomes the download; other free links count only when they lead to the text (repository, viewer or DOI hosts in `TEXT_HOSTS`, or a "Fritt tillgänglig" label). Restricted labels ("inom Sverige") are dropped. |
| `litteraturbanken.js` | `litteraturbanken` | Litteraturbanken's list API (`/api/list_all/etext,pdf`). EPUB at `/txt/epub/<author>_<work>.epub` where `has_epub`, the scanned PDF at `/txt/<lbworkid>/<lbworkid>.pdf` otherwise. Not asked for languages it does not hold. |
| `diva.js` | `diva` | DiVA's MODS export (`/smash/export.jsf`), title search, `onlyFullText=true`. The first answer is a redirect that sets a session cookie; the cookie goes to diva-portal.org only and at most three hops are followed. The download is the `note="free"` full-text URL. |
| `wikisource.js` | `wikisource` | Wikisource in Swedish, English and Arabic (MediaWiki search, `intitle:`). A chapter hit stands for its work; the EPUB is built by ws-export. |
| `openalex.js` | `openalex`, `socarxiv` | OpenAlex works, `is_oa:true`, kept only with a PDF location. SocArXiv is the same search limited to its OpenAlex sources (OSF's own title filter misses multi-word queries), with the file and page on osf.io (OSF's versioned `<id>_vN/download` links serve its web app, so they become the unversioned `<id>/download`). An optional API key and contact email (Admin > Libraries) are sent only to api.openalex.org; a 401 or 429 is `needsKey`. |

## Writing a module

The contract is the header of `src/registry.js`. In short:

- Default-export `{ id, name, kinds, group?, info?, secrets?, keysFrom?, search(query, mode, opts), resolve?(result, opts) }`. The id is lowercase letters only (the `/search/<id>` route and the access rules need that) and must not be a built-in source's (nor `zlib`, where the Z-Library login is kept). `keysFrom` may only name another registry source.
- Import only `../lang.js`, `../entities.js` and `../netguard.js`. Never `../sources.js`: that is an import cycle.
- `opts` has the search's options (`lang` is the menu's English name, such as `swedish`: always pass it through `langOf` or `iso3Of`), `creds` (this source's own keys) and `fetch(url, { ms, ...init })`, which has a timeout and RaveBSD's own User-Agent. Every request needs a timeout; the registry also gives the whole search 15 s.
- Return the usual result shape: `{ title, author, year, format, filesize, language, directUrl, pageUrl, coverUrl?, isbn? }`. `directUrl` only for a file anyone may download; with only `pageUrl` the page shows "source page only". `source` and `downloadUrl` are filled in by the registry.
- Throw an `Error` with a readable message on failure (it can reach the page). For a missing or refused key, return `Object.assign([], { needsKey: true, note })`: Settings shows the note and "Needs a key".
- Official APIs and keys the admin enters only. No bot-check solving, no posing as an app or browser.
- Add a test in `test/` that reads a trimmed answer recorded from the live API (`test/fixtures/`) and passes a fake `fetch`, and list it in `package.json`.
