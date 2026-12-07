// Anna's Archive's member API (src/annas.js) against a stand-in: links, the account's counts, each refusal, the
// key only ever going to Anna's own domains with no redirect followed, and keys kept out of messages.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-annas-'));
process.env.DATA_DIR = root;
const a = await import('../src/annas.js');
const md5 = 'bcc52ea84b5e02ea80e84c15cae167e0';
const KEY = 'secret-key-1';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'text/json' } });
const info = (left, recent = []) => ({ downloads_left: left, downloads_per_day: 25, downloads_done_today: 25 - left, recently_downloaded_md5s: recent });
// A stand-in Anna's: answers per host from a script, and remembers what it was asked.
function standIn(script) {
    const asked = [];
    const fetcher = async (url, init) => {
        const u = new URL(url);
        asked.push({ host: u.hostname, key: u.searchParams.get('key'), server: u.searchParams.get('domain_index'), redirect: init.redirect });
        const r = script(u);
        if (r instanceof Error) throw r;
        return r;
    };
    return { asked, fetcher };
}
const opts = extra => ({ check: () => {}, ...extra });

// A link, and the counts the answer carried.
let s = standIn(() => json(200, { download_url: 'https://fast1.example.net/d/abc/Book.epub', account_fast_download_info: info(24) }));
let r = await a.fastDownloadLink(md5.toUpperCase(), KEY, 0, opts({ fetcher: s.fetcher }));
assert.equal(r.url, 'https://fast1.example.net/d/abc/Book.epub');
assert.equal(s.asked.length, 1);
assert.equal(s.asked[0].host, 'annas-archive.gl', 'the preferred domain first');
assert.equal(s.asked[0].redirect, 'manual', 'a redirect is never followed with the key');
assert.equal(s.asked[0].key, KEY);
let q = a.annasQuota(KEY);
assert.deepEqual([q.configured, q.left, q.perDay, q.error], [true, 24, 25, '']);
assert.deepEqual(a.annasQuota(''), { configured: false });
console.log('a link and the account counts: ok');

// The key only ever goes to Anna's own domains: a mirror picked in settings counts only if it is one of them.
s = standIn(() => new Error('offline'));
r = await a.fastDownloadLink(md5, KEY, 0, opts({ fetcher: s.fetcher, preferred: 'https://annas-archive.li' }));
assert.deepEqual(s.asked.map(x => x.host), a.KEY_HOSTS, 'a retired domain never gets the key');
assert.equal(r.url, undefined);
assert.match(r.error, /Could not reach/);
assert.equal(r.stop, undefined, 'unreachable is worth another try later');
s = standIn(() => new Error('offline'));
await a.fastDownloadLink(md5, KEY, 0, opts({ fetcher: s.fetcher, preferred: 'https://annas-archive.pk/' }));
assert.equal(s.asked[0].host, 'annas-archive.pk', 'one of Anna\'s own domains picked in settings goes first');
console.log('the key only goes to Anna\'s own domains: ok');

// A mirror failing moves on to the next; a redirect counts as failing (it is not followed).
s = standIn(u => u.hostname === 'annas-archive.gl' ? new Response('', { status: 302, headers: { Location: 'https://elsewhere.example/' } })
    : u.hostname === 'annas-archive.pk' ? json(502, {}) : json(200, { download_url: 'https://fast2.example.net/x', account_fast_download_info: info(23) }));
r = await a.fastDownloadLink(md5, KEY, 1, opts({ fetcher: s.fetcher }));
assert.equal(r.url, 'https://fast2.example.net/x');
assert.deepEqual(s.asked.map(x => x.server), ['1', '1', '1'], 'the server number is passed on');
console.log('mirror failover: ok');

// No fast copy on that server: stop asking for this file.
s = standIn(() => json(400, { download_url: null, error: 'Invalid domain_index or path_index' }));
r = await a.fastDownloadLink(md5, KEY, 2, opts({ fetcher: s.fetcher }));
assert.equal(r.stop, 'file');
assert.match(r.error, /no fast copy/);
assert.equal(s.asked.length, 1, 'other mirrors are not asked the same question');
console.log('no fast copy: ok');

// No downloads left: blocked for a day, except for files already fetched today, which are free.
s = standIn(() => json(429, { download_url: null, error: 'No downloads left' }));
r = await a.fastDownloadLink('0'.repeat(32), KEY, 0, opts({ fetcher: s.fetcher }));
assert.equal(r.stop, 'quota');
assert.equal(a.annasQuota(KEY).left, 0);
assert.ok(a.annasQuota(KEY).blockedUntil > Date.now());
assert.equal(a.annasUsable(KEY, '1'.repeat(32)), false, 'a new file waits');
assert.equal(a.annasUsable(KEY, md5), true, 'a file fetched today is free');
console.log('no downloads left: ok');

// A refused key stops being used until it changes.
s = standIn(() => json(401, { download_url: null, error: 'Invalid secret key' }));
r = await a.fastDownloadLink(md5, KEY, 0, opts({ fetcher: s.fetcher }));
assert.equal(r.stop, 'key');
assert.equal(a.annasUsable(KEY, md5), false);
assert.match(a.annasQuota(KEY).error, /does not accept/);
assert.equal(a.annasUsable('another-key', md5), true, 'a new key starts afresh');
assert.equal(a.annasQuota('another-key').error, '');
s = standIn(() => json(403, { download_url: null, error: 'Not a member' }));
r = await a.fastDownloadLink(md5, 'another-key', 0, opts({ fetcher: s.fetcher }));
assert.equal(r.stop, 'key');
assert.match(r.error, /not a member/);
console.log('a refused key: ok');

// Counts survive a restart.
const saved = JSON.parse(fs.readFileSync(path.join(root, 'annas-quota.json'), 'utf8'));
assert.ok(saved.keyId && !JSON.stringify(saved).includes('another-key'), 'the file holds no key');
console.log('counts are saved without the key: ok');

// Keys never show in messages.
assert.equal(a.redact('GET https://annas-archive.gl/dyn/api/fast_download.json?md5=abc&key=s3cr3t&domain_index=0 failed'),
    'GET https://annas-archive.gl/dyn/api/fast_download.json?md5=abc&key=***&domain_index=0 failed');
assert.equal(a.redact('https://x.org/get.php?md5=abc&key=ABC123'), 'https://x.org/get.php?md5=abc&key=***');
assert.equal(a.redact('nothing secret'), 'nothing secret');
assert.equal(a.redact(undefined), '');
console.log('keys are redacted: ok');

// Bad input never reaches the network.
s = standIn(() => json(200, {}));
assert.equal((await a.fastDownloadLink('not-an-md5', KEY, 0, opts({ fetcher: s.fetcher }))).stop, 'file');
assert.equal((await a.fastDownloadLink(md5, '', 0, opts({ fetcher: s.fetcher }))).stop, 'key');
assert.equal(s.asked.length, 0);
console.log('bad input stays home: ok');

fs.rmSync(root, { recursive: true, force: true });
