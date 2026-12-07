// Optional background browser (Playwright, Chromium). One persistent profile in the data directory
// so a site's verification, once passed by the user (see Remote verification), is remembered for later
// searches. Fails soft everywhere: without Playwright/Chromium every function returns null/false.
//
// It is an honest automated browser: it reports its own user agent and automation flags, and it never waits for
// a site's check for people to clear by itself (that would be a machine passing it). When a page is such a check,
// it stops and says so, and a person passes it in the Verify view.
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { assertPublicUrl } from './netguard.js';

const IDLE_CLOSE_MS = 5 * 60 * 1000;

let profileDir = path.join(process.cwd(), 'data', 'browser-profile');
// Files the browser is downloading land here first (under random names), so a download's progress can be read.
const downloadsDir = () => path.join(path.dirname(profileDir), 'browser-downloads');
export const setProfileDir = d => { profileDir = path.join(d, 'browser-profile'); };

let ctx = null;        // headless context, kept open between searches and closed when idle
let idleTimer = null;
let chain = Promise.resolve(); // one browser job at a time: a profile can only be opened once
let busy = 0;          // queue jobs running
const downloads = new Set(); // AbortControllers of files being saved, outside the queue

const playwright = () => import('playwright').catch(() => null);
// page.content() waits for a navigation in progress, forever if the page never finishes loading.
const htmlOf = page => Promise.race([page.content().catch(() => ''), new Promise(ok => setTimeout(() => ok(''), 5000).unref())]);
const sleep = ms => new Promise(ok => setTimeout(ok, ms).unref());
const aborted = signal => new Promise(ok => { if (signal.aborted) ok(); else signal.addEventListener('abort', ok, { once: true }); });

// Pages that are a site's check for people rather than its content. Names the check, or ''.
const CHALLENGES = [
    [/DiamWall/, 'DiamWall'],
    [/ddg-captcha|<title>DDoS-Guard|\/\.well-known\/ddos-guard\//i, 'DDoS-Guard'],
    [/anubis_challenge|within\.website\/x\/cmd\/anubis|<title>Making sure you(?:'|&#39;|’)re not a bot/i, 'Anubis'],
    [/challenges\.cloudflare\.com|cf-chl-|cf_chl_opt|<title>Just a moment\.\.\.<\/title>/i, 'Cloudflare'],
];
export const challengeOf = html => (CHALLENGES.find(([re]) => re.test(html || '')) || [])[1] || '';

// The context closes after 5 idle minutes, but never under a running job, a file being saved (Playwright deletes
// a context's downloads when it closes) or the Verify view.
export const idleShouldClose = ({ open, busy, downloading, verify }) => !!open && !busy && !downloading && !verify;
function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
        if (idleShouldClose({ open: !!ctx, busy, downloading: downloads.size, verify: !!verify })) ctx.close().catch(() => {});
        else if (ctx) armIdle();
    }, IDLE_CLOSE_MS);
    idleTimer.unref();
}

// One job at a time. A job that hangs must not block every later one: after maxMs its signal aborts (the job
// closes its page) and the queue moves on with fallback. A job still waiting after waitMs is dropped unrun, as
// the search that wanted it has given up by then. signal: the caller gave up.
const queue = (fn, fallback = null, { maxMs = 60e3, waitMs = 45e3, signal } = {}) => {
    const queuedAt = Date.now();
    const run = async () => {
        if ((signal && signal.aborted) || Date.now() - queuedAt > waitMs) return fallback;
        const ctrl = new AbortController();
        const stop = () => ctrl.abort();
        if (signal) signal.addEventListener('abort', stop, { once: true });
        let timer;
        busy++;
        try {
            const late = new Promise(ok => { timer = setTimeout(() => { console.warn(`Background browser job took over ${Math.round(maxMs / 1000)} s, stopped`); ctrl.abort(); ok(fallback); }, maxMs); });
            return await Promise.race([fn(ctrl.signal), late, aborted(ctrl.signal).then(() => fallback)]);
        } finally {
            clearTimeout(timer); busy--;
            if (signal) signal.removeEventListener('abort', stop);
            armIdle();
        }
    };
    const p = chain.then(run, run); chain = p.catch(() => {}); return p;
};

// True when Playwright is installed AND its Chromium has been downloaded.
export const browserAvailable = async () => {
    const pw = await playwright();
    try { return !!pw && fs.existsSync(pw.chromium.executablePath()); } catch (e) { return false; }
};

// Downloads Chromium the first time it is missing, so a plain `npm start` install gets the full feature set
// without extra steps. Docker images already contain it, so this does nothing there. Safe to call at startup.
export async function ensureBrowser() {
    const pw = await playwright();
    if (!pw) return false;
    if (await browserAvailable()) return true;
    console.log('Setting up the background browser (one time, about 150 MB)...');
    try {
        // The CLI file is not an exported subpath, so find it next to package.json.
        const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
        await new Promise((done, fail) => spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' }).on('exit', done).on('error', fail));
    } catch (e) {
        console.warn('Could not set up the background browser automatically. Run: npx playwright install chromium');
    }
    return browserAvailable();
}

// Chromium runs sandboxed (a page it opens cannot reach the rest of the server). Some hosts block the kernel
// features the sandbox needs inside containers (user namespaces); there it runs unsandboxed rather than not at
// all, says so in the log, and the admin panel shows it under System.
let sandboxed = null; // null until the first launch
export const browserSandboxed = () => sandboxed;
const sandboxRefused = e => /sandbox|namespace|clone|Operation not permitted|setuid/i.test(String(e && e.message));
// channel 'chromium' is the full build that ensureBrowser installs and browserAvailable looks for. Its own user
// agent and automation flags are left as they are.
const launch = (pw, args, sandbox) => pw.chromium.launchPersistentContext(profileDir, {
    headless: true, channel: 'chromium', chromiumSandbox: sandbox, args, acceptDownloads: true, downloadsPath: downloadsDir(),
});
async function headlessContext() {
    if (!ctx) {
        const pw = await playwright();
        if (!pw) return null;
        // Half-saved files from an earlier run are of no use to anyone.
        await fsp.rm(downloadsDir(), { recursive: true, force: true }).catch(() => {});
        // A container's /dev/shm is small.
        const args = process.env.BROWSER_IN_CONTAINER ? ['--disable-dev-shm-usage'] : [];
        if (sandboxed !== false) {
            try { ctx = await launch(pw, args, true); sandboxed = true; }
            catch (e) {
                if (!sandboxRefused(e)) throw e;
                sandboxed = false;
                console.warn('The background browser cannot use its sandbox here, so it runs without it. In Docker, run the container with security_opt seccomp=seccomp-chromium.json (as compose.yaml does).');
            }
        }
        if (!ctx) ctx = await launch(pw, args, false);
        const mine = ctx;
        ctx.on('close', () => { if (ctx === mine) ctx = null; });
    }
    clearTimeout(idleTimer);
    return ctx;
}

// Loads a page and waits until isReady(html) is true (a client-side search has finished). Returns the HTML, or
// null if the browser is unavailable or the page never got ready. A check for people comes back at once, as it
// is, so the caller can say a person has to pass it.
export function browserGet(url, { isReady = () => true, timeoutMs = 20000, signal } = {}) {
    return queue(async stop => {
        let page;
        const close = () => { if (page) page.close().catch(() => {}); };
        stop.addEventListener('abort', close, { once: true });
        try {
            const c = await headlessContext();
            if (!c || stop.aborted) return null;
            page = await c.newPage();
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline && !stop.aborted) {
                const html = await htmlOf(page);
                if (challengeOf(html) || isReady(html)) return html;
                await sleep(500);
            }
            return null;
        } catch (e) { return null; } finally { stop.removeEventListener('abort', close); close(); }
    }, null, { signal });
}

// fetch() run inside a page on that site, so it carries the browser's cookies, including a bot check the user
// passed. Null when the page itself is a check (blocked(html) says so, or it is one RaveBSD knows). cookie:
// "a=1; b=2" to add.
let apiPage = null;
export function browserFetch(origin, path, init, blocked, cookie = '', { signal } = {}) {
    return queue(async stop => {
        const drop = () => { if (apiPage) apiPage.close().catch(() => {}); apiPage = null; };
        stop.addEventListener('abort', drop, { once: true });
        try {
            const c = await headlessContext();
            if (!c || stop.aborted) return null;
            if (!apiPage || apiPage.isClosed() || !apiPage.url().startsWith(origin)) {
                if (apiPage && !apiPage.isClosed()) await apiPage.close().catch(() => {});
                apiPage = await c.newPage();
                await apiPage.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
            }
            const html = await htmlOf(apiPage);
            if (blocked(html) || challengeOf(html)) { drop(); return null; }
            const jar = cookie.split(/;\s*/).map(kv => kv.split('=')).filter(([n, v]) => n && v);
            if (jar.length) await c.addCookies(jar.map(([name, value]) => ({ name, value, url: origin })));
            return await apiPage.evaluate(([u, i]) => fetch(u, { ...i, signal: AbortSignal.timeout(15000) }).then(async r => ({ status: r.status, text: await r.text() })), [path, init]);
        } catch (e) { return null; } finally { stop.removeEventListener('abort', drop); }
    }, null, { signal });
}

// Every request the page makes, redirects included, may only reach public addresses (netguard's rule), so a
// scraped link cannot point the server's browser at the owner's router. Playwright's page.route() is not asked
// about redirects, so this uses Chromium's own request interception. guard(url) throws to refuse.
// state.refused is only set for the page's own navigation and its redirects: an image or an ad frame that is
// refused (a tracker a Pi-hole answers with 0.0.0.0, say) is blocked quietly and must not fail the download.
// ponytail: Chromium looks the name up again itself (check-then-use, as in netguard), and frames running in
// their own process are not covered.
async function guardRequests(c, page, guard) {
    const verdicts = new Map(); // scheme and host -> Promise<boolean>
    const state = { refused: '' };
    const cdp = await c.newCDPSession(page);
    const top = await cdp.send('Page.getFrameTree').then(t => t.frameTree.frame.id, () => '');
    cdp.on('Fetch.requestPaused', async e => {
        let ok = false;
        try {
            const u = new URL(e.request.url);
            if (/^(blob|data):$/.test(u.protocol)) ok = true;
            else {
                const k = u.protocol + u.host;
                if (!verdicts.has(k)) verdicts.set(k, Promise.resolve().then(() => guard(u.href)).then(() => true, () => false));
                ok = await verdicts.get(k);
            }
        } catch (err) { ok = false; }
        if (!ok && !state.refused && e.resourceType === 'Document' && (!top || e.frameId === top)) state.refused = e.request.url;
        cdp.send(ok ? 'Fetch.continueRequest' : 'Fetch.failRequest', ok ? { requestId: e.requestId } : { requestId: e.requestId, errorReason: 'AccessDenied' }).catch(() => {});
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    return state;
}

// The browser's file for a download that just started: the one in its downloads folder that was not there before.
const listDownloads = () => { try { return fs.readdirSync(downloadsDir()); } catch (e) { return []; } };
function sizeOfNew(before) {
    const fresh = listDownloads().filter(f => !before.includes(f) && !before.includes(f.replace(/\.crdownload$/, '')));
    let n = 0;
    for (const f of fresh) { try { n = Math.max(n, fs.statSync(path.join(downloadsDir(), f)).size); } catch (e) { /* renamed just now */ } }
    return n;
}

// Downloads a file the way a person's browser would: a real navigation in the background browser, which carries
// its cookies, including a bot check the user passed by hand (Admin panel > Libraries). For links that loop on
// such a check when fetched directly (Z-Library's guest /dl/ links). Saves to dest and answers
// { ok: true, name, bytes }, or { ok: false, html, challenge?, error? } when no file came (a check for people,
// a login form, the guest limit), or null when the browser is unavailable.
// Starting the download holds the browser's one lane for at most a minute; the file is then saved outside it, so
// searches carry on. signal cancels (the half-saved file is removed); onProgress(bytes) while it saves; a save
// that grows by nothing for stallMs stops. guard is netguard's private-address check (tests replace it).
export async function browserDownload(url, dest, { signal, onProgress, stallMs = 120e3, guard = assertPublicUrl } = {}) {
    if (signal && signal.aborted) return { ok: false, html: '', error: 'Cancelled', cancelled: true };
    const started = await queue(async stop => {
        let page, keep = false;
        const close = () => { if (page && !keep) page.close().catch(() => {}); };
        stop.addEventListener('abort', close, { once: true });
        try {
            const c = await headlessContext();
            if (!c || stop.aborted) return null;
            page = await c.newPage();
            const guarded = await guardRequests(c, page, guard);
            const before = listDownloads();
            const dl = page.waitForEvent('download', { timeout: 45e3 }).catch(() => null);
            // A download aborts the navigation ("Download is starting"), so goto failing is expected here.
            const nav = page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30e3 }).then(() => 'page', () => 'aborted');
            let file = await Promise.race([dl, nav]);
            if (file === 'page') {
                const html = await htmlOf(page);
                // A check for people: stop now. Waiting for it to wave the browser through would be a machine passing it.
                const challenge = challengeOf(html);
                if (challenge) return { ok: false, html, challenge };
                // An ordinary page that starts its download by script or a refresh gets a few seconds.
                file = await Promise.race([dl, sleep(5000).then(() => null)]);
            } else if (file === 'aborted' && !guarded.refused) file = await Promise.race([dl, sleep(5000).then(() => null)]);
            if (guarded.refused) {
                if (file && file.cancel) await file.cancel().catch(() => {});
                return { ok: false, html: '', error: 'That link points inside a private network' };
            }
            if (!file) return { ok: false, html: await htmlOf(page) };
            if (stop.aborted) { await file.cancel().catch(() => {}); return null; }
            keep = true;
            return { file, page, before };
        } catch (e) { return { ok: false, html: '', error: String(e.message).split('\n')[0] }; }
        finally { stop.removeEventListener('abort', close); close(); }
    }, { ok: false, html: '', error: 'The site did not start the download within a minute' }, { waitMs: Infinity, signal });
    if (!started || !started.file) return started && { ...started, ...(signal && signal.aborted ? { cancelled: true, error: 'Cancelled' } : {}) };

    // Saving, outside the queue. Counted in downloads, so the idle timer and a restart know it is running.
    const { file, page, before } = started;
    const ctrl = new AbortController();
    const stopIt = () => ctrl.abort(signal.reason || new Error('Cancelled'));
    if (signal) signal.addEventListener('abort', stopIt, { once: true });
    downloads.add(ctrl);
    let poll = null;
    try {
        let last = 0, lastAt = Date.now();
        poll = setInterval(() => {
            const n = sizeOfNew(before);
            if (n > last) { last = n; lastAt = Date.now(); if (onProgress) onProgress(n); }
            else if (Date.now() - lastAt > stallMs) ctrl.abort(new Error('The site stopped sending'));
        }, 1000);
        poll.unref();
        const saving = file.saveAs(dest);
        const outcome = await Promise.race([saving.then(() => 'saved', e => e), aborted(ctrl.signal).then(() => 'stopped')]);
        if (outcome === 'stopped') {
            await file.cancel().catch(() => {});
            await saving.catch(() => {});
            await fsp.rm(dest, { force: true });
            const why = ctrl.signal.reason;
            return { ok: false, html: '', cancelled: !!(signal && signal.aborted), error: (why && why.message) || 'Cancelled' };
        }
        const failure = outcome instanceof Error ? outcome.message : await file.failure();
        if (failure) { await fsp.rm(dest, { force: true }); return { ok: false, html: '', error: String(failure).split('\n')[0] }; }
        return { ok: true, name: file.suggestedFilename(), bytes: fs.statSync(dest).size };
    } catch (e) {
        await fsp.rm(dest, { force: true }).catch(() => {});
        return { ok: false, html: '', error: String(e.message).split('\n')[0] };
    } finally {
        clearInterval(poll);
        downloads.delete(ctrl);
        if (signal) signal.removeEventListener('abort', stopIt);
        await page.close().catch(() => {});
        armIdle();
    }
}

// ── Remote verification ─────────────────────────────────────────────────────
// The browser runs on the server, so the user may be on another device. This exposes one page of it as
// screenshots plus click/type/scroll input (no address bar), so a person can pass a site's check
// themselves from any device. Navigation is limited to the starting host.
export const VIEWPORT = { width: 1000, height: 860 };
const VERIFY_MAX_MS = 10 * 60 * 1000;
let verify = null; // { page, timer }
export const verifyWindowOpen = () => !!verify;

// phone: the person is on a phone, so the page is laid out for one. Either way it renders at twice the pixels,
// so the zoomed-in picture of the check stays sharp.
export function startVerification(url, { phone = false } = {}) {
    return queue(async () => {
        if (verify) return { ok: true };
        try {
            const c = await headlessContext();
            if (!c) return { ok: false, reason: 'Playwright/Chromium is not installed.' };
            const host = new URL(url).hostname;
            const page = await c.newPage();
            const size = phone ? { width: 420, height: 760 } : VIEWPORT;
            await page.setViewportSize(size);
            try {
                const cdp = await c.newCDPSession(page);
                await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 2, mobile: phone });
            } catch (e) { /* fine at 1x */ }
            await page.route('**/*', route => {
                const r = route.request();
                if (r.isNavigationRequest() && r.frame() === page.mainFrame() && new URL(r.url()).hostname !== host) return route.abort();
                return route.continue();
            });
            // A check that opens a new window or tab gets it closed: the view only ever shows this one page.
            if (!c.popupGuard) { c.popupGuard = true; c.on('page', p => { if (verify && p !== verify.page) p.close().catch(() => {}); }); }
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            const stop = () => { if (verify && verify.page === page) { clearTimeout(verify.timer); verify = null; } page.close().catch(() => {}); };
            verify = { page, timer: setTimeout(stop, VERIFY_MAX_MS) };
            page.on('close', () => { if (verify && verify.page === page) { clearTimeout(verify.timer); verify = null; } });
            return { ok: true };
        } catch (e) { return { ok: false, reason: 'Could not start the browser: ' + String(e.message).split('\n')[0].slice(0, 120) }; }
    }, { ok: false, reason: 'The background browser is busy or stuck. Try again, or restart it in the admin panel, under System.' }, { waitMs: 90e3 });
}

// Current HTML of the verification page, so the caller can tell whether the check has been passed.
export async function verificationHtml() {
    if (!verify) return '';
    return htmlOf(verify.page);
}

// The part of the page worth looking at: the "I'm not a robot" box, or its challenge (picture, text box, button)
// once that opens inside the box's frame. DDoS-Guard (Anna's Archive) or DiamWall (Z-Library). Null means the whole page.
const CHECKS = [['#ddg-captcha iframe', ['#ddg-challenge', '.ddg-captcha']], ['iframe#verification', ['.dw-captcha-root']]];
async function checkArea(page) {
    try {
        let host = null, sels;
        for (const [h, inner] of CHECKS) { host = await page.$(h); if (host) { sels = inner; break; } }
        if (!host) return null;
        const outer = await host.boundingBox();
        const frame = await host.contentFrame();
        if (!outer || !frame) return null;
        const inner = await frame.evaluate(sels => {
            const shown = el => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0;
            const el = sels.map(q => document.querySelector(q)).find(shown);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        }, sels);
        if (!inner) return null;
        const vp = page.viewportSize(), pad = 20;
        const x = Math.max(0, outer.x + inner.x - pad), y = Math.max(0, outer.y + inner.y - pad);
        const width = Math.min(vp.width - x, inner.width + pad * 2), height = Math.min(vp.height - y, inner.height + pad * 2);
        return width > 40 && height > 30 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
    } catch (e) { return null; }
}

// A picture of the check (zoomed to it when it can be found) and where that picture sits on the page,
// so taps on it can be turned back into page positions.
export async function verificationFrame({ full = false } = {}) {
    if (!verify) return null;
    try {
        const page = verify.page, vp = page.viewportSize();
        const clip = full ? null : await checkArea(page);
        const img = await page.screenshot({ type: 'jpeg', quality: 70, ...(clip ? { clip } : {}) });
        return { img, area: clip || { x: 0, y: 0, width: vp.width, height: vp.height } };
    } catch (e) { return null; }
}

export async function verificationInput(ev) {
    if (!verify) return false;
    const { page } = verify, num = v => Math.max(0, Math.min(5000, Number(v) || 0));
    try {
        if (ev.type === 'click') { await page.mouse.move(num(ev.x), num(ev.y), { steps: 4 }); await page.mouse.click(num(ev.x), num(ev.y), { delay: 60 }); }
        else if (ev.type === 'move') await page.mouse.move(num(ev.x), num(ev.y));
        else if (ev.type === 'type') await page.keyboard.type(String(ev.text || '').slice(0, 200));
        else if (ev.type === 'key') await page.keyboard.press(String(ev.key || '').slice(0, 30));
        else if (ev.type === 'scroll') await page.mouse.wheel(0, Math.max(-2000, Math.min(2000, Number(ev.dy) || 0)));
        else return false;
        return true;
    } catch (e) { return false; }
}

// Reload: the check sometimes stalls or times out, and a fresh one is the only way on.
export async function reloadVerification() {
    if (!verify) return false;
    try { await verify.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); return true; } catch (e) { return false; }
}

export function stopVerification() {
    if (!verify) return;
    clearTimeout(verify.timer);
    const { page } = verify;
    verify = null;
    page.close().catch(() => {});
}

// Admin panel > System > Advanced > Background browser > Restart.
// Files being saved stop with a reason their jobs show.
export async function restartBrowser() {
    for (const d of downloads) d.abort(new Error('The background browser was restarted'));
    stopVerification();
    if (ctx) await ctx.close().catch(() => {});
    ctx = null;
    return browserAvailable();
}
