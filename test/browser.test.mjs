// The background browser (src/browser.js): spotting a check for people, when the idle timer may close the
// browser, and, when Chromium is installed, downloads against a throwaway local server: the private-address
// guard (redirects included), saving outside the one-job lane, progress, cancelling and stopping at a check.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-browser-'));
const b = await import('../src/browser.js');
b.setProfileDir(root);

// ── Pure checks ──────────────────────────────────────────────────────────────
assert.equal(b.challengeOf('<html><body>DiamWall check</body></html>'), 'DiamWall');
assert.equal(b.challengeOf('<title>DDoS-Guard</title>'), 'DDoS-Guard');
assert.equal(b.challengeOf('<script src="/.within.website/x/cmd/anubis/static/js/main.mjs"></script>'), 'Anubis');
assert.equal(b.challengeOf('<title>Just a moment...</title><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'), 'Cloudflare');
assert.equal(b.challengeOf('<title>Dune</title><z-bookcard></z-bookcard>'), '');
assert.equal(b.challengeOf(''), '');
assert.equal(b.challengeOf(null), '');
console.log('checks for people are recognised: ok');

assert.equal(b.idleShouldClose({ open: true, busy: 0, downloading: 0, verify: false }), true);
assert.equal(b.idleShouldClose({ open: true, busy: 1, downloading: 0, verify: false }), false, 'not under a running job');
assert.equal(b.idleShouldClose({ open: true, busy: 0, downloading: 1, verify: false }), false, 'not under a file being saved');
assert.equal(b.idleShouldClose({ open: true, busy: 0, downloading: 0, verify: true }), false, 'not under the Verify view');
assert.equal(b.idleShouldClose({ open: false, busy: 0, downloading: 0, verify: false }), false);
console.log('idle close waits for jobs, downloads and the Verify view: ok');

if (!(await b.browserAvailable())) {
    console.log('browser downloads: skipped (Chromium is not installed)');
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
}

// ── Downloads against a local server ─────────────────────────────────────────
const CHUNK = Buffer.alloc(64 * 1024, 'x');
const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/slow') {
        // 8 chunks, one every 300 ms: long enough to cancel or to run a search alongside.
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Slow Book.epub"', 'Content-Length': CHUNK.length * 8 });
        for (let i = 0; i < 8 && !res.destroyed; i++) { res.write(CHUNK); await new Promise(r => setTimeout(r, 300)); }
        return res.end();
    }
    if (u.pathname === '/file') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Book.pdf"' }); return res.end(CHUNK); }
    if (u.pathname === '/withad') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><head><title>Get</title></head><body><img src="http://tracker.test/x.png"><script>setTimeout(() => { location.href = "/file"; }, 400)</script></body></html>'); }
    if (u.pathname === '/redirect') { res.writeHead(302, { Location: `http://127.0.0.1:${port}/file` }); return res.end(); }
    if (u.pathname === '/challenge') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><head><title>Just a moment...</title></head><body><script src="https://challenges.cloudflare.com/x.js"></script></body></html>'); }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><head><title>Search</title></head><body>results</body></html>');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const local = `http://localhost:${port}`;
const allow = () => {};
const dest = n => path.join(root, n + '.part');

// The real guard refuses the server's own network.
let r = await b.browserDownload(`${local}/file`, dest('refused'));
assert.equal(r.ok, false);
assert.match(r.error, /private network/, 'a link to this machine is refused: ' + JSON.stringify(r));
assert.ok(!fs.existsSync(dest('refused')));
console.log('a link into the private network is refused: ok');

// A redirect to a refused address is caught too, not only the first request.
r = await b.browserDownload(`${local}/redirect`, dest('redirect'), { guard: url => { if (new URL(url).hostname === '127.0.0.1') throw new Error('private'); } });
assert.equal(r.ok, false);
assert.match(r.error || '', /private network/, 'the redirect is refused: ' + JSON.stringify(r));
console.log('a redirect into the private network is refused: ok');

// A refused image on the page (a tracker a Pi-hole sends to 0.0.0.0) is blocked, but the download goes on.
r = await b.browserDownload(`${local}/withad`, dest('withad'), { guard: url => { if (new URL(url).hostname === 'tracker.test') throw new Error('private'); } });
assert.equal(r.ok, true, 'a refused image does not fail the download: ' + JSON.stringify(r));
console.log('a refused image on the page does not stop the download: ok');

// A check for people comes back at once, named, with no waiting for it to clear.
let t0 = Date.now();
r = await b.browserDownload(`${local}/challenge`, dest('challenge'), { guard: allow });
assert.equal(r.ok, false);
assert.equal(r.challenge, 'Cloudflare');
assert.ok(Date.now() - t0 < 10e3, 'stopped at once, in ' + (Date.now() - t0) + ' ms');
console.log('a check for people stops the download at once: ok');

// The file is saved outside the one-job lane: a page load queued during the download finishes before it.
let progress = 0;
const saving = b.browserDownload(`${local}/slow`, dest('slow'), { guard: allow, onProgress: n => { progress = n; } }).then(x => ({ ...x, at: Date.now() }));
await new Promise(ok => setTimeout(ok, 900));
const html = await b.browserGet(`${local}/page`);
const pageAt = Date.now();
assert.match(html || '', /results/);
r = await saving;
assert.equal(r.ok, true, JSON.stringify(r));
assert.equal(r.name, 'Slow Book.epub');
assert.equal(r.bytes, CHUNK.length * 8);
assert.equal(fs.statSync(dest('slow')).size, CHUNK.length * 8);
assert.ok(pageAt < r.at, 'the page load did not wait for the download');
assert.ok(progress > 0, 'progress was reported');
console.log('saving runs outside the lane, with progress: ok');

// Cancelling stops the download and leaves no file behind.
const ctrl = new AbortController();
const cancelled = b.browserDownload(`${local}/slow`, dest('cancel'), { guard: allow, signal: ctrl.signal });
setTimeout(() => ctrl.abort(), 900);
r = await cancelled;
assert.equal(r.ok, false);
assert.equal(r.cancelled, true, JSON.stringify(r));
assert.ok(!fs.existsSync(dest('cancel')), 'the half-saved file is removed');
console.log('cancelling stops the download and removes the file: ok');

// A job whose caller has already given up never runs.
const gone = new AbortController(); gone.abort();
assert.equal(await b.browserGet(`${local}/page`, { signal: gone.signal }), null);
console.log('an abandoned job does not run: ok');

await b.restartBrowser();
server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
