// Litteraturbanken, the Swedish literature bank: older and classic Swedish literature, free to read. Its own
// JSON API lists works; the file links follow the pattern its web app uses (littb-frontend): an EPUB for
// e-texts that have one, a PDF for works scanned as PDF. Facsimile-only works are offered as their page.
// Note: the site answers HEAD with 405, so nothing here may probe with HEAD. It has no cover images to link
// (/txt/<id>/cover.png answers 404), so the page draws its own covers.
import { langOf } from '../lang.js';
import { decodeEntities } from '../entities.js';

const SITE = 'https://litteraturbanken.se';
// Leaving out the page texts keeps an answer around 25 KB instead of hundreds.
const EXCLUDE = 'pages,text,parts,sourcedesc,workintro,workintro_download,content_vector';

const enc = encodeURIComponent;

export function parseLitteraturbanken(json) {
    const seen = new Set(), out = [];
    for (const w of (json && json.data) || []) {
        if (w.show === false) continue;
        const authorId = (w.main_author && w.main_author.authorid) || ((w.authors || w.work_authors || [])[0] || {}).authorid || '';
        const authors = (w.authors || w.work_authors || []).filter(a => !a.type && a.full_name).map(a => a.full_name);
        // A part of a volume (a novel inside collected works) is downloaded as the whole volume's EPUB.
        const titleId = w.work_titleid || w.titleid || '';
        let directUrl = '', format = '';
        if (w.has_epub && authorId && titleId) { directUrl = `${SITE}/txt/epub/${enc(authorId)}_${enc(titleId)}.epub`; format = 'epub'; }
        else if (w.mediatype === 'pdf' && /^lb\d+$/.test(w.lbworkid || '')) { directUrl = `${SITE}/txt/${w.lbworkid}/${w.lbworkid}.pdf`; format = 'pdf'; }
        const key = directUrl || w.lbworkid || w.titlepath;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const epub = (w.export || []).find(e => e.type === 'epub');
        out.push({
            title: decodeEntities(w.title || w.shorttitle || '').replace(/\s+/g, ' ').trim(),
            author: authors.join(', '),
            year: String(w.imprintyear || '').match(/\d{4}/)?.[0] || '',
            format,
            filesize: format === 'epub' && epub ? epub.size || 0 : 0,
            language: langOf(w.language || 'swe'),
            directUrl,
            // The info page, the pattern LIBRIS links to (litteraturbanken.se/författare/<author>/titlar/<title>/info).
            pageUrl: authorId && titleId ? `${SITE}/${enc('författare')}/${enc(authorId)}/titlar/${enc(titleId)}/info` : SITE,
        });
    }
    return out;
}

export default {
    id: 'litteraturbanken',
    name: 'Litteraturbanken',
    kinds: ['ebooks'],
    group: 'swedish',
    info: 'Swedish literature · EPUB and PDF',
    async search(query, mode, opts) {
        // Everything here is Swedish (a few works in other Nordic languages), so another language finds nothing.
        const lang = opts.lang ? langOf(opts.lang) : '';
        if (lang && !['sv', 'no', 'da', 'fi', 'is'].includes(lang)) return [];
        const url = `${SITE}/api/list_all/etext,pdf?filter_string=${enc(query)}&to=40&exclude=${EXCLUDE}`;
        const res = await opts.fetch(url, { ms: 8000, headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`Litteraturbanken answered HTTP ${res.status}`);
        return parseLitteraturbanken(await res.json());
    },
};
