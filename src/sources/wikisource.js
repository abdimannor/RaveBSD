// Wikisource: public-domain and freely licensed texts, through the MediaWiki search API. The EPUB comes from
// Wikimedia's own export service (ws-export), which builds the whole work, chapters included, from its title page.
import { langOf } from '../lang.js';

const LANGS = ['sv', 'en', 'ar'];
const enc = encodeURIComponent;

export function parseWikisource(json, lang) {
    const seen = new Set(), out = [];
    for (const hit of json?.query?.search || []) {
        const title = String(hit.title || '').split('/')[0]; // a chapter stands for its work
        if (!title || seen.has(title)) continue;
        seen.add(title);
        const page = enc(title.replace(/ /g, '_'));
        out.push({
            title, format: 'epub', language: lang,
            directUrl: `https://ws-export.wmcloud.org/?lang=${lang}&page=${page}&format=epub`,
            pageUrl: `https://${lang}.wikisource.org/wiki/${page}`,
        });
    }
    return out;
}

export default {
    id: 'wikisource',
    name: 'Wikisource',
    kinds: ['ebooks'],
    info: 'Free texts · Swedish, English, Arabic · EPUB',
    async search(query, mode, opts) {
        const wanted = opts.lang ? [langOf(opts.lang)].filter(l => LANGS.includes(l)) : LANGS;
        const words = String(query).replace(/["\\]/g, ' ').trim();
        if (!words) return [];
        const answers = await Promise.allSettled(wanted.map(async lang => {
            const url = `https://${lang}.wikisource.org/w/api.php?action=query&list=search&srnamespace=0&srlimit=30&format=json&srsearch=${enc(`intitle:"${words}"`)}`;
            const res = await opts.fetch(url, { ms: 8000, headers: { Accept: 'application/json' } });
            if (!res.ok) throw new Error(`Wikisource answered HTTP ${res.status}`);
            return parseWikisource(await res.json(), lang);
        }));
        // One language failing must not hide the others; only all of them failing is an error.
        if (wanted.length && answers.every(a => a.status === 'rejected')) throw answers[0].reason;
        return answers.flatMap(a => a.value || []);
    },
};
