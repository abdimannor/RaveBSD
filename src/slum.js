// Mirror status from SLUM, the Shadow Library Uptime Monitor (open-slum.org). It checks the shadow libraries'
// domains around the clock, so RaveBSD can try the ones that are up first and skip the ones that are down,
// instead of learning that the slow way during a search. SLUM publishes status.json, keyed by the same site ids
// RaveBSD uses (annas, libgen, zlibrary), with a status per domain (up, degraded, protected = behind a bot
// check, down) and the check in front of it. Its HTML page is the fallback. RaveBSD only reads these; nothing
// about searches is sent. Checked every 30 minutes; the built-in lists are the fallback.
import { settings } from './config.js';

const SLUM_URL = 'https://open-slum.org/';
const STATUS_URL = 'https://open-slum.org/status.json';
const EVERY_MS = 30 * 60e3;
// SLUM is a public status page with no bot check, so RaveBSD says who it is (both URLs answer it, 2026-12-07).
const UA = 'RaveBSD/2.0 (+https://github.com/IdleEndeavor/RaveBSD)';
// Lower is better. Domains SLUM does not know sit between protected and down.
export const RANK = { up: 0, degraded: 1, protected: 2, unknown: 2.5, down: 3 };
// Which of SLUM's domains each RaveBSD source can use for searching.
const USABLE = { annas: h => /^annas-archive\./.test(h), libgen: h => /^libgen\./.test(h), zlibrary: () => true };

// sites: { annas: [{ host, status, protection }], libgen: [...], zlibrary: [...], scihub: [...], ... }, search
// domains only. downloadHosts: Anna's file servers (SLUM's "download" section), which are never searched.
export const slum = { at: 0, error: '', sites: {}, downloadHosts: {} };

const rankable = s => { const v = String(s || '').toLowerCase(); return v in RANK ? v : 'unknown'; };

// status.json (shape checked live 2026-12-07): { generated_at, sites: [{ id, name, domains: [{ url, status,
// section, collecting, last_check: { protection_type } }] }] }. Statuses are upper case. A domain still being
// measured (collecting, or the status COLLECTING) and anything unknown count as unknown.
export function parseSlumStatus(json) {
    const sites = {}, downloadHosts = {};
    for (const site of (json && Array.isArray(json.sites) ? json.sites : [])) {
        const id = String((site && site.id) || '').toLowerCase();
        if (!id || !Array.isArray(site.domains)) continue;
        for (const d of site.domains) {
            let host; try { host = new URL(d.url).host.toLowerCase(); } catch (e) { continue; }
            const entry = { host, status: d.collecting ? 'unknown' : rankable(d.status), protection: (d.last_check && d.last_check.protection_type) || null };
            const into = d.section === 'download' ? downloadHosts : sites;
            (into[id] = into[id] || []).push(entry);
        }
    }
    return { sites, downloadHosts };
}

// The HTML page: one card per site, <a href="libgen.html" class="site-card-title">Library Genesis</a>, then a
// status badge per domain. Keyed by the link's slug, the same id status.json uses: RaveBSD looks sites up as
// "libgen", never by the display name.
export function parseSlum(html) {
    const sites = {};
    for (const card of String(html).split('<div class="site-card">').slice(1)) {
        const title = (card.match(/<a\s[^>]*class="site-card-title"[^>]*>/) || [])[0] || '';
        const slug = (title.match(/href="([^"./#?]+)\.html"/) || [])[1];
        if (!slug) continue;
        // Each domain: an <a> with class "domain-link" (attributes in any order), then its status badge.
        const re = /<a\s([^>]*class="domain-link"[^>]*)>[\s\S]*?status-badge compact (\w+)/g;
        const list = [];
        let m;
        while ((m = re.exec(card))) {
            const href = (m[1].match(/href="(https?:\/\/[^"]+)"/) || [])[1];
            let host; try { host = new URL(href).host.toLowerCase(); } catch (e) { continue; }
            list.push({ host, status: rankable(m[2]), protection: null });
        }
        if (list.length) sites[slug.toLowerCase()] = list;
    }
    return sites;
}

const reach = e => (e.cause && e.cause.code) || e.name === 'TimeoutError' ? 'Could not reach open-slum.org' : e.message;
const fetchSlum = (url, accept) => fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(15000) });

export async function refreshSlum() {
    if (!settings.sources.slum) return slum;
    let feedError = '';
    try {
        const res = await fetchSlum(STATUS_URL, 'application/json');
        if (!res.ok) throw new Error('SLUM answered ' + res.status);
        const { sites, downloadHosts } = parseSlumStatus(await res.json());
        if (!Object.keys(sites).length) throw new Error('SLUM status feed changed, could not read it');
        Object.assign(slum, { sites, downloadHosts, error: '', at: Date.now() });
        return slum;
    } catch (e) { feedError = reach(e); }
    // The feed failed: read the page instead.
    try {
        const res = await fetchSlum(SLUM_URL, 'text/html');
        if (!res.ok) throw new Error('SLUM answered ' + res.status);
        const sites = parseSlum(await res.text());
        if (!Object.keys(sites).length) throw new Error('SLUM page changed, could not read it');
        slum.sites = sites; slum.error = '';
    } catch (e) { slum.error = reach(e) || feedError; }
    slum.at = Date.now();
    return slum;
}

const statusOf = (service, host) => {
    const list = slum.sites[service];
    const hit = list && list.find(d => d.host === host);
    return hit ? hit.status : 'unknown';
};

// The built-in mirror list, best first by SLUM's status. Stable within a status, so the built-in order still
// breaks ties. SLUM only reorders: it never adds a domain, so a listing there can never receive a login (Z-Library
// is sent the account's email and password) or hand out download links. With SLUM off this is the built-in list.
export function slumOrder(service, staticList) {
    if (!settings.sources.slum || !slum.sites[service]) return staticList.slice();
    const host = u => u.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    return staticList.map((u, i) => ({ u, i, r: RANK[statusOf(service, host(u))] }))
        .sort((a, b) => a.r - b.r || a.i - b.i)
        .map(x => x.u);
}

// What the page shows in Settings and uses to swap link-out pills to a working mirror. protection names the
// check in front of a domain ("DDoS-Guard", "Cloudflare") when the feed says.
export function slumSummary() {
    const groups = {};
    for (const k of ['annas', 'libgen', 'zlibrary']) if (slum.sites[k]) groups[k] = slum.sites[k].filter(d => USABLE[k](d.host));
    return { on: settings.sources.slum, at: slum.at, error: slum.error, groups };
}

setInterval(refreshSlum, EVERY_MS).unref();
