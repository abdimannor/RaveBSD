// OPDS 1.2 catalog of the shelf, for reading apps (KOReader on e-readers, Thorium on the Mac, Readest,
// PocketBook and others): they browse, search and download the shelf over the network, with no save-to-device step.
//
//   /opds                 root navigation feed
//   /opds/new             recently added, newest first          (acquisition feeds: 50 entries a page, ?page=N)
//   /opds/ebooks          eBooks
//   /opds/audiobooks      audiobooks (only listed in the root when there are any)
//   /opds/authors         every author, as a navigation feed
//   /opds/author?key=     one author's books
//   /opds/search?q=       search titles, authors, series and narrators
//   /opds/search.xml      the OpenSearch description pointing at /opds/search
//   /opds/cover/<id>      the cover file next to the book on the shelf (JPEG or PNG only, as OPDS 1.2 asks)
// Books are fetched from /files/<id>, the same route the page saves to devices with.
//
// Signing in: reading apps cannot keep a session cookie, so they send the account's name and password with every
// request (HTTP Basic; KOReader knows no other kind). server.js takes it on /opds and /files only, through
// basicSignIn() here, and nowhere else. Every feed is built from listShelf(me), so a family user sees what the
// page shows them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { settings, accessMode } from './config.js';
import * as auth from './auth.js';
import { primaryAuthor, tidyName } from './rename.js';
import { langOf } from './lang.js';
import { isbnOf } from './sources.js';
import { zipSize } from './zip.js';

export const OPDS_PATH = /^\/opds(\/|$)/;
const PAGE = 50, AUTHORS_PAGE = 100;
const NAV = 'application/atom+xml;profile=opds-catalog;kind=navigation';
const ACQ = 'application/atom+xml;profile=opds-catalog;kind=acquisition';
const OSD = 'application/opensearchdescription+xml';
const REL_ACQ = 'http://opds-spec.org/acquisition';

// Types reading apps know the formats by. KOReader picks the file type from this when the link has no extension
// (and /files/<id> has none), so the exact strings matter: these are the ones its document registry lists.
const MIME = {
    epub: 'application/epub+zip', pdf: 'application/pdf', mobi: 'application/x-mobipocket-ebook', azw3: 'application/vnd.amazon.mobi8-ebook',
    azw: 'application/vnd.amazon.ebook', fb2: 'application/x-fictionbook+xml', cbz: 'application/vnd.comicbook+zip', cbr: 'application/vnd.comicbook-rar',
    djvu: 'image/vnd.djvu', txt: 'text/plain', rtf: 'application/rtf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    m4b: 'audio/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
};
export const mimeOf = format => MIME[String(format || '').toLowerCase().replace(/^\./, '')] || '';

// Text and attribute values for XML. Characters XML 1.0 cannot hold at all (control characters that turn up in
// scraped titles) are dropped, or one bad title would make the whole feed unreadable.
export const xml = s => String(s == null ? '' : s)
    .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const iso = t => new Date(Number(t) > 0 ? Number(t) : Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
// "Herbert, Frank" and "Frank Herbert" are one author; folded so case and accents do not split them either.
const fold = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const authorName = i => primaryAuthor(tidyName(i.author || '')) || '';
const authorKey = i => fold(authorName(i));

// ── Signing in with HTTP Basic ───────────────────────────────────────────────
export function basicCredentials(req) {
    const m = /^Basic\s+([A-Za-z0-9+/=._~-]+)\s*$/i.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    const text = Buffer.from(m[1], 'base64').toString('utf8'), i = text.indexOf(':');
    return i < 0 ? null : { username: text.slice(0, i), password: text.slice(i + 1) };
}
// Apps send the password with every request, covers included (50 a page), and each check costs an scrypt hash.
// A header that passed is remembered for 10 minutes, keyed by its hash; the account's version is checked each
// time, so a new password, a removed account or "sign out everywhere" ends it at once.
const passed = new Map();
const PASSED_MS = 10 * 60e3;
// { me } when the name and password match an account that fits the mode, else { status, error } to answer with.
export async function basicSignIn(req, ip) {
    const c = basicCredentials(req);
    if (!c) return { status: 401, error: 'Sign in with your RaveBSD username and password' };
    const fits = u => u.role === 'admin' || accessMode() === 'family';
    const key = crypto.createHash('sha256').update(String(req.headers.authorization)).digest('hex');
    const hit = passed.get(key);
    if (hit && hit.until > Date.now()) {
        const u = settings.secrets.users.find(x => x.id === hit.id);
        if (u && u.ver === hit.ver && fits(u)) return { me: { role: u.role, user: u } };
    }
    passed.delete(key);
    // The same allowance as the sign-in box: 10 wrong tries per address and name, 30 per address.
    const who = ip + '|' + c.username.trim().toLowerCase();
    if (!auth.loginAllowed(who) || !auth.loginAllowed('ip|' + ip, 30)) return { status: 429, error: 'Too many tries. Wait a few minutes.' };
    const u = await auth.checkLogin(c.username, c.password);
    if (!u) { auth.noteFailedLogin(who); auth.noteFailedLogin('ip|' + ip); return { status: 401, error: 'That username and password do not match' }; }
    if (!fits(u)) return { status: 403, error: 'That account is for friends and family mode, which is off right now' };
    if (passed.size > 1000) passed.clear();
    passed.set(key, { id: u.id, ver: u.ver, until: Date.now() + PASSED_MS });
    return { me: { role: u.role, user: u } };
}
// 401 with a Basic challenge: KOReader and Thorium then ask for the username and password. Plain text, so a
// person who opens /opds in a browser reads why.
export function challenge(res, status, message) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        ...(status === 401 ? { 'WWW-Authenticate': 'Basic realm="RaveBSD", charset="UTF-8"' } : {}), 'X-Content-Type-Options': 'nosniff' });
    res.end(message);
}

// ── Covers ───────────────────────────────────────────────────────────────────
// Only a cover file already on the shelf: cover.jpg (or .png) inside an audiobook's folder, or an image named like
// the book beside it ("Dune (1965).jpg" next to "Dune (1965).epub"). A cover.jpg beside a single file only counts
// when that folder holds nothing else, since an author folder holds many books. The file's first bytes decide the
// type (a saved "cover.jpg" can be a WebP), and anything but JPEG or PNG is left out.
function coverFile(f) {
    if (!f) return null;
    let dir, names;
    try {
        dir = f.isDir ? f.path : path.dirname(f.path);
        names = fs.readdirSync(dir);
    } catch (e) { return null; }
    const img = n => /\.(jpe?g|png)$/i.test(n);
    let pick;
    if (f.isDir) pick = names.find(n => /^(cover|folder)\.(jpe?g|png)$/i.test(n)) || names.find(img);
    else {
        const stem = path.basename(f.path).replace(/\.[^.]+$/, '');
        pick = names.find(n => img(n) && n.replace(/\.[^.]+$/, '') === stem)
            || (names.filter(n => !img(n) && !n.startsWith('.')).length === 1 && names.find(n => /^cover\.(jpe?g|png)$/i.test(n)));
    }
    if (!pick) return null;
    const file = path.join(dir, pick);
    try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > 10e6) return null;
        const head = Buffer.alloc(8), fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
        const type = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? 'image/jpeg'
            : head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png' : '';
        return type ? { file, type, size: st.size } : null;
    } catch (e) { return null; }
}

// ── Feeds ────────────────────────────────────────────────────────────────────
function entryXml(i, f, saving) {
    const author = String(i.author || '').split(/\s*;\s*/).filter(Boolean);
    const mime = f && f.isDir ? 'application/zip' : mimeOf(i.format) || 'application/octet-stream';
    const size = f ? (f.isDir ? zipSize(f.path, path.basename(f.path)) : i.size) : 0;
    const cover = coverFile(f);
    // The button text in KOReader's download dialog; a folder of tracks arrives as one zip.
    const fmt = String(i.format || '').toUpperCase();
    const label = f && f.isDir ? `${fmt || 'Audio'} tracks (ZIP)` : fmt || 'Download';
    // Language and ISBN only when they are well formed: a reading app shows them, and a stray name is worse than none.
    const lang = /^[a-z]{2,3}$/.test(langOf(i.language)) ? langOf(i.language) : '';
    // isbnOf checks the check digit too, so a stray 10 or 13 digit number is not passed off as the book's ISBN.
    const isbn = isbnOf(i.isbn);
    const about = [String(i.format || '').toUpperCase(), i.kind === 'audiobook' ? 'audiobook' : '', i.series ? 'Series: ' + i.series : '',
        i.narrator ? 'Narrated by ' + i.narrator : '', i.year ? String(i.year) : ''].filter(Boolean).join(' · ');
    return `<entry>
<title>${xml(i.title || i.originalName || 'Untitled')}</title>
<id>urn:ravebsd:${xml(i.id)}</id>
<updated>${iso(i.addedAt)}</updated>
${author.map(a => `<author><name>${xml(a)}</name></author>`).join('\n')}
${lang ? `<dc:language>${xml(lang)}</dc:language>\n` : ''}${isbn ? `<dc:identifier>urn:isbn:${isbn}</dc:identifier>\n` : ''}${/^\d{4}$/.test(String(i.year || '')) ? `<dc:issued>${xml(i.year)}</dc:issued>\n` : ''}<content type="text">${xml(about)}</content>
${cover ? `<link rel="http://opds-spec.org/image" href="/opds/cover/${xml(i.id)}" type="${cover.type}"/>
<link rel="http://opds-spec.org/image/thumbnail" href="/opds/cover/${xml(i.id)}" type="${cover.type}"/>\n` : ''}${f && saving ? `<link rel="${REL_ACQ}" href="/files/${xml(i.id)}" type="${mime}"${size ? ` length="${Number(size) || 0}"` : ''} title="${xml(label)}"/>\n` : ''}</entry>`;
}

// A whole feed. `links` beyond self/start/up/search are added by the caller (paging).
function feedXml({ id, title, self, kind, updated, subtitle, links = [], entries = [], total }) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
<id>${xml(id)}</id>
<title>${xml(title)}</title>
${subtitle ? `<subtitle>${xml(subtitle)}</subtitle>\n` : ''}<updated>${iso(updated)}</updated>
<author><name>RaveBSD</name></author>
<link rel="self" href="${xml(self)}" type="${kind === 'navigation' ? NAV : ACQ}"/>
<link rel="start" href="/opds" type="${NAV}"/>
${self === '/opds' ? '' : `<link rel="up" href="/opds" type="${NAV}"/>\n`}<link rel="search" href="/opds/search.xml" type="${OSD}"/>
<link rel="search" href="/opds/search?q={searchTerms}" type="${ACQ}"/>
${links.join('\n')}${links.length ? '\n' : ''}${total != null ? `<opensearch:totalResults>${total}</opensearch:totalResults>\n` : ''}${entries.join('\n')}${entries.length ? '\n' : ''}</feed>
`;
}

const navEntry = (id, title, href, type, content, updated, rel = 'subsection') => `<entry>
<title>${xml(title)}</title>
<id>${xml(id)}</id>
<updated>${iso(updated)}</updated>
<content type="text">${xml(content)}</content>
<link rel="${rel}" href="${xml(href)}" type="${type}"/>
</entry>`;

// first/previous/next/last (RFC 5005) on `href` with ?page=N, as KOReader and Thorium follow them.
function pageLinks(href, page, pages, type) {
    const at = n => xml(href + (href.includes('?') ? '&' : '?') + 'page=' + n);
    const out = [];
    if (pages > 1) out.push(`<link rel="first" href="${at(1)}" type="${type}"/>`, `<link rel="last" href="${at(pages)}" type="${type}"/>`);
    if (page > 1) out.push(`<link rel="previous" href="${at(page - 1)}" type="${type}"/>`);
    if (page < pages) out.push(`<link rel="next" href="${at(page + 1)}" type="${type}"/>`);
    return out;
}

// A paged acquisition feed of shelf items.
function acquisition(url, { id, title, href, items, ctx, subtitle }) {
    const pages = Math.max(1, Math.ceil(items.length / PAGE));
    const page = Math.min(pages, Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1));
    const slice = items.slice((page - 1) * PAGE, page * PAGE);
    const self = page > 1 ? href + (href.includes('?') ? '&' : '?') + 'page=' + page : href;
    return feedXml({
        id, title, self, kind: 'acquisition', subtitle, total: items.length,
        updated: items.reduce((t, i) => Math.max(t, i.addedAt || 0), 0),
        links: [...pageLinks(href, page, pages, ACQ), `<opensearch:itemsPerPage>${PAGE}</opensearch:itemsPerPage>`, `<opensearch:startIndex>${(page - 1) * PAGE + 1}</opensearch:startIndex>`],
        entries: slice.map(i => entryXml(i, ctx.fileFor(i), ctx.saving)),
    });
}

// Every word must appear somewhere in the title, author, series or narrator, ignoring case and accents.
export function matches(i, q) {
    const words = fold(q).split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const hay = fold([i.title, i.author, i.series, i.narrator, i.originalName].filter(Boolean).join(' '));
    return words.every(w => hay.includes(w));
}

const searchDescription = base => `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
<ShortName>RaveBSD</ShortName>
<Description>Search the RaveBSD shelf by title, author, series or narrator</Description>
<InputEncoding>UTF-8</InputEncoding>
<OutputEncoding>UTF-8</OutputEncoding>
<Url type="${ACQ}" template="${xml(base)}/opds/search?q={searchTerms}"/>
</OpenSearchDescription>
`;

// The address the app used, for the one place that needs a full URL (the search template: some apps do not
// resolve a relative one). Host is only echoed back to the same app, so a made-up one only misleads that app.
function baseOf(req) {
    const proto = process.env.TRUST_PROXY === '1' && /^https?$/.test(String(req.headers['x-forwarded-proto'] || '')) ? req.headers['x-forwarded-proto'] : 'http';
    const host = String((process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-host']) || req.headers.host || 'localhost').split(',')[0].trim();
    return /^[a-z0-9.:[\]-]+$/i.test(host) ? `${proto}://${host}` : '';
}

// Feeds carry an ETag, so an app that cached a feed (KOReader does) gets a 304 when nothing changed.
function sendXml(req, res, type, body) {
    const etag = '"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20) + '"';
    const headers = { 'Content-Type': type, ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
    res.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(body) }).end(body);
}
const notFound = (res, msg) => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }).end(msg); };

// ctx: { listShelf(me), fileFor(item), getItem(id), canSee(me, item), saving } from server.js.
export function handleOpds(req, res, url, me, ctx) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    const p = url.pathname.replace(/\/+$/, '') || '/opds';
    // Only books that are there to fetch: not removed, not moved away by another app.
    const shelf = () => ctx.listShelf(me).filter(i => !i.removedAt && !i.moved && ctx.fileFor(i))
        .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const c = { ...ctx, saving: ctx.saving !== false };
    let m;

    if (p === '/opds') {
        const items = shelf(), latest = items.length ? items[0].addedAt : 0;
        const ebooks = items.filter(i => i.kind !== 'audiobook').length, audio = items.length - ebooks;
        const authors = new Set(items.map(authorKey)).size;
        const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
        const entries = [
            navEntry('urn:ravebsd:new', 'Recently added', '/opds/new', ACQ, 'The newest books on the shelf first', latest, 'http://opds-spec.org/sort/new'),
            navEntry('urn:ravebsd:ebooks', 'eBooks', '/opds/ebooks', ACQ, n(ebooks, 'book', 'books'), latest),
            ...(audio ? [navEntry('urn:ravebsd:audiobooks', 'Audiobooks', '/opds/audiobooks', ACQ, n(audio, 'audiobook', 'audiobooks'), latest)] : []),
            navEntry('urn:ravebsd:authors', 'By author', '/opds/authors', NAV, n(authors, 'author', 'authors'), latest),
        ];
        return sendXml(req, res, NAV, feedXml({ id: 'urn:ravebsd:root', title: 'RaveBSD shelf', self: '/opds', kind: 'navigation', updated: latest, entries,
            subtitle: c.saving ? '' : 'Saving to devices is switched off in the admin panel, so books can be browsed here but not downloaded.' }));
    }
    if (p === '/opds/new') return sendXml(req, res, ACQ, acquisition(url, { id: 'urn:ravebsd:new', title: 'Recently added', href: '/opds/new', items: shelf(), ctx: c }));
    if (p === '/opds/ebooks') return sendXml(req, res, ACQ, acquisition(url, { id: 'urn:ravebsd:ebooks', title: 'eBooks', href: '/opds/ebooks', items: shelf().filter(i => i.kind !== 'audiobook'), ctx: c }));
    if (p === '/opds/audiobooks') return sendXml(req, res, ACQ, acquisition(url, { id: 'urn:ravebsd:audiobooks', title: 'Audiobooks', href: '/opds/audiobooks', items: shelf().filter(i => i.kind === 'audiobook'), ctx: c }));
    if (p === '/opds/authors') {
        const groups = new Map();
        for (const i of shelf()) {
            const k = authorKey(i), g = groups.get(k) || { key: k, name: authorName(i) || 'Unknown author', n: 0, at: 0 };
            g.n++; g.at = Math.max(g.at, i.addedAt || 0); groups.set(k, g);
        }
        const list = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'sv'));
        const pages = Math.max(1, Math.ceil(list.length / AUTHORS_PAGE));
        const page = Math.min(pages, Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1));
        const entries = list.slice((page - 1) * AUTHORS_PAGE, page * AUTHORS_PAGE).map(g => {
            const href = '/opds/author?key=' + encodeURIComponent(g.key);
            return navEntry('urn:ravebsd:author:' + encodeURIComponent(g.key), g.name, href, ACQ, `${g.n} ${g.n === 1 ? 'book' : 'books'}`, g.at);
        });
        return sendXml(req, res, NAV, feedXml({ id: 'urn:ravebsd:authors', title: 'By author', self: page > 1 ? '/opds/authors?page=' + page : '/opds/authors', kind: 'navigation',
            updated: list.reduce((t, g) => Math.max(t, g.at), 0), links: pageLinks('/opds/authors', page, pages, NAV), entries, total: list.length }));
    }
    if (p === '/opds/author') {
        // By the folded name the authors feed links with, so "Herbert, Frank" and "Frank Herbert" land together.
        const key = fold(url.searchParams.get('key') || '');
        const items = shelf().filter(i => authorKey(i) === key);
        const href = '/opds/author?key=' + encodeURIComponent(key);
        return sendXml(req, res, ACQ, acquisition(url, { id: 'urn:ravebsd:author:' + encodeURIComponent(key), title: (items[0] && authorName(items[0])) || 'Unknown author', href, items, ctx: c }));
    }
    if (p === '/opds/search.xml') return sendXml(req, res, OSD + '; charset=utf-8', searchDescription(baseOf(req)));
    if (p === '/opds/search') {
        const q = (url.searchParams.get('q') || '').slice(0, 200);
        const items = shelf().filter(i => matches(i, q));
        return sendXml(req, res, ACQ, acquisition(url, { id: 'urn:ravebsd:search:' + encodeURIComponent(q), title: q ? `Search: ${q}` : 'Search', href: '/opds/search?q=' + encodeURIComponent(q), items, ctx: c,
            subtitle: items.length ? '' : q ? 'Nothing on the shelf matches that.' : 'Type something to search for.' }));
    }
    if ((m = p.match(/^\/opds\/cover\/([a-f0-9]+)$/))) {
        const item = ctx.getItem(m[1]);
        const cover = item && ctx.canSee(me, item) ? coverFile(ctx.fileFor(item)) : null;
        if (!cover) return notFound(res, 'No cover for that book');
        res.writeHead(200, { 'Content-Type': cover.type, 'Content-Length': cover.size, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(cover.file).on('error', () => res.destroy()).pipe(res);
        return;
    }
    return notFound(res, 'There is no such page in the catalog');
}
