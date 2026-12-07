// Source registry: libraries added as one file each in src/sources/, without touching the hand-kept lists
// in sources.js, server.js and the page. The 13 original scrapers stay where they are; sources.js asks this
// registry for the rest (search, meta counts, resolvers, /search/<id>, labels) and server.js for LIBRARIES.
//
// A source module default-exports a definition and src/sources/index.js registers it:
//   {
//     id:      'libris',                 lowercase letters only (the /search/<id> route and the OPEN rule need that)
//     name:    'LIBRIS',                 display name, also each result's `source`
//     kinds:   ['ebooks'],               which searches it answers ('ebooks', 'audiobooks')
//     group?:  'swedish' | 'academic',   shown with its card in Settings
//     info?:   'Swedish theses · ...',   one line for its card in Settings
//     secrets?: [{ name: 'key', label: 'API key', type? }],   per-source keys the admin enters (sent only to this source);
//                                         type 'email' shows a plain email field instead of a password field
//     keysFrom?: 'openalex',              use another source's keys (both talk to the same API)
//     search(query, mode, opts),         resolves to an array of results (see below)
//     resolve?(result, opts),            fills in result.directUrl later, for /resolve
//   }
// opts carries the search's advanced options (formats, lang, yearFrom...), plus creds (this source's own keys)
// and fetch(url, { ms, headers, ...init }): fetch with a timeout and RaveBSD's own User-Agent.
//
// Modules never import sources.js (that would be an import cycle); they may use lang.js, entities.js and
// netguard.js. They get no cancel signal from the search, so every request sets its own timeout (opts.fetch
// does by default) and the registry gives each search a deadline on top.
//
// What search() returns: the usual result shape {title, author, year, format, filesize, language, source,
// downloadUrl, directUrl, pageUrl, coverUrl, isbn?}. directUrl only for a real file anyone may download, so
// the page offers Download; with only a pageUrl the result is "source page only". An array with needsKey set
// (Object.assign([], { needsKey: true, note })) says the source wants a key the admin has not entered.

// Official APIs (KB, OpenAlex) ask for a client that says who it is.
export const REGISTRY_UA = 'RaveBSD/2.0 (+https://github.com/IdleEndeavor/RaveBSD)';
const SEARCH_MS = 15000;

const sources = new Map();
const notes = new Map(); // id -> what the last search said about itself (needsKey), shown in Settings

// Ids the router and sources.js already use: a module named like one would shadow it. 'zlib' is where
// server.js keeps the Z-Library login, so a module by that name (or with keysFrom: 'zlib') would get it.
const TAKEN = new Set(['all', 'libgen', 'annas', 'archive', 'gutenberg', 'openstax', 'libretexts', 'memoryoftheworld', 'royallib',
    'zlibrary', 'zlib', 'mobilism', 'audiobookbay', 'librivox', 'audiobooksbee']);

export function registerSource(s) {
    if (!s || !/^[a-z]+$/.test(s.id || '')) throw new Error(`A source id must be lowercase letters only, got "${s && s.id}"`);
    if (TAKEN.has(s.id)) throw new Error(`The source id "${s.id}" is already used by a built-in source`);
    if (sources.has(s.id)) throw new Error(`A source with the id "${s.id}" is already registered`);
    if (!s.name || typeof s.search !== 'function') throw new Error(`Source "${s.id}" needs a name and a search()`);
    if (!Array.isArray(s.kinds) || !s.kinds.length) throw new Error(`Source "${s.id}" needs kinds, like ['ebooks']`);
    // Keys are only shared between registry sources, never borrowed from a built-in source's login.
    if (s.keysFrom && TAKEN.has(s.keysFrom)) throw new Error(`Source "${s.id}" cannot use the keys of the built-in source "${s.keysFrom}"`);
    sources.set(s.id, Object.freeze({ ...s, kinds: [...s.kinds], secrets: s.secrets ? s.secrets.map(f => ({ ...f })) : [] }));
    return sources.get(s.id);
}
// Tests take their fake sources out again.
export const unregisterSource = id => { sources.delete(id); notes.delete(id); };

export const registered = () => [...sources.values()];
export const findSource = id => sources.get(id);
export const sourceNamed = name => registered().find(s => s.name === name);
export const sourceNote = id => notes.get(id) || '';
// id -> display name, for the page's loading bar and the sources an answer came from.
export const sourceLabels = () => Object.fromEntries(registered().map(s => [s.id, s.name]));

// Keys in a URL never reach a log or an error message.
export const redact = u => String(u || '').replace(/([?&](?:api_key|key|mailto|token)=)[^&#]*/gi, '$1***');

// A source can use another's keys (SocArXiv is searched through OpenAlex with OpenAlex's key).
const keysFor = (s, creds) => creds[s.keysFrom || s.id] || {};

// fetch() with a timeout that also covers reading the body, and an honest User-Agent.
export async function sourceFetch(url, { ms = 8000, headers = {}, ...init } = {}) {
    try {
        return await fetch(url, { signal: AbortSignal.timeout(ms), ...init, headers: { 'User-Agent': REGISTRY_UA, ...headers } });
    } catch (e) {
        const host = (() => { try { return new URL(url).host; } catch { return 'the site'; } })();
        throw new Error(e && e.name === 'TimeoutError' ? `${host} took longer than ${Math.round(ms / 1000)} s to answer` : `${host} could not be reached`);
    }
}

// Runs one source's search with its own keys and a deadline, and makes the results look like every other
// source's: source name set, downloadUrl filled, no fields the page does not expect to be missing.
export async function runSource(s, query, mode, opts = {}, creds = {}) {
    const ctx = { ...opts, creds: keysFor(s, creds), fetch: sourceFetch };
    let timer;
    const deadline = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${s.name} took too long`)), SEARCH_MS); });
    try {
        const out = await Promise.race([Promise.resolve().then(() => s.search(query, mode, ctx)), deadline]);
        const list = (Array.isArray(out) ? out : []).filter(r => r && r.title).map(r => normalise(r, s));
        if (out && out.needsKey) { notes.set(s.id, out.note || `${s.name} needs a key`); return Object.assign(list, { needsKey: true, unavailable: true }); }
        notes.delete(s.id);
        return list;
    } catch (e) {
        // The message can reach the page (/search/<id>), so a key a module put in a URL is cut out of it.
        throw new Error(redact((e && e.message) || String(e)));
    } finally { clearTimeout(timer); }
}

export async function resolveWith(s, r, creds = {}) {
    if (!s || typeof s.resolve !== 'function') return;
    await Promise.resolve().then(() => s.resolve(r, { creds: keysFor(s, creds), fetch: sourceFetch })).catch(() => {});
    if (r.directUrl && !r.downloadUrl) r.downloadUrl = r.directUrl;
}

function normalise(r, s) {
    const out = { author: '', year: '', format: '', filesize: 0, language: '', coverUrl: '', ...r, source: s.name };
    out.title = String(out.title).trim();
    out.year = out.year ? String(out.year) : '';
    out.format = String(out.format || '').toLowerCase();
    out.downloadUrl = out.downloadUrl || out.directUrl || out.pageUrl || '';
    return out;
}
