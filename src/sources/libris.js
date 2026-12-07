// LIBRIS, the Swedish national library catalogue (KB), through its Xsearch API. Searching e-resources only
// (mat:eresurser), each record lists its free full texts in `free`: Litteraturbanken EPUBs, DiVA and GUPEA PDFs,
// digitised books. Only a link that is itself a file becomes a download; a free link to a viewer or landing page
// is offered as the source page. Records with no free link at all are bought e-books and are left out.
// Xsearch is KB's older, unversioned API (best effort, no key). If it goes, find.jsonld on libris.kb.se is the
// fallback to build.
import { langOf, iso3Of } from '../lang.js';
import { decodeEntities } from '../entities.js';

const API = 'https://libris.kb.se/xsearch';
// A file, not a page: .epub/.pdf, or DiVA's /FULLTEXT01 (with or without .pdf).
const FILE_LINK = /\.(epub|pdf)(?:[?#]|$)|\/FULLTEXT\d+(?:\.pdf)?(?:[?#]|$)/i;
// Labels that say the text is not open to everyone (for example "Tillgänglig för användare inom Sverige").
const RESTRICTED = /inom sverige|endast|campus|licens|inloggning|within sweden|only for/i;
// A free link that is not a file is only worth a result when it leads to the text: a repository's landing page,
// a viewer, a DOI. Catalogue records also list course pages, news items and project pages as "free" links.
const TEXT_HOSTS = /(^|\.)(diva-portal\.org|litteraturbanken\.se|urn\.kb\.se|publicera\.kb\.se|hdl\.handle\.net|doi\.org|alvin-portal\.org|gupea\.ub\.gu\.se|lup\.lub\.lu\.se|portal\.research\.lu\.se|journals\.lub\.lu\.se|runeberg\.org|digi\.arbark\.se|archive\.org)$/i;
const OPEN_LABEL = /^(fritt tillgänglig|fulltext|full text|hämta gratis)/i;
// Hosts known to answer https; the catalogue still writes many of their links as http.
const HTTPS_HOSTS = /(^|\.)(diva-portal\.org|litteraturbanken\.se|kb\.se|hdl\.handle\.net|doi\.org)$/i;

const first = v => (Array.isArray(v) ? v.find(x => x) : v) || '';
const yearOf = d => ((Array.isArray(d) ? d.join(' ') : String(d || '')).match(/\b(1[5-9]\d\d|20\d\d)\b/) || [])[0] || '';
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };
const secure = u => (HTTPS_HOSTS.test(hostOf(u)) ? u.replace(/^http:\/\//i, 'https://') : u);
// The same link written with http or https, or with a trailing slash, is one link.
const linkKey = u => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
// "Strindberg, August, 1849-1912" -> "August Strindberg".
export function personName(creator) {
    const parts = String(first(creator)).split(',').map(s => s.trim()).filter(s => s && !/\d/.test(s));
    return parts.length >= 2 ? `${parts.slice(1).join(' ')} ${parts[0]}` : parts[0] || '';
}

// `free` alternates links with arrays of labels: [url, [label], url, [label], ...]. Labels are optional.
export function freeLinks(free) {
    const out = [];
    for (const x of Array.isArray(free) ? free : free ? [free] : []) {
        if (typeof x === 'string') { if (/^https?:\/\//i.test(x)) out.push({ url: x, label: '' }); }
        else if (Array.isArray(x) && out.length) out[out.length - 1].label = x.join(' ');
    }
    return out.filter(l => !RESTRICTED.test(l.label));
}

export function parseLibris(json) {
    const list = (json && json.xsearch && json.xsearch.list) || [];
    const files = [], pages = [];
    for (const rec of list) {
        if (/sound recording|manuscript/i.test(rec.type || '')) continue; // not a book to read
        const links = freeLinks(rec.free);
        const file = links.find(l => FILE_LINK.test(l.url));
        const page = links.find(l => l !== file && (TEXT_HOSTS.test(hostOf(l.url)) || OPEN_LABEL.test(l.label))) || null;
        if (!file && !page) continue;
        const r = {
            title: decodeEntities(first(rec.title)).replace(/\s+/g, ' ').replace(/ : /g, ': ').trim(),
            author: personName(rec.creator),
            year: yearOf(rec.date),
            format: file ? ((file.url.match(/\.(epub|pdf)(?:[?#]|$)/i) || [, 'pdf'])[1]).toLowerCase() : '',
            filesize: 0,
            language: langOf(first(rec.language)),
            isbn: String(first(rec.isbn) || '').replace(/[^\dxX]/g, ''),
            directUrl: file ? secure(file.url) : '',
            pageUrl: secure(page ? page.url : String(rec.identifier || '')),
        };
        (file ? files : pages).push(r);
    }
    // Several catalogue records often point at the same free text (print and e-book records of one edition, or
    // a thesis listed once with its PDF and once with only its landing page). Records with a file win.
    const seen = new Set(), out = [];
    for (const r of [...files, ...pages]) {
        const keys = [r.directUrl, r.pageUrl].filter(Boolean).map(linkKey);
        if (keys.some(k => seen.has(k))) continue;
        keys.forEach(k => seen.add(k));
        out.push(r);
    }
    return out;
}

export default {
    id: 'libris',
    name: 'LIBRIS',
    kinds: ['ebooks'],
    group: 'swedish',
    info: 'Swedish national catalogue · free full texts only',
    async search(query, mode, opts) {
        // The language menu sends a name ("swedish"); LIBRIS wants its three-letter code.
        const lang = opts.lang ? iso3Of(opts.lang) : '';
        const q = `${query} mat:eresurser${lang ? ' SPR:' + lang : ''}`;
        const res = await opts.fetch(`${API}?query=${encodeURIComponent(q)}&format=json&n=50&start=1&order=rank`, { ms: 8000, headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`LIBRIS answered HTTP ${res.status}`);
        return parseLibris(await res.json());
    },
};
