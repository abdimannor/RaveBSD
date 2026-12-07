// DiVA, the shared repository of about 50 Swedish universities: student theses (uppsatser), doctoral theses,
// reports and articles. Its export endpoint runs a portal search and returns MODS records; only records with an
// open full text are asked for (onlyFullText), and each carries a direct FULLTEXT PDF link marked note="free".
// The first answer is a redirect that adds a window id and sets a session cookie; the cookie is carried along
// (to diva-portal.org only) and at most a few hops are followed. Keyless, no published limits.
import { langOf } from '../lang.js';
import { decodeEntities, stripHtml } from '../entities.js';

const EXPORT = 'https://www.diva-portal.org/smash/export.jsf';
const onDiva = u => { try { return /(^|\.)diva-portal\.org$/i.test(new URL(u).hostname); } catch { return false; } };

// Titles are searched (titleAll): DiVA's free-text search also reads the full texts, and sorted by date its
// first rows are often theses that only mention the words somewhere.
export function divaUrl(query, rows = 40) {
    const aq = encodeURIComponent(JSON.stringify([[{ titleAll: query }]]));
    return `${EXPORT}?format=mods&addFilename=true&aq=${aq}&aqe=%5B%5D&aq2=%5B%5B%5D%5D&onlyFullText=true&noOfRows=${rows}&sortOrder=dateIssued_sort_desc&sortOrder2=title_sort_asc`;
}

const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ''; };
// The XML escapes once; inside that, titles may carry HTML of their own (&lt;em&gt;Röda rummet&lt;/em&gt;), so tags
// are cut again after the first decoding.
const text = s => stripHtml(decodeEntities(String(s || '').replace(/<[^>]+>/g, '')));
// Swedish names for the thesis kinds, as DiVA's own Swedish pages say them. DiVA splits doctoral and
// licentiate theses into monographs and compilations (comprehensive...).
const GENRES = {
    studentThesis: 'Studentuppsats',
    monographDoctoralThesis: 'Doktorsavhandling', comprehensiveDoctoralThesis: 'Doktorsavhandling',
    monographLicentiateThesis: 'Licentiatavhandling', comprehensiveLicentiateThesis: 'Licentiatavhandling',
};

export function parseDivaMods(xml) {
    const out = [];
    for (const [rec] of String(xml || '').matchAll(/<mods\b[\s\S]*?<\/mods>/g)) {
        // The free full text: <url displayLabel="fulltext" note="free">...FULLTEXT01.pdf</url>.
        const urls = [...rec.matchAll(/<url\b([^>]*)>([^<]+)<\/url>/g)].map(([, attrs, u]) => ({ attrs, u: text(u) }));
        const file = urls.find(x => /note="free"/.test(x.attrs) && /displayLabel="fulltext/i.test(x.attrs) && /\/FULLTEXT\d+(\.pdf)?$/i.test(x.u));
        if (!file) continue;
        // The record's own title, not one of a series or host publication (<relatedItem> holds those).
        const own = rec.replace(/<relatedItem\b[\s\S]*?<\/relatedItem>/g, '');
        // The main title has no type; translated and alternative titles come with one.
        const ti = (own.match(/<titleInfo(?![^>]*\btype=)[^>]*>([\s\S]*?)<\/titleInfo>/) || [])[1] || tag(own, 'titleInfo');
        const title = [text(tag(ti, 'title')), text(tag(ti, 'subTitle'))].filter(Boolean).join(': ');
        if (!title) continue;
        const authors = [...own.matchAll(/<name type="personal"[\s\S]*?<\/name>/g)].map(([n]) => n)
            .filter(n => /<roleTerm[^>]*>aut<\/roleTerm>/.test(n))
            .map(n => [text((n.match(/<namePart type="given">([^<]*)/) || [])[1]), text((n.match(/<namePart type="family">([^<]*)/) || [])[1])].filter(Boolean).join(' '));
        const genre = (own.match(/<genre authority="diva" type="publicationTypeCode">([^<]+)/) || [])[1] || '';
        const urn = (own.match(/<identifier type="uri">([^<]+)/) || [])[1] || '';
        out.push({
            title,
            author: authors.join(', '),
            year: (text(tag(own, 'dateIssued')).match(/\d{4}/) || [''])[0],
            format: 'pdf',
            filesize: 0,
            language: langOf(text(tag(tag(own, 'language'), 'languageTerm'))),
            genre: GENRES[genre] || '',
            directUrl: file.u.replace(/^http:\/\//i, 'https://'),
            pageUrl: text(urn) || file.u,
        });
    }
    return out;
}

export default {
    id: 'diva',
    name: 'DiVA',
    kinds: ['ebooks'],
    group: 'swedish',
    info: 'Swedish theses and reports · open PDFs',
    async search(query, mode, opts) {
        let url = divaUrl(query), cookie = '';
        for (let hop = 0; hop < 3; hop++) {
            if (!onDiva(url)) throw new Error('DiVA sent the search somewhere else');
            const res = await opts.fetch(url, { ms: 8000, redirect: 'manual', headers: { Accept: 'application/xml', ...(cookie ? { Cookie: cookie } : {}) } });
            const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
            if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
            if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), url).href; continue; }
            if (!res.ok) throw new Error(`DiVA answered HTTP ${res.status}`);
            // The language filter is applied with every other source's results (keepResult in sources.js).
            return parseDivaMods(await res.text());
        }
        throw new Error('DiVA kept redirecting the search');
    },
};
