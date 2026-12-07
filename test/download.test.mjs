// Direct downloads in src/jobs.js against stand-in sites (fetch and DNS are replaced, so nothing leaves this
// machine): LibGen failover on expired keys and network errors, its placeholder page, the md5 fallback when the
// link lookup failed, Anna's member key (only for the owner, only to Anna's), cancelling, leftovers from a
// restart, and filing audiobooks and torrents.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-download-'));
process.env.DATA_DIR = root;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Every name looks public; the stand-in fetch below answers for every site.
dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];

// A half-saved file from before a restart.
const incoming = path.join(root, 'books', '.incoming');
fs.mkdirSync(incoming, { recursive: true });
fs.writeFileSync(path.join(incoming, 'old.part'), 'x');

const PLACEHOLDER = '<!DOCTYPE html>\n<html>\n<head>\n<title>Welcome to nginx!</title>\n</head>\n<body>\n<h1>Welcome to nginx!</h1>\n</body>\n</html>\n';
const FILE = 'B'.repeat(4000);
const asked = [];
let site = () => new Response('not found', { status: 404 });
globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    asked.push(url);
    if (init.signal && init.signal.aborted) throw init.signal.reason;
    const r = await site(new URL(url), init);
    if (r instanceof Error) throw r;
    return r;
};
const html = body => new Response(body, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
const file = (name = 'Book.epub') => new Response(FILE, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` } });
const adsPage = u => html(`<a href="get.php?md5=${u.searchParams.get('md5')}&key=K${u.hostname.replace(/\W/g, '')}">GET</a>`);

const { settings } = await import('../src/config.js');
const jobs = await import('../src/jobs.js');
const { registerResult, setCreds } = await import('../src/sources.js');
const { KEY_HOSTS } = await import('../src/annas.js');

assert.ok(!fs.existsSync(path.join(incoming, 'old.part')), 'leftovers from before a restart are removed');
console.log('leftover .part files go at startup: ok');

const admin = { role: 'admin' };
const finished = jobId => new Promise(ok => {
    const on = e => { if ((e.type === 'done' || e.type === 'failed') && (e.jobId === jobId || (e.job && e.job.id === jobId))) { jobs.events.off('event', on); ok(e); } };
    jobs.events.on('event', on);
});
const md5 = c => c.repeat(32);
const result = (c, extra = {}) => {
    const r = { title: 'Book ' + c, author: 'Writer', format: 'epub', source: 'Library Genesis', md5: md5(c).toUpperCase(), pageUrl: `https://libgen.li/ads.php?md5=${md5(c)}`, ...extra };
    registerResult(r, 'ebooks');
    return r;
};
async function download(r, me = admin) {
    const job = await jobs.startDownload(r.id, '', me);
    return finished(job.id);
}

// ── Pure parts ───────────────────────────────────────────────────────────────
assert.equal(jobs.isPlaceholder(PLACEHOLDER), true);
assert.equal(jobs.isPlaceholder('<title>Welcome to nginx!</title>' + 'x'.repeat(5000)), false, 'a real page that happens to say it is not the placeholder');
assert.equal(jobs.isPlaceholder('<title>Library Genesis</title>'), false);
const answer = (body, init, url) => { const r = new Response(body, init); Object.defineProperty(r, 'url', { value: url }); return r; };
assert.equal(await jobs.notTheFile(answer(FILE, { headers: { 'Content-Type': 'application/epub+zip' } }, 'https://cdn.example/x.epub')), '');
assert.equal(await jobs.notTheFile(answer(PLACEHOLDER, { headers: { 'Content-Type': 'text/html' } }, 'https://libgen.li/get.php')), 'placeholder');
assert.equal(await jobs.notTheFile(answer('<html>ads</html>', { headers: { 'Content-Type': 'text/html' } }, 'https://libgen.li/ads.php?md5=x')), 'expired');
assert.equal(await jobs.notTheFile(answer('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }, 'https://libgen.li/get.php')), 'page');
assert.equal(await jobs.notTheFile(answer('busy', { status: 503 }, 'https://libgen.li/get.php')), 'overloaded');
assert.equal(await jobs.notTheFile(answer('no', { status: 403 }, 'https://libgen.li/get.php')), 'refused');
assert.equal(await jobs.notTheFile(answer('no', { status: 404 }, 'https://libgen.li/get.php')), 'gone');
assert.equal(jobs.md5Failure(['network', 'placeholder'], ''), 'LibGen sends this network a placeholder page instead of the file.');
assert.match(jobs.md5Failure(['placeholder'], '', { hint: true }), /member key/);
assert.equal(jobs.md5Failure(['overloaded'], "Anna's Archive: no fast downloads left today"), "LibGen is overloaded right now. Try again in a few minutes. Anna's Archive: no fast downloads left today.");
assert.equal(jobs.md5Failure([], ''), 'Download failed.');
console.log('answers that are not the file are told apart: ok');

// ── LibGen fails over: an expired key, then a network error, then the file ──
let getCalls = 0;
site = u => {
    if (u.pathname === '/ads.php') return adsPage(u);
    if (u.pathname === '/get.php') {
        getCalls++;
        if (getCalls === 1) return new Response(null, { status: 302, headers: { Location: `/ads.php?md5=${u.searchParams.get('md5')}` } });
        if (getCalls === 2) return new TypeError('fetch failed');
        return file();
    }
    return new Response('', { status: 404 });
};
let e = await download(result('a'));
assert.equal(e.type, 'done', 'the third mirror delivered: ' + JSON.stringify(e.job && e.job.error));
const origins = asked.filter(u => /get\.php/.test(u)).map(u => new URL(u).origin);
assert.equal(origins.length, 3);
assert.equal(new Set(origins).size, 3, 'each try was another mirror: ' + origins);
console.log('LibGen fails over on an expired key and a network error: ok');

// ── Every mirror sends the placeholder, no key: a clear message, and the md5 still makes a download ──
asked.length = 0;
site = u => /libgen/.test(u.hostname) ? html(PLACEHOLDER) : new Response('', { status: 404 });
let r = result('b');
e = await download(r);
assert.equal(e.type, 'failed');
assert.match(e.job.error, /^LibGen sends this network a placeholder page instead of the file\. An Anna's Archive member key/);
assert.equal(jobs.decorateResult({ source: 'Library Genesis', md5: md5('c'), _resolved: true }).linkType, 'page', 'with LibGen failing and no key there is nothing to download from');
assert.equal(jobs.decorateResult({ source: 'Library Genesis', md5: md5('c') }).linkType, 'pending', 'unresolved results still ask /resolve');
console.log('LibGen placeholder: ok');

// ── With a member key: Anna's goes first while LibGen is failing, its next server when one fails ──
asked.length = 0;
const KEY = 'member-secret-123';
setCreds({ annas: { key: KEY } });
assert.equal(jobs.decorateResult({ source: "Anna's Archive", md5: md5('d'), _resolved: true }).linkType, 'direct', 'a key makes an md5 downloadable');
const md5Result = { source: "Anna's Archive", md5: md5('d'), _resolved: true };
assert.equal(jobs.liveMarks({ role: 'visitor', vid: 'v'.repeat(24) }, md5Result).linkType, 'page', 'but not for a visitor, whose downloads never use the key');
assert.equal(jobs.liveMarks({ role: 'admin' }, md5Result).linkType, 'direct');
assert.equal(jobs.liveMarks({ role: 'visitor' }, { source: 'Library Genesis', directUrl: 'https://libgen.li/get.php?md5=x' }).linkType, undefined, 'results with a link are left as they are');
site = (u) => {
    if (/libgen/.test(u.hostname)) return html(PLACEHOLDER);
    if (u.pathname === '/dyn/api/fast_download.json') {
        const n = u.searchParams.get('domain_index');
        return new Response(JSON.stringify({ download_url: `https://fast${n}.example.net/d/${u.searchParams.get('md5')}/Book.epub`, account_fast_download_info: { downloads_left: 20, downloads_per_day: 25, recently_downloaded_md5s: [] } }), { headers: { 'Content-Type': 'text/json' } });
    }
    if (u.hostname === 'fast0.example.net') return new Response('bad gateway', { status: 502 });
    if (u.hostname === 'fast1.example.net') return file('From Annas.epub');
    return new Response('', { status: 404 });
};
r = result('d', { source: "Anna's Archive", pageUrl: `https://annas-archive.gl/md5/${md5('d')}` });
e = await download(r);
assert.equal(e.type, 'done', JSON.stringify(e.job && e.job.error));
const withKey = asked.filter(u => u.includes(KEY));
assert.ok(withKey.length >= 2, 'the API was asked for two servers');
assert.ok(withKey.every(u => KEY_HOSTS.includes(new URL(u).hostname)), 'the key only went to Anna\'s own domains: ' + withKey);
const firstAnnas = asked.findIndex(u => u.includes('fast_download.json'));
assert.ok(!asked.slice(0, firstAnnas).some(u => /get\.php/.test(u)), 'LibGen was failing, so Anna\'s went first');
assert.ok(jobs.listShelf(admin).some(i => i.originalName === 'From Annas.epub'));
console.log('Anna\'s member key: ok');

// ── A visitor never spends the owner's key ──
asked.length = 0;
settings.access.mode = 'public';
r = result('e');
e = await download(r, { role: 'visitor', vid: 'v'.repeat(24), ip: '203.0.113.9' });
assert.equal(e.type, 'failed');
assert.ok(!asked.some(u => u.includes(KEY)), 'no API call with the key');
assert.match(e.job.error, /^LibGen sends this network a placeholder page instead of the file\.$/, 'and no hint about a key the visitor cannot add: ' + e.job.error);
settings.access.mode = 'private';
// A key Anna's refused offers no Download button while LibGen fails.
const { fastDownloadLink } = await import('../src/annas.js');
await fastDownloadLink(md5('f'), KEY, 0, { check: () => {}, fetcher: async () => new Response('{"error":"Invalid secret key"}', { status: 401 }) });
assert.equal(jobs.liveMarks({ role: 'admin' }, md5Result).linkType, 'page', 'a refused key cannot deliver');
setCreds({});
console.log('visitors never use the key: ok');

// ── Cancelling a download stops it and removes its temp file ──
let pulls = 0;
site = u => {
    if (u.hostname === 'archive.example.org') {
        const body = new ReadableStream({ pull: async c => { if (pulls++ < 3) c.enqueue(new TextEncoder().encode('C'.repeat(1000))); else await new Promise(() => {}); } });
        return new Response(body, { headers: { 'Content-Type': 'application/epub+zip' } });
    }
    return new Response('', { status: 404 });
};
r = { title: 'Slow', author: 'S', format: 'epub', source: 'Internet Archive', directUrl: 'https://archive.example.org/slow.epub' };
registerResult(r, 'ebooks');
const slow = await jobs.startDownload(r.id, '', admin);
for (let i = 0; i < 50 && !(jobs.listJobs(admin).find(j => j.id === slow.id) || {}).bytes; i++) await sleep(50);
assert.ok(fs.readdirSync(incoming).some(f => f.startsWith(slow.id)), 'the temp file is there while it downloads');
await jobs.cancel(slow.id, admin);
await sleep(200);
assert.ok(!jobs.listJobs(admin).some(j => j.id === slow.id));
assert.ok(!fs.existsSync(path.join(incoming, slow.id + '.part')), 'and gone once cancelled');
console.log('cancelling removes the temp file: ok');

// ── Filing audiobooks ──
const audioDir = settings.shelves.audioDir;
const tracks = (n, dir = fs.mkdtempSync(path.join(root, 'src-'))) => Array.from({ length: n }, (_, i) => { const f = path.join(dir, `part${i + 1}.mp3`); fs.writeFileSync(f, 'A'.repeat(300 + i)); return f; });
const abJob = (title, extra = {}) => ({ id: 'ab' + Math.random().toString(16).slice(2, 10), kind: 'audiobook', title, author: 'Frank Herbert', year: '', series: '', narrator: '', format: 'mp3', owners: [], owner: { type: 'admin' }, ...extra });
const ls = d => fs.readdirSync(d).sort();

// A template without {track}: one folder per book, tracks numbered in it (they all had one name before), and
// "Replace it" never empties the author's folder.
settings.shelves.audioTemplate = '{author}/{title}.{ext}';
settings.shelves.duplicate = 'replace';
fs.mkdirSync(path.join(audioDir, 'Frank Herbert'), { recursive: true });
fs.writeFileSync(path.join(audioDir, 'Frank Herbert', 'Other Book.m4b'), 'keep me');
await jobs.fileIt(abJob('Dune'), tracks(3));
assert.deepEqual(ls(path.join(audioDir, 'Frank Herbert', 'Dune')), ['01 - Dune.mp3', '02 - Dune.mp3', '03 - Dune.mp3']);
assert.ok(fs.existsSync(path.join(audioDir, 'Frank Herbert', 'Other Book.m4b')), 'the author\'s other book is untouched');
// The same book again replaces the copy on the shelf.
await jobs.fileIt(abJob('Dune'), tracks(2));
assert.deepEqual(ls(path.join(audioDir, 'Frank Herbert', 'Dune')), ['01 - Dune.mp3', '02 - Dune.mp3']);
assert.ok(!fs.existsSync(path.join(audioDir, 'Frank Herbert', 'Dune (2)')));
// A folder of that name that is not a book on the shelf is never replaced.
fs.mkdirSync(path.join(audioDir, 'Frank Herbert', 'Children'));
fs.writeFileSync(path.join(audioDir, 'Frank Herbert', 'Children', 'notes.txt'), 'mine');
await jobs.fileIt(abJob('Children'), tracks(2));
assert.ok(fs.existsSync(path.join(audioDir, 'Frank Herbert', 'Children', 'notes.txt')), 'the folder that was there is kept');
assert.deepEqual(ls(path.join(audioDir, 'Frank Herbert', 'Children (2)')), ['01 - Children.mp3', '02 - Children.mp3']);
console.log('audiobook templates without {track}, and Replace it: ok');

// One-file audiobooks under that template are named by it, not after the author's folder: two books by one
// author both stay ("Replace it" overwrote the first with the second when both were "Frank Herbert.m4b").
const oneFile = c => { const f = path.join(fs.mkdtempSync(path.join(root, 'one-')), 'x.m4b'); fs.writeFileSync(f, c.repeat(300)); return f; };
await jobs.fileIt(abJob('Chapterhouse', { format: 'm4b' }), [oneFile('C')]);
await jobs.fileIt(abJob('God Emperor', { format: 'm4b' }), [oneFile('G')]);
assert.ok(fs.existsSync(path.join(audioDir, 'Frank Herbert', 'Chapterhouse.m4b')));
assert.ok(fs.existsSync(path.join(audioDir, 'Frank Herbert', 'God Emperor.m4b')));
assert.ok(!fs.existsSync(path.join(audioDir, 'Frank Herbert.m4b')));
console.log('one-file audiobooks under a template without {track}: ok');

// "Tidy names" off is honoured for audiobook tracks and folders.
settings.shelves.audioTemplate = '{author}/{title}/{track} - {title}.{ext}';
settings.shelves.tidy = false;
await jobs.fileIt(abJob('Messiah [libgen]'), tracks(2));
assert.deepEqual(ls(path.join(audioDir, 'Frank Herbert', 'Messiah [libgen]')), ['01 - Messiah [libgen].mp3', '02 - Messiah [libgen].mp3']);
settings.shelves.tidy = true;
await jobs.fileIt(abJob('Heretics [libgen]'), tracks(2));
assert.deepEqual(ls(path.join(audioDir, 'Frank Herbert', 'Heretics')), ['01 - Heretics.mp3', '02 - Heretics.mp3']);
// And for an audiobook in one file.
settings.shelves.tidy = false;
await jobs.fileIt(abJob('Hunters [libgen]', { format: 'm4b' }), [oneFile('H')]);
assert.ok(fs.existsSync(path.join(audioDir, 'Frank Herbert', 'Hunters [libgen].m4b')), 'one file, tidy off: ' + ls(path.join(audioDir, 'Frank Herbert')));
settings.shelves.tidy = true;
console.log('tidy names for audiobooks: ok');

// A torrent's book is the biggest file of a book format, not the biggest file.
const tdir = fs.mkdtempSync(path.join(root, 'torrent-'));
fs.writeFileSync(path.join(tdir, 'Book.epub'), 'E'.repeat(500));
fs.writeFileSync(path.join(tdir, 'cover.jpg'), 'J'.repeat(5000));
await jobs.fileIt({ id: 'tor1', kind: 'ebook', title: 'Picked', author: 'P', year: '', format: '', owners: [], owner: { type: 'admin' } },
    [path.join(tdir, 'Book.epub'), path.join(tdir, 'cover.jpg')], { copy: true, srcRoot: tdir });
const picked = jobs.listShelf(admin).find(i => i.title === 'Picked');
assert.equal(picked.format, 'epub');
assert.equal(picked.size, 500);
console.log('torrent file pick follows the format filter: ok');

fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
