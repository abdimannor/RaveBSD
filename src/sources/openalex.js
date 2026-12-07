// OpenAlex: a free (CC0) index of 250M+ scholarly works and where each one is legally open. Searched for open
// access works (is_oa:true); a work becomes a result only if one of its open copies is a PDF (pdf_url), which is
// then the download. Pages that merely describe a paper are left out. OpenAlex's own cached PDFs
// (content.openalex.org) cost money per file and are not used.
//
// SocArXiv, the social-science preprint server, is searched through OpenAlex too (the same query, limited to
// SocArXiv's OpenAlex sources): OSF's own preprint API only matches a title substring, so multi-word searches
// came back nearly empty.
//
// Without a key every request shares one small daily budget with the whole network's address (a whole
// university on SUNET). A free key from openalex.org/settings/api gets its own budget; it is entered in
// Admin > Libraries and sent only to api.openalex.org. Keys never appear in errors (redact()).
import { langOf } from '../lang.js';
import { decodeEntities, stripHtml } from '../entities.js';

const API = 'https://api.openalex.org/works';
const SELECT = 'id,title,doi,language,publication_year,authorships,best_oa_location,locations,type';
// "SocArXiv (OSF Preprints)" and an older, smaller "SocArXiv" entry.
const SOCARXIV = ['S4306401238', 'S3006283864'];
const KEY_HELP = 'Add a free OpenAlex API key (openalex.org/settings/api) in Admin > Libraries.';

const isSocArxiv = loc => SOCARXIV.some(id => ((loc && loc.source && loc.source.id) || '').endsWith(id));
// An OSF preprint id from any of its links (osf.io/ebmva, doi.org/10.31235/osf.io/ebmva_v1).
const osfId = u => (String(u || '').match(/osf\.io\/([a-z0-9]{5})(?:_v\d+)?(?:[/?#]|$)/i) || [])[1] || '';

export function openalexUrl(query, opts = {}, { socarxiv = false } = {}) {
    const filters = ['is_oa:true'];
    const lang = opts.lang ? langOf(opts.lang) : '';
    if (/^[a-z]{2}$/.test(lang)) filters.push('language:' + lang);
    if (opts.yearFrom) filters.push(`publication_year:${opts.yearFrom}-${opts.yearTo || opts.yearFrom}`);
    if (socarxiv) filters.push('locations.source.id:' + SOCARXIV.join('|'));
    const c = opts.creds || {};
    const params = [`search=${encodeURIComponent(query)}`, `filter=${filters.join(',')}`, 'per_page=25', `select=${SELECT}`];
    if (c.key) params.push('api_key=' + encodeURIComponent(c.key));
    if (c.mailto) params.push('mailto=' + encodeURIComponent(c.mailto));
    return `${API}?${params.join('&')}`;
}

export function parseOpenAlex(json, { socarxiv = false } = {}) {
    const out = [];
    for (const w of (json && json.results) || []) {
        const locs = [w.best_oa_location, ...(w.locations || [])].filter(Boolean);
        let pdf = '', page = '';
        if (socarxiv) {
            const own = locs.filter(isSocArxiv);
            pdf = (own.find(l => l.pdf_url) || {}).pdf_url || '';
            // SocArXiv's landing pages (osf.io/<id>) lead to the file at osf.io/<id>/download.
            const id = own.map(l => osfId(l.landing_page_url) || osfId(l.pdf_url)).find(Boolean);
            if (!pdf && id) pdf = `https://osf.io/${id}/download`;
            // The preprint's own page, not the journal version a DOI may point at.
            page = id ? `https://osf.io/${id}` : '';
        }
        pdf = pdf || (locs.find(l => l.pdf_url) || {}).pdf_url || '';
        // OSF's versioned link (osf.io/<id>_v3/download) answers with its web app's HTML, not the file; the
        // unversioned one redirects to the latest version's file.
        const osfVersioned = pdf.match(/^https?:\/\/osf\.io\/([a-z0-9]{5})_v\d+\/download\/?$/i);
        if (osfVersioned) pdf = `https://osf.io/${osfVersioned[1]}/download`;
        if (!/^https?:\/\//i.test(pdf) || !w.title) continue;
        const doi = String(w.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
        out.push({
            // Titles come with markup (<i>) and sometimes with it escaped (&lt;i&gt;): both are cut.
            title: stripHtml(decodeEntities(String(w.title).replace(/<[^>]+>/g, ''))),
            author: (w.authorships || []).slice(0, 3).map(a => a.author && a.author.display_name).filter(Boolean).join(', '),
            year: w.publication_year ? String(w.publication_year) : '',
            format: 'pdf',
            filesize: 0,
            language: langOf(w.language || ''),
            genre: w.type || '',
            doi,
            directUrl: pdf,
            pageUrl: page || w.doi || (w.best_oa_location && w.best_oa_location.landing_page_url) || w.id || '',
        });
    }
    return out;
}

async function search(query, opts, socarxiv) {
    const c = opts.creds || {};
    // The URL can carry the key: a redirect is refused rather than followed, so the key only reaches api.openalex.org.
    const res = await opts.fetch(openalexUrl(query, opts, { socarxiv }), { ms: 10000, redirect: 'error', headers: { Accept: 'application/json' } });
    // A missing or refused key is not an outage and not a bot check: Settings says "Needs a key".
    if (res.status === 401 || res.status === 403 || res.status === 429) {
        const note = c.key ? (res.status === 429 ? "This OpenAlex key's daily budget is used up. It renews tomorrow." : 'OpenAlex did not accept the API key. Check it in Admin > Libraries.')
            : `OpenAlex's shared daily budget for this network is used up. ${KEY_HELP}`;
        return Object.assign([], { needsKey: true, note });
    }
    if (!res.ok) throw new Error(`OpenAlex answered HTTP ${res.status}`);
    return parseOpenAlex(await res.json(), { socarxiv });
}

// type: how Settings shows the field (a password field unless it says otherwise).
const secrets = [{ name: 'key', label: 'API key (free, optional)' }, { name: 'mailto', label: 'Contact email (optional)', type: 'email' }];

export const socarxiv = {
    id: 'socarxiv',
    name: 'SocArXiv',
    kinds: ['ebooks'],
    group: 'academic',
    info: 'Social-science preprints · through OpenAlex',
    keysFrom: 'openalex',
    search: (query, mode, opts) => search(query, opts, true),
};

export default {
    id: 'openalex',
    name: 'OpenAlex',
    kinds: ['ebooks'],
    group: 'academic',
    info: 'Open-access papers and books · PDFs only',
    secrets,
    search: (query, mode, opts) => search(query, opts, false),
};
