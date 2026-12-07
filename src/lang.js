// Languages as ISO 639-1 codes, with the names and codes sources use for them. Shared by sources.js and the
// source modules in src/sources/ (which cannot import sources.js without a cycle). Swedish and the other
// Nordic languages are first-class: the language filter, ranking and source queries all use these codes.
export const LANGS = {
    en: 'english|eng', sv: 'swedish|swe|svenska|svensk', no: 'norwegian|nor|nob|nno|norsk|bokmål|bokmal|nynorsk',
    da: 'danish|dan|dansk', fi: 'finnish|fin|suomi', is: 'icelandic|isl|ice|íslenska',
    es: 'spanish|spa|español|espanol', fr: 'french|fra|fre|français|francais', de: 'german|deu|ger|deutsch',
    it: 'italian|ita|italiano', pt: 'portuguese|por|português|portugues', ru: 'russian|rus|русский', ja: 'japanese|jpn|日本語',
    zh: 'chinese|zho|chi|中文', nl: 'dutch|nld|dut', pl: 'polish|pol', ar: 'arabic|ara|العربية', so: 'somali|som|soomaali',
};

// Any spelling of a language ("Swedish", "swe", "sv-SE") as its two-letter code; unknown values come back lowercased.
export const langOf = l => {
    const s = String(l || '').trim().toLowerCase();
    for (const [k, v] of Object.entries(LANGS)) if (s === k || s.startsWith(k + '-') || s.startsWith(k + '_') || v.split('|').includes(s)) return k;
    return s;
};

// ISO 639-2/B three-letter code, as library catalogues (LIBRIS, MARC) write it.
const ISO3 = { en: 'eng', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', is: 'ice', es: 'spa', fr: 'fre', de: 'ger', it: 'ita', pt: 'por', ru: 'rus', ja: 'jpn', zh: 'chi', nl: 'dut', pl: 'pol', ar: 'ara', so: 'som' };
export const iso3Of = l => ISO3[langOf(l)] || '';
