// Anna's Archive's member API: an md5 becomes a short-lived link on one of Anna's fast partner servers. For owners
// who are members and enter their account's secret key in the admin panel (Libraries). It is plain JSON with no
// check for people: /dyn/api/fast_download.json answered from networks where Anna's search pages sit behind
// DDoS-Guard (checked 2026-12-07).
//
// The key travels in the address, so it only ever goes to Anna's own domains (KEY_HOSTS), never to a mirror from
// SLUM or a setting, and a redirect is never followed with it. Every call can spend one of the account's fast
// downloads, so jobs.js only asks when a download needs it (never while searching or resolving links).
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA, readJson, writeJson } from './config.js';
import { assertPublicUrl } from './netguard.js';

// Anna's current domains as Wikidata lists them (preferred .gl, normal .pk and .gd; checked 2026-12-07). Retired
// ones (.org, .li, .se ...) are left out on purpose: some are parked by others now and would receive the key.
export const KEY_HOSTS = ['annas-archive.gl', 'annas-archive.pk', 'annas-archive.gd'];
// Anna's numbers its fast servers from 0. Asking again for an md5 fetched today costs nothing (its API docs:
// recently_downloaded_md5s), so trying the next server when one fails to send the file is free.
export const SERVERS = 3;

// Secrets out of anything that is logged or shown: fetch errors can carry the whole address.
export const redact = s => String(s == null ? '' : s).replace(/([?&](?:key|secret|api_key|password)=)[^&\s#"']+/gi, '$1***');

const QUOTA_FILE = path.join(DATA, 'annas-quota.json');
// What Anna's last said about the account, for the admin panel ("N fast downloads left today"). keyId ties an
// error to the key it was about, so entering a new key clears it. recent: md5s fetched in the last day, which
// cost nothing to ask for again, even with no downloads left.
export const quota = { keyId: '', left: null, perDay: null, error: '', blockedUntil: 0, at: 0, recent: [] };
try { Object.assign(quota, readJson(QUOTA_FILE) || {}); } catch (e) { /* a damaged file only loses the counts */ }
const save = () => { try { writeJson(QUOTA_FILE, quota); } catch (e) { /* counts are a nicety */ } };
const keyIdOf = key => key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 12) : '';
function forKey(key) {
    const id = keyIdOf(key);
    if (quota.keyId !== id) Object.assign(quota, { keyId: id, left: null, perDay: null, error: '', blockedUntil: 0, at: 0, recent: [] });
}

// The account's state for the admin panel. Never the key.
export function annasQuota(key) {
    if (!key) return { configured: false };
    forKey(key);
    const blocked = quota.blockedUntil > Date.now();
    return { configured: true, left: blocked ? 0 : quota.left, perDay: quota.perDay, error: quota.error, blockedUntil: blocked ? quota.blockedUntil : 0, at: quota.at };
}

// Whether asking for this md5 can work: a key Anna's has not refused, and downloads left (or an md5 fetched in
// the last day, which is free).
export function annasUsable(key, md5) {
    if (!key) return false;
    forKey(key);
    if (quota.error) return false;
    return quota.blockedUntil <= Date.now() || quota.recent.includes(String(md5).toLowerCase());
}

// A mirror the owner picked counts only if it is one of Anna's own domains.
const hostsFor = preferred => {
    let h = '';
    try { h = new URL(preferred).hostname; } catch (e) { /* none or not a link */ }
    return KEY_HOSTS.includes(h) ? [h, ...KEY_HOSTS.filter(x => x !== h)] : KEY_HOSTS;
};

// One md5 on one fast server. Answers { url } or { error, stop }. stop: 'key' (refused: wrong key or not a
// member), 'quota' (no fast downloads left), 'file' (Anna's has no fast copy, or no more servers for it); with no
// stop the mirrors all failed and a later try may work. The mirrors are tried in turn on network errors and 5xx.
// fetcher, hosts and check are for the tests.
export async function fastDownloadLink(md5, key, server = 0, { signal, preferred = '', fetcher = fetch, hosts, check = assertPublicUrl } = {}) {
    md5 = String(md5 || '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(md5)) return { error: "Anna's Archive needs the file's md5", stop: 'file' };
    if (!key) return { error: "No Anna's Archive member key", stop: 'key' };
    forKey(key);
    let last = "Could not reach Anna's Archive";
    for (const host of hosts || hostsFor(preferred)) {
        const url = `https://${host}/dyn/api/fast_download.json?md5=${md5}&key=${encodeURIComponent(key)}&domain_index=${server}`;
        let res, body = {};
        try {
            await check(url);
            // redirect 'manual': a redirect would carry the key to wherever it points.
            res = await fetcher(url, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20e3)]) : AbortSignal.timeout(20e3), headers: { Accept: 'application/json' } });
            const text = await res.text();
            try { body = JSON.parse(text); } catch (e) { body = {}; }
        } catch (e) {
            if (signal && signal.aborted) throw signal.reason || new Error('Cancelled');
            last = "Could not reach Anna's Archive";
            continue;
        }
        const info = body.account_fast_download_info;
        if (info && typeof info === 'object') {
            if (Number.isFinite(info.downloads_left)) quota.left = info.downloads_left;
            if (Number.isFinite(info.downloads_per_day)) quota.perDay = info.downloads_per_day;
            if (Array.isArray(info.recently_downloaded_md5s)) quota.recent = info.recently_downloaded_md5s.map(String).slice(-200);
            quota.at = Date.now();
        }
        const said = typeof body.error === 'string' ? body.error.slice(0, 120) : '';
        if ((res.status === 200 || res.status === 204) && typeof body.download_url === 'string' && /^https:\/\//i.test(body.download_url)) {
            if (!quota.recent.includes(md5)) quota.recent.push(md5);
            quota.error = ''; quota.blockedUntil = 0; save();
            return { url: body.download_url, host };
        }
        if (res.status === 401 || res.status === 403) {
            quota.error = res.status === 403 ? "Anna's Archive says this key's account is not a member" : "Anna's Archive does not accept this member key";
            save();
            return { error: quota.error, stop: 'key' };
        }
        if (res.status === 429) {
            // Unverified: whether the day is a rolling 24 hours or a calendar day. Rolling is the safe guess.
            quota.blockedUntil = Date.now() + 24 * 3600e3; quota.left = 0; save();
            return { error: "Anna's Archive: no fast downloads left today", stop: 'quota' };
        }
        if (res.status === 400 || res.status === 404) {
            save();
            return { error: /domain_index|path_index/i.test(said) ? "Anna's Archive has no fast copy of this file" : res.status === 404 ? "Anna's Archive does not know this file" : "Anna's Archive refused the request" + (said ? ` (${said})` : ''), stop: 'file' };
        }
        last = `Anna's Archive answered ${res.status}` + (said ? ` (${said})` : '');
    }
    save();
    return { error: last };
}
