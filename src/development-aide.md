# src/ : the server

Everything that runs on the RaveBSD server. Plain Node 24 ES modules, no framework, no build step. The only dependency is Playwright (optional, for the background browser). `npm start` runs `node src/server.js`.

## Files

| File | What it does |
| --- | --- |
| `server.js` | Entry point. `node:http` server: the auth gate, cross-site guard, host check, the app API (`/api/*`), live events (`/events`), saving files to devices (`/files/<id>`), covers (`/cover`), the verify view (`/browser/*`) and the static page from `public/`. Hands search routes to `sources.js`. |
| `sources.js` | The search core: one scraper per library, link resolvers, mirror health and ordering, ranking, the merged search (`runFullSearch`) and the search routes (its default export, a `fetch(request)` handler). The header comment is a map of the file and a recipe for adding a source. |
| `registry.js` | The source registry: libraries added as one module each in `sources/` (LIBRIS, Litteraturbanken, DiVA, OpenAlex, SocArXiv). Its header is the contract for a module. `sources.js` takes search jobs, meta counts, resolvers, `/search/<id>` and display labels from it; `server.js` takes `LIBRARIES` entries and key fields. Also `runSource` (deadline, own keys, result shape, keys cut out of errors) and `sourceFetch` (timeout, RaveBSD's own User-Agent). |
| `sources/` | One file per registry source, registered in `sources/index.js`. See `sources/development-aide.md`. |
| `lang.js`, `entities.js` | Language codes (`langOf`, `iso3Of`) and HTML entity decoding, shared by `sources.js` and the modules in `sources/`, which may not import `sources.js`. |
| `config.js` | Settings (`data/settings.json`) and counts (`data/stats.json`), and `readJson`/`writeJson` for every saved file: flushed to disk, the previous copy kept as `.bak`, a damaged file never read as a first run. `DEFAULTS` is the settings schema: `patchSettings()` only accepts keys that exist there, with the same type (and a value from `CHOICES` where there is one). `publicSettings()` is what the page may see, secrets replaced by "is it set" flags. |
| `auth.js` | Accounts (scrypt), signed session cookies, visitor ids, API keys (stored as sha256), login rate limit, and `who(req)`, which decides `admin`, `user`, `visitor` or `none` for every request. |
| `jobs.js` | Downloads to the server, renaming, and the shelf (`data/shelf.json`). A job is queued, downloading, renaming or failed; when it finishes it leaves the job list and becomes a shelf item. Emits every change on `events`, which `server.js` forwards over SSE. Also visitor ownership, quotas, expiry (`tidy`) and free-space warnings. A job with an md5 (LibGen, Anna's Archive) goes through `openByMd5`: LibGen mirrors in turn, then Anna's fast servers when the owner has a member key (Anna's first while LibGen is failing). Anything that is not the file moves on to the next (`notTheFile`: network errors, error statuses, a page, an expired key, LibGen's "Welcome to nginx!" placeholder), and `md5Failure` says why when nothing worked. Temp files (`.incoming`) left by a restart go at startup. A result that can only come by its md5 shows a Download button per viewer (`liveMarks`): visitors never use the key, so they get one only while LibGen delivers. Audiobooks are filed by `trackTemplates`: a template without `{track}` names the book (its folder of numbered tracks, or its one file), and "Replace it" only replaces a folder that is a book on the shelf. |
| `rename.js` | Naming templates (`{author}/{title} ({year}).{ext}`). Pure functions with no Node APIs, because the page imports the same file (served as `/js/rename.js`) for live previews. `safeSegment()` keeps scraped names from climbing out of the shelf folder. |
| `browser.js` | Optional background Chromium (Playwright) with one persistent profile in the data folder. Used for sites behind bot checks and for the Verify view, where a person passes a check through screenshots. It is honest: Chromium's own user agent and automation flags, and it never waits for a check for people (`challengeOf`: DiamWall, DDoS-Guard, Anubis, Cloudflare) to clear by itself; it stops and the caller says to pass it in the Verify view. One job at a time (`queue`), each with an AbortSignal that fires at its budget or when its caller gives up. `browserDownload` starts a download in that lane, then saves it outside the lane with progress, cancel and a stall limit; every request of its page, redirects included, goes through netguard's private-address rule (Chromium's Fetch interception); only a refused navigation of the page itself fails the download, a refused image or ad is just blocked. The idle timer never closes the browser under a job, a download or the Verify view. Fails soft: without Playwright every function returns null or false. |
| `annas.js` | Anna's Archive's member API (`/dyn/api/fast_download.json`): an md5 becomes a fast download link, with the member key the owner enters under Libraries. The key only goes to Anna's own domains (`KEY_HOSTS`), never through a redirect; the account's counts are kept in `data/annas-quota.json` (without the key). `redact()` keeps keys out of messages. |
| `netguard.js` | `fetchPublic()`: links scraped off other sites (covers, files) may only reach public addresses, checked again on every redirect, so a listing cannot point the server at the owner's router or other containers. |
| `slum.js` | Reads open-slum.org's `status.json` (the Shadow Library Uptime Monitor) every 30 minutes and orders mirrors by status; its HTML page is the fallback. Sites are keyed by SLUM's ids, which are RaveBSD's (`libgen`, `annas`, `zlibrary`); Anna's file servers are kept apart in `downloadHosts`. Local health still has the last word. |
| `qbit.js` | qBittorrent Web API v2 client: log in, add a magnet in RaveBSD's category, read progress, remove, map paths between containers. |
| `vpn.js` | Gluetun control server: is the tunnel up, exit IP and place, switch exit. `vpnBlocks()` pauses searching and downloading when the tunnel drops (if the owner asked for that). |
| `opds.js` | The OPDS 1.2 catalog of the shelf at `/opds` for reading apps (KOReader, Thorium, Readest): navigation and acquisition feeds, paging, by author, OpenSearch, covers read from the shelf folder (JPEG/PNG only), and HTTP Basic sign-in against the existing accounts (`basicSignIn`). The header comment lists the routes. Feeds are built from `jobs.listShelf(me)`; books download from `/files/<id>`. |
| `zip.js` | Store-only zip writer (an audiobook folder is saved to a device as one file) and a bounded, traversal-safe `extractZip` (audiobooks that arrive zipped). No ZIP64, so nothing over 4 GB. |

## How a request flows

1. `server.js` answers `/health`, then refuses cross-site writes (`crossSite`), then asks `auth.who(req)`. On `/opds/*` and `/files/*` only, a request nobody is signed in for that carries `Authorization: Basic` is checked against the accounts (`opds.basicSignIn`, same try limit as the sign-in box) and becomes that account; reading apps cannot keep a cookie. Nowhere else is Basic read.
2. With nobody signing in (private mode, no password), only trusted host names are answered (`hostTrusted`, `ALLOWED_HOSTS`), which stops DNS rebinding.
3. `/api/session`, `/api/login`, `/api/logout` and `/api/setup` are always open. Page files are static. Before setup is done, only what the setup page calls answers (`SETUP_OPEN`), so an upgraded 1.x install's logins stay out of reach.
4. Non-admins may only reach the routes in `OPEN` (server.js). Everything else is admin only. `/api/v1/*` needs an `X-API-Key` whenever keys are in use, unless the caller has a signed-in session; it answers CORS preflights (`API_CORS`).
5. `/opds` is not a page file (`isStaticPage` skips it), so it passes the same host check and `OPEN` list as the app API. A visitor or someone not signed in gets a 401 with a Basic challenge there, which is what makes reading apps ask for the password.
6. `/search/*`, `/resolve`, `/dl/*`, `/torrent` and `/api/v1/search` go to `sources.js`. Search answers can come from the 10-minute cache, so every JSON answer is rewritten on the way out (`jobs.liveMarks`): "On the shelf", the job and the file name are always current, and a visitor only sees their own books marked.

## Source states

`runFullSearch` records each source's last answer in `sourceHealth` (`ok`, `timeout`, `error`, `unavailable`, `blocked`), and `libraryStatus()` in server.js turns that into what Settings shows. A source signals a state through the array it returns: `Object.assign([], { unavailable: true })` when a bot check waits for a person (shown as "Needs a human"), plus `blocked: true` when the site answers this network with a placeholder instead of itself (LibGen's "Welcome to nginx!" page, `isPlaceholderPage`). Blocked is not something a person can pass, so it never points at the Verify view. Zero hits is a plain `[]`.

## What keeps it safe

- The page never sends a URL for the server to fetch. Downloads go by result id (`getResult` in sources.js), files and covers by shelf id. Links stay on the server.
- Anything fetched from a scraped link goes through `netguard.fetchPublic`.
- File names from the internet go through `rename.safeSegment`; files are only served if `jobs.fileFor()` finds them inside a shelf folder.
- Secrets (`settings.secrets`, `settings.credentials` including the Anna's member key, `qbit.password`, `vpn.apiKey`) are never returned to the page. The admin's backup file (`/api/backup`) is the one place they leave the server.
- Credentials only go to the site they are for: the Anna's member key only to `annas.KEY_HOSTS`, with redirects not followed. Visitors' downloads (public mode) never use it.
- The background browser does not pass checks for people. It stops at one, and a person passes it in the Verify view.
- A registry source's keys are stored in `settings.credentials[<id>]`, sent only to that source's own API, and cut out of error messages (`registry.redact`); Settings only learns whether each is set (`keysSet`).
- `viewSettings` and `viewItem` in server.js strip folders, addresses and account names for non-admins.

## Where things are listed

- **Sources**: a new source is one module in `sources/`, imported in `sources/index.js`, with a test that reads a recorded answer from `test/fixtures/`. Nothing else needs a list edited: the page gets its name from the answer's `labels`, Settings its line from `info` and `group`, and key fields from `secrets`. The 13 built-in scrapers live in `sources.js` (its header has their recipe); each of those also appears in `LIBRARIES` (`server.js`), `LIBS` (`public/js/search.js`) and `SRC_INFO` (`public/js/settings.js`), with a parser test in `test/sources.test.mjs`.
- **Library states** (Settings): `ok`, `slow`, `error`, `needsHuman` (a bot check a person must pass), `needsKey` (a registry source wants an API key, or its free budget ran out; not counted as needing attention), `off`, `guest`.
- **Settings**: a key in `DEFAULTS` (`config.js`), plus `CHOICES` for a choice, is saved, validated and sent to admins automatically. Non-admins only see what `viewSettings` in `server.js` passes on. The controls are drawn in `public/js/settings.js`.
- **API routes**: all live in `api()` in `server.js`, and are admin only unless listed in `OPEN`.

## Environment variables

`PORT`, `DATA_DIR`, `BOOKS_DIR`, `AUDIOBOOKS_DIR`, `API_KEY`, `USER_AGENT_MODE`, `PUBLIC_INSTANCE`, `TRUST_PROXY`, `ALLOWED_HOSTS`, `BUILD_ID`, `BROWSER_IN_CONTAINER`, `ZLIB_*`, `MOBILISM_*`. `.env.example` at the root describes each one.
