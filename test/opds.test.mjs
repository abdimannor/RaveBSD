// The OPDS catalog (src/opds.js): helpers in this process, then the feeds end to end on throwaway servers with a
// fake shelf in their own data folders. Every feed is checked to be well-formed XML, since one bad character
// makes a reading app drop the whole catalog.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-opds-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
process.env.DATA_DIR = path.join(root, 'unit');
const opds = await import('../src/opds.js');

// ── A small XML well-formedness check (no parser ships with Node) ────────────
// Tags nest and close, attributes are quoted and not repeated, every & starts an entity, there is one root, no
// character XML 1.0 forbids, and every prefix used is declared on the root.
function wellFormed(text, what) {
    assert.ok(!/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text), what + ': a character XML cannot hold');
    const entity = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;
    let body = text.replace(/^\uFEFF?<\?xml[^?]*\?>/, '');
    const stack = [], prefixes = new Set();
    let roots = 0, rootAttrs = '';
    for (const [tok] of body.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]*>|[^<]+/g)) {
        if (tok.startsWith('<!--') || tok.startsWith('<?') || tok.startsWith('<![CDATA[')) continue;
        if (!tok.startsWith('<')) {
            assert.ok(!entity.test(tok), `${what}: a bare & in text: ${tok.slice(0, 60)}`);
            if (!stack.length) assert.ok(!tok.trim(), `${what}: text outside the root element: ${tok.slice(0, 60)}`);
            continue;
        }
        const m = /^<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>$/.exec(tok);
        assert.ok(m, `${what}: not a valid tag: ${tok.slice(0, 80)}`);
        const [, close, name, attrs, selfClose] = m;
        if (name.includes(':')) prefixes.add(name.split(':')[0]);
        if (close) {
            assert.ok(!attrs && !selfClose, `${what}: a closing tag with attributes: ${tok}`);
            assert.equal(stack.pop(), name, `${what}: </${name}> closes the wrong element`);
            continue;
        }
        const seen = new Set();
        for (const [, an, , av] of attrs.matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(["'])([\s\S]*?)\2/g)) {
            assert.ok(!seen.has(an), `${what}: attribute ${an} twice in ${tok.slice(0, 80)}`);
            seen.add(an);
            assert.ok(!entity.test(av), `${what}: a bare & in an attribute: ${tok.slice(0, 80)}`);
            if (an.includes(':') && !an.startsWith('xmlns:')) prefixes.add(an.split(':')[0]);
        }
        if (!stack.length) { roots++; rootAttrs = attrs; }
        if (!selfClose) stack.push(name);
    }
    assert.equal(stack.length, 0, `${what}: unclosed <${stack.join('>, <')}>`);
    assert.equal(roots, 1, what + ': exactly one root element');
    for (const p of prefixes) if (p !== 'xml') assert.ok(new RegExp(`\\sxmlns:${p}=`).test(rootAttrs), `${what}: prefix ${p}: is not declared`);
    return text;
}
// The check itself catches what it should.
for (const bad of ['<a><b></a>', '<a>Tom & Jerry</a>', '<a x="1" x="2"/>', '<a/><b/>', '<a>\u0001</a>', '<dc:a/>', '<a href="?a=1&b=2"/>'])
    assert.throws(() => wellFormed(bad, 'sample'), assert.AssertionError, bad);
wellFormed('<?xml version="1.0"?>\n<a xmlns:dc="x"><dc:b c="&amp;"/>&lt;&#228;</a>\n', 'sample');
// Entries of a feed, each as { title, id, links: [{ rel, href, type, ... }] }, read with the same light touch.
const attrsOf = tag => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const entries = feed => [...feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    raw: e, title: unxml((/<title>([\s\S]*?)<\/title>/.exec(e) || [])[1] || ''), id: (/<id>([\s\S]*?)<\/id>/.exec(e) || [])[1],
    links: [...e.matchAll(/<link\b[^>]*>/g)].map(([t]) => attrsOf(t)),
}));
const feedLinks = feed => [...feed.replace(/<entry>[\s\S]*?<\/entry>/g, '').matchAll(/<link\b[^>]*>/g)].map(([t]) => attrsOf(t));

// ── Part 1: helpers ──────────────────────────────────────────────────────────
{
    assert.equal(opds.xml('Tom & Jerry <3 "quotes" \'n\''), 'Tom &amp; Jerry &lt;3 &quot;quotes&quot; &apos;n&apos;');
    assert.equal(opds.xml('bad\u0001\u000bchars\uFFFEhere'), 'badcharshere', 'characters XML cannot hold are dropped');
    assert.equal(opds.xml('Gösta Berlings saga 😀'), 'Gösta Berlings saga 😀', 'other text passes as it is');
    const types = { epub: 'application/epub+zip', pdf: 'application/pdf', mobi: 'application/x-mobipocket-ebook', azw3: 'application/vnd.amazon.mobi8-ebook',
        fb2: 'application/x-fictionbook+xml', cbz: 'application/vnd.comicbook+zip', txt: 'text/plain', m4b: 'audio/mp4', mp3: 'audio/mpeg' };
    for (const [f, t] of Object.entries(types)) assert.equal(opds.mimeOf(f), t, f);
    assert.equal(opds.mimeOf('.EPUB'), 'application/epub+zip', 'an extension with a dot, in capitals');
    assert.equal(opds.mimeOf('exe'), '', 'unknown formats have no type');
    const basic = s => opds.basicCredentials({ headers: { authorization: 'Basic ' + Buffer.from(s).toString('base64') } });
    assert.deepEqual(basic('kid:pass:word'), { username: 'kid', password: 'pass:word' }, 'a password may hold a colon');
    assert.deepEqual(basic('åsa:lösen'), { username: 'åsa', password: 'lösen' }, 'UTF-8 names');
    assert.equal(basic('nocolon'), null);
    assert.equal(opds.basicCredentials({ headers: { authorization: 'Bearer abc' } }), null);
    const book = { title: 'Gösta Berlings saga', author: 'Selma Lagerlöf', series: 'Klassiker' };
    assert.ok(opds.matches(book, 'lagerlof gosta'), 'accents and case are ignored, words in any order');
    assert.ok(opds.matches(book, 'klassiker'), 'series count');
    assert.ok(!opds.matches(book, 'lagerlof dune'), 'every word must match');
    assert.ok(!opds.matches(book, '  '), 'an empty search matches nothing');
    console.log('opds helpers: ok');
}

// ── Part 2: the catalog on a server ──────────────────────────────────────────
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const WEBP = Buffer.from('RIFF\0\0\0\0WEBPVP8 ');

// A shelf with one of each format, a few covers, a removed book and enough books to need a second page.
function fakeShelf(dir) {
    const books = path.join(dir, 'books'), audio = path.join(dir, 'audio'), items = [];
    let n = 0;
    const put = (base, rel, data, item) => {
        const p = path.join(base, rel);
        // No data: an audiobook folder.
        fs.mkdirSync(data == null ? p : path.dirname(p), { recursive: true });
        if (data != null) fs.writeFileSync(p, data);
        const id = (item.id || 'b' + String(++n).padStart(7, '0'));
        items.push({ kind: 'ebook', size: data ? data.length : 0, addedAt: 1.7e12 + n * 1000, savedAt: 0, removedAt: 0, ...item, id, path: p });
        return id;
    };
    const ids = {
        dune: put(books, 'Frank Herbert/Dune (1965).epub', 'epub!', { title: 'Dune & <Sons>', author: 'Frank Herbert', format: 'epub', year: 1965, language: 'English', isbn: '978-0-441-17271-9' }),
        messiah: put(books, 'Frank Herbert/Messiah.pdf', 'pdf!', { title: 'Dune Messiah', author: 'Herbert, Frank', format: 'pdf', language: 'klingon' }),
        gosta: put(books, 'Selma Lagerlöf/Gösta Berlings saga.mobi', 'mobi!', { title: 'Gösta Berlings saga', author: 'Selma Lagerlöf', format: 'mobi', language: 'swedish', isbn: '9789100000000' }),
        azw3: put(books, 'K/K.azw3', 'a', { title: 'Kindle Book', author: 'K', format: 'azw3' }),
        fb2: put(books, 'F/F.fb2', 'f', { title: 'Fiction Book\u0001', author: 'F', format: 'fb2' }),
        cbz: put(books, 'C/C.cbz', 'c', { title: 'Comic', author: 'C', format: 'cbz' }),
        txt: put(books, 'T/T.txt', 't', { title: 'Plain', author: 'T', format: 'txt' }),
        gone: put(books, 'G/Gone.epub', 'g', { title: 'Removed Book', author: 'G', format: 'epub', removedAt: 1 }),
        m4b: put(audio, 'Narrator/One File/One File.m4b', 'm4b!', { kind: 'audiobook', title: 'One File', author: 'Audio Author', format: 'm4b', narrator: 'Reader Person' }),
        tracks: put(audio, 'Audio Author/Tracks', null, { kind: 'audiobook', title: 'Tracks', author: 'Audio Author', format: 'mp3' }),
        fakeJpg: put(audio, 'Audio Author/Webp Cover', null, { kind: 'audiobook', title: 'Webp Cover', author: 'Audio Author', format: 'mp3' }),
    };
    fs.writeFileSync(path.join(books, 'Frank Herbert/Dune (1965).jpg'), JPEG);
    fs.writeFileSync(path.join(audio, 'Audio Author/Tracks/01.mp3'), 'mp3 one');
    fs.writeFileSync(path.join(audio, 'Audio Author/Tracks/cover.png'), PNG);
    fs.writeFileSync(path.join(audio, 'Audio Author/Webp Cover/01.mp3'), 'mp3');
    fs.writeFileSync(path.join(audio, 'Audio Author/Webp Cover/cover.jpg'), WEBP);
    // Enough plain books for a second page of "Recently added".
    for (let i = 0; i < 50; i++) put(books, `Many/Book ${i}.epub`, 'e', { title: 'Filler ' + i, author: 'Many Writer', format: 'epub' });
    fs.writeFileSync(path.join(dir, 'shelf.json'), JSON.stringify({ items, jobs: [] }));
    return ids;
}

async function start(name, mode, { admin = true, env: extra = {} } = {}) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const ids = fakeShelf(dir);
    const port = 20000 + Math.floor(Math.random() * 2000);
    const env = { ...process.env, DATA_DIR: dir, BOOKS_DIR: path.join(dir, 'books'), AUDIOBOOKS_DIR: path.join(dir, 'audio'), PORT: String(port), ZLIB_EMAIL: '', ZLIB_PASSWORD: '', PUBLIC_INSTANCE: '', TRUST_PROXY: '', API_KEY: '', USER_AGENT_MODE: '', ...extra };
    const proc = spawn(process.execPath, ['src/server.js'], { env, stdio: 'ignore' });
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/health')).ok) break; } catch (e) { /* not up */ } await sleep(100); }
    // user: [name, password] for Basic; cookie for a session; anything else goes in headers.
    const get = async (p, { user, cookie, headers = {}, method = 'GET' } = {}) => {
        const h = { ...headers };
        if (user) h.Authorization = 'Basic ' + Buffer.from(user.join(':')).toString('base64');
        if (cookie) h.Cookie = cookie;
        const res = await fetch(base + p, { method, headers: h, redirect: 'manual' });
        return { status: res.status, headers: res.headers, text: await res.text() };
    };
    const post = async (p, body, cookie) => {
        const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
        return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], json: await res.json().catch(() => null) };
    };
    const setup = await post('/api/setup', { mode, ...(admin ? { admin: { username: 'boss', password: 'secret123' } } : {}), shelves: {}, qbit: { enabled: false } });
    assert.equal(setup.status, 200, name + ' setup');
    return { proc, get, post, base, port, ids, admin: setup.cookie };
}

const BOSS = ['boss', 'secret123'], KID = ['kid', 'password1'];
const NAV = 'application/atom+xml;profile=opds-catalog;kind=navigation', ACQ = 'application/atom+xml;profile=opds-catalog;kind=acquisition';

// Friends and family mode: the whole catalog, signed in with Basic.
{
    const s = await start('family', 'family');
    try {
        assert.equal((await s.post('/api/users', { username: 'kid', password: 'password1' }, s.admin)).status, 200);
        // Not signed in: a Basic challenge, which is what makes KOReader and Thorium ask for the password.
        const none = await s.get('/opds');
        assert.equal(none.status, 401);
        assert.match(none.headers.get('www-authenticate') || '', /^Basic realm="RaveBSD"/);
        assert.match(none.headers.get('content-type'), /^text\/plain/, 'Thorium only shows its sign-in form for a non-XML answer');
        assert.equal((await s.get('/opds', { user: ['boss', 'wrong'] })).status, 401, 'a wrong password');
        assert.equal((await s.get('/opds', { user: ['nobody', 'secret123'] })).status, 401, 'an unknown name');
        // Basic is for the catalog and the files only: elsewhere it is not a way in.
        assert.equal((await s.get('/api/settings', { user: BOSS })).status, 401, 'Basic does not open the app API');
        assert.equal((await s.get('/api/libraries', { user: BOSS })).status, 401, 'nor admin routes');
        assert.equal((await s.get('/api/shelf', { user: KID })).status, 401);

        // Root: a navigation feed with the sections, search and no self-pointing "up".
        const rootFeed = await s.get('/opds', { user: KID });
        assert.equal(rootFeed.status, 200);
        assert.equal(rootFeed.headers.get('content-type'), NAV);
        wellFormed(rootFeed.text, '/opds');
        const sections = Object.fromEntries(entries(rootFeed.text).map(e => [e.title, e.links[0]]));
        assert.deepEqual(Object.keys(sections), ['Recently added', 'eBooks', 'Audiobooks', 'By author']);
        assert.equal(sections['Recently added'].rel, 'http://opds-spec.org/sort/new');
        assert.equal(sections['By author'].type, NAV);
        const rl = feedLinks(rootFeed.text);
        assert.ok(rl.some(l => l.rel === 'search' && l.type === 'application/opensearchdescription+xml' && l.href === '/opds/search.xml'));
        assert.ok(rl.some(l => l.rel === 'start' && l.href === '/opds'));
        assert.ok(!rl.some(l => l.rel === 'up'), 'the root has nothing above it');
        // A trailing slash is the same page.
        assert.equal((await s.get('/opds/', { user: KID })).status, 200);

        // Recently added: newest first, 50 a page, with next/previous.
        const p1 = await s.get('/opds/new', { user: KID });
        assert.equal(p1.headers.get('content-type'), ACQ);
        wellFormed(p1.text, '/opds/new');
        const e1 = entries(p1.text);
        assert.equal(e1.length, 50, 'a full first page');
        assert.equal(e1[0].title, 'Filler 49', 'newest first');
        assert.match(p1.text, /<opensearch:totalResults>60<\/opensearch:totalResults>/, '61 on the shelf, the removed one left out');
        const next = feedLinks(p1.text).find(l => l.rel === 'next');
        assert.equal(next && next.href, '/opds/new?page=2');
        assert.ok(!feedLinks(p1.text).some(l => l.rel === 'previous'));
        const p2 = await s.get(next.href, { user: KID });
        wellFormed(p2.text, '/opds/new?page=2');
        const e2 = entries(p2.text);
        assert.equal(e2.length, 10);
        assert.equal(feedLinks(p2.text).find(l => l.rel === 'previous').href, '/opds/new?page=1');
        assert.equal(feedLinks(p2.text).find(l => l.rel === 'self').href, '/opds/new?page=2');
        assert.ok(!feedLinks(p2.text).some(l => l.rel === 'next'), 'no next on the last page');
        assert.equal(entries((await s.get('/opds/new?page=99', { user: KID })).text).length, 10, 'a page past the end shows the last');
        const all = Object.fromEntries([...e1, ...e2].map(e => [e.id.replace('urn:ravebsd:', ''), e]));
        assert.ok(!all[s.ids.gone], 'a removed book is not listed');

        // Each format with the type reading apps know it by, pointing at /files/<id>.
        const acq = id => all[id].links.find(l => l.rel === 'http://opds-spec.org/acquisition');
        const want = { dune: 'application/epub+zip', messiah: 'application/pdf', gosta: 'application/x-mobipocket-ebook', azw3: 'application/vnd.amazon.mobi8-ebook',
            fb2: 'application/x-fictionbook+xml', cbz: 'application/vnd.comicbook+zip', txt: 'text/plain', m4b: 'audio/mp4', tracks: 'application/zip' };
        for (const [k, t] of Object.entries(want)) {
            assert.equal(acq(s.ids[k]).type, t, k);
            assert.equal(acq(s.ids[k]).href, '/files/' + s.ids[k], k);
        }
        assert.equal(acq(s.ids.dune).length, '5', 'the size, for the download dialog');
        // Escaping, and characters XML cannot hold dropped.
        assert.equal(all[s.ids.dune].title, 'Dune & <Sons>');
        assert.match(all[s.ids.dune].raw, /<title>Dune &amp; &lt;Sons&gt;<\/title>/);
        assert.equal(all[s.ids.fb2].title, 'Fiction Book');
        // Language as a code and the ISBN as a URN; a language that is no code is left out.
        assert.match(all[s.ids.dune].raw, /<dc:language>en<\/dc:language>/);
        assert.match(all[s.ids.dune].raw, /<dc:identifier>urn:isbn:9780441172719<\/dc:identifier>/);
        assert.match(all[s.ids.gosta].raw, /<dc:language>sv<\/dc:language>/);
        assert.ok(!/dc:language/.test(all[s.ids.messiah].raw), 'klingon is not a language code here');
        assert.ok(!/dc:identifier/.test(all[s.ids.gosta].raw), 'an ISBN with a wrong check digit is left out');

        // Covers: only a JPEG or PNG already on the shelf, by its bytes.
        const img = id => all[id].links.find(l => l.rel === 'http://opds-spec.org/image');
        assert.equal(img(s.ids.dune).type, 'image/jpeg', 'an image named like the book');
        assert.ok(all[s.ids.dune].links.some(l => l.rel === 'http://opds-spec.org/image/thumbnail'));
        assert.equal(img(s.ids.tracks).type, 'image/png', 'cover.png in an audiobook folder');
        assert.ok(!img(s.ids.fakeJpg), 'a WebP saved as cover.jpg is left out');
        assert.ok(!img(s.ids.gosta), 'no cover file, no cover link');
        const cover = await s.get(img(s.ids.dune).href, { user: KID });
        assert.equal(cover.status, 200);
        assert.equal(cover.headers.get('content-type'), 'image/jpeg');
        assert.equal((await s.get('/opds/cover/' + s.ids.gosta, { user: KID })).status, 404);
        assert.equal((await s.get('/opds/cover/' + s.ids.dune)).status, 401, 'covers need a sign-in too');

        // eBooks and Audiobooks split the shelf.
        const eb = await s.get('/opds/ebooks?page=2', { user: KID });
        wellFormed(eb.text, '/opds/ebooks');
        assert.match(eb.text, /<opensearch:totalResults>57<\/opensearch:totalResults>/);
        const ab = await s.get('/opds/audiobooks', { user: KID });
        wellFormed(ab.text, '/opds/audiobooks');
        assert.deepEqual(entries(ab.text).map(e => e.title).sort(), ['One File', 'Tracks', 'Webp Cover']);

        // By author: "Herbert, Frank" and "Frank Herbert" are one author.
        const au = await s.get('/opds/authors', { user: KID });
        assert.equal(au.headers.get('content-type'), NAV);
        wellFormed(au.text, '/opds/authors');
        const herbert = entries(au.text).find(e => e.title === 'Frank Herbert');
        assert.match(herbert.raw, /2 books/);
        const hb = await s.get(unxml(herbert.links[0].href), { user: KID });
        wellFormed(hb.text, 'one author');
        assert.deepEqual(entries(hb.text).map(e => e.title).sort(), ['Dune & <Sons>', 'Dune Messiah']);
        assert.ok(entries(au.text).some(e => e.title === 'Selma Lagerlöf'));

        // Search: the OpenSearch description, then the results feed.
        const osd = await s.get('/opds/search.xml', { user: KID });
        assert.match(osd.headers.get('content-type'), /^application\/opensearchdescription\+xml/);
        wellFormed(osd.text, 'search.xml');
        const url = attrsOf(/<Url\b[^>]*>/.exec(osd.text)[0]);
        assert.equal(url.type, ACQ);
        assert.equal(unxml(url.template), s.base + '/opds/search?q={searchTerms}', 'a full address, for apps that do not resolve relative ones');
        const found = await s.get('/opds/search?q=' + encodeURIComponent('lagerlof gosta'), { user: KID });
        wellFormed(found.text, 'search');
        assert.deepEqual(entries(found.text).map(e => e.title), ['Gösta Berlings saga']);
        assert.deepEqual(entries((await s.get('/opds/search?q=reader+person', { user: KID })).text).map(e => e.title), ['One File'], 'narrators count');
        const nothing = await s.get('/opds/search?q=%26%3C%3E', { user: KID });
        wellFormed(nothing.text, 'search with markup');
        assert.equal(entries(nothing.text).length, 0);
        assert.equal((await s.get('/opds/nope', { user: KID })).status, 404);

        // Feeds carry an ETag, so a cached feed costs a 304.
        const tag = rootFeed.headers.get('etag');
        assert.ok(tag);
        assert.equal((await s.get('/opds', { user: KID, headers: { 'If-None-Match': tag } })).status, 304);

        // The files themselves, with Basic, typed by format. HEAD (KOReader's "server file names") is not a save.
        const head = await s.get('/files/' + s.ids.dune, { user: KID, method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('content-type'), 'application/epub+zip');
        assert.match(head.headers.get('content-disposition'), /filename="Dune \(1965\)\.epub"/);
        assert.equal((await s.get('/files/' + s.ids.dune, { user: KID, method: 'HEAD', headers: { Range: 'bytes=0-1' } })).status, 206);
        const savedAt = async () => (await (await fetch(s.base + '/api/shelf', { headers: { Cookie: s.admin } })).json()).items.find(i => i.id === s.ids.dune).savedAt;
        assert.equal(await savedAt(), 0, 'HEAD does not count as saved');
        const file = await s.get('/files/' + s.ids.dune, { user: KID });
        assert.equal(file.status, 200);
        assert.equal(file.text, 'epub!');
        assert.ok(await savedAt() > 0, 'a download does');
        assert.equal((await s.get('/files/' + s.ids.dune, { user: ['kid', 'nope'] })).status, 401, 'a wrong password on a file');
        // The session cookie still works, as the page and a browser use it.
        assert.equal((await s.get('/opds', { cookie: s.admin })).status, 200);

        // A new password ends the remembered one at once.
        const kid = (await (await fetch(s.base + '/api/settings', { headers: { Cookie: s.admin } })).json()).access.users.find(u => u.username === 'kid');
        assert.equal((await s.post(`/api/users/${kid.id}/password`, { password: 'password2' }, s.admin)).status, 200);
        assert.equal((await s.get('/opds', { user: KID })).status, 401, 'the old password stops working');
        assert.equal((await s.get('/opds', { user: ['kid', 'password2'] })).status, 200);
        // "Sign out everywhere" ends sessions, not a password: an app that holds the password carries on.
        assert.equal((await s.post('/api/sessions/end', {}, s.admin)).status, 200);
        assert.equal((await s.get('/opds', { user: ['kid', 'password2'] })).status, 200);
        s.admin = (await s.post('/api/login', { username: 'boss', password: 'secret123' })).cookie;
        // A remembered sign-in still follows the mode: outside friends and family a user account is no account.
        assert.equal((await s.post('/api/mode', { mode: 'private' }, s.admin)).status, 200);
        assert.equal((await s.get('/opds', { user: ['kid', 'password2'] })).status, 403, 'not in private mode');
        assert.equal((await s.post('/api/mode', { mode: 'family' }, s.admin)).status, 200);
        assert.equal((await s.get('/opds', { user: ['kid', 'password2'] })).status, 200);
        // A removed account ends it at once.
        const del = await fetch(`${s.base}/api/users/${kid.id}`, { method: 'DELETE', headers: { Cookie: s.admin, Origin: s.base } });
        assert.equal(del.status, 200);
        assert.equal((await s.get('/opds', { user: ['kid', 'password2'] })).status, 401, 'a removed account');

        // Saving switched off: the catalog still browses, with no download links, and says why.
        assert.equal((await s.post('/api/settings', { saving: { allow: false } }, s.admin)).status, 200);
        const off = await s.get('/opds/new', { user: BOSS });
        wellFormed(off.text, 'saving off');
        assert.ok(!/opds-spec\.org\/acquisition/.test(off.text), 'no download links');
        assert.match((await s.get('/opds', { user: BOSS })).text, /Saving to devices is switched off/);
        console.log('family catalog: ok');
    } finally { s.proc.kill(); }
}

// Public mode: visitors have no catalog (their shelf lives in a browser cookie); the admin signs in with Basic.
{
    const s = await start('public', 'public');
    try {
        const visit = await fetch(s.base + '/api/session');
        const visitor = (visit.headers.get('set-cookie') || '').split(';')[0];
        assert.equal((await s.get('/opds', { cookie: visitor })).status, 401, 'a visitor is asked to sign in');
        assert.equal((await s.get('/opds', { user: BOSS })).status, 200, 'the admin can');
        assert.equal((await s.post('/api/users', { username: 'kid', password: 'password1' }, s.admin)).status, 200);
        const kid = await s.get('/opds', { user: KID });
        assert.equal(kid.status, 403, 'a friends-and-family account is not an account in public mode');
        assert.match(kid.text, /friends and family mode/);
        assert.equal((await s.get('/files/' + s.ids.dune, { user: KID })).status, 403);
        console.log('public catalog: ok');
    } finally { s.proc.kill(); }
}

// Private mode without a password: open, but only to host names a person would use, like the rest.
{
    const http = await import('node:http');
    const s = await start('private', 'private', { admin: false });
    try {
        const asHost = (host, p) => new Promise(ok => http.get({ port: s.port, path: p, headers: { Host: host } }, r => { r.resume(); ok(r.statusCode); }));
        assert.equal(await asHost('localhost:' + s.port, '/opds'), 200);
        assert.equal(await asHost('192.168.1.20:' + s.port, '/opds/new'), 200, 'an e-reader on the home network');
        assert.equal(await asHost('evil.example', '/opds'), 403, 'a rebinding name is refused');
        assert.equal(await asHost('evil.example', '/files/' + s.ids.dune), 403);
        console.log('private catalog: ok');
    } finally { s.proc.kill(); }
}

// Too many wrong passwords: the same brake as the sign-in box.
{
    const s = await start('tries', 'family');
    try {
        const wrong = () => s.get('/opds', { user: ['boss', 'wrong'] }).then(r => r.status);
        for (let i = 0; i < 10; i++) assert.equal(await wrong(), 401);
        assert.equal(await wrong(), 429, 'the eleventh try waits');
        console.log('basic sign-in limit: ok');
    } finally { s.proc.kill(); }
}
fs.rmSync(root, { recursive: true, force: true });
