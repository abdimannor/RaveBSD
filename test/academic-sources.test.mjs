// The open-access academic sources (src/sources/openalex.js: OpenAlex, and SocArXiv through OpenAlex) against
// answers recorded from api.openalex.org on 2026-12-07, trimmed. A fake fetch stands in for the network.
// Run: node test/academic-sources.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import openalex, { socarxiv, openalexUrl, parseOpenAlex } from '../src/sources/openalex.js';
import { runSource, findSource } from '../src/registry.js';
import '../src/sources/index.js';

const fixture = name => fs.readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
function fakeFetch(...answers) {
    const asked = [];
    const f = async (url, init = {}) => { asked.push({ url, init }); const [status, body] = answers.shift() || [500, '']; return new Response(body, { status }); };
    f.asked = asked;
    return f;
}

// The request: open access only, language from the menu's name, years, and keys only when they are set.
{
    const u = new URL(openalexUrl('welfare state', { lang: 'swedish', yearFrom: 1990, yearTo: 2000 }));
    assert.equal(u.host, 'api.openalex.org');
    assert.equal(u.searchParams.get('search'), 'welfare state');
    assert.equal(u.searchParams.get('filter'), 'is_oa:true,language:sv,publication_year:1990-2000');
    assert.ok(!u.searchParams.has('api_key') && !u.searchParams.has('mailto'), 'no empty key parameters');
    assert.ok(!/has_content/.test(u.search), 'not limited to OpenAlex\'s own paid copies');
    const k = new URL(openalexUrl('x', { creds: { key: 'K1', mailto: 'me@example.org' } }));
    assert.equal(k.searchParams.get('api_key'), 'K1');
    assert.equal(k.searchParams.get('mailto'), 'me@example.org');
    // An unknown language name is not sent as a filter.
    assert.equal(new URL(openalexUrl('x', { lang: 'klingon' })).searchParams.get('filter'), 'is_oa:true');
    // SocArXiv: the same search on SocArXiv's OpenAlex sources.
    assert.match(new URL(openalexUrl('x', {}, { socarxiv: true })).searchParams.get('filter'), /^is_oa:true,locations\.source\.id:S\d+\|S\d+$/);
    console.log('OpenAlex request: ok');
}

// Works become results only with an open PDF; a DOI is the page.
{
    const json = JSON.parse(fixture('openalex-works.json'));
    const rs = parseOpenAlex(json);
    assert.equal(json.results.length, 4);
    assert.equal(rs.length, 3, 'the work with no PDF location is left out');
    const [book] = rs;
    assert.equal(book.title, 'Bankminded: Banks as Intimate Agents of Everyday Life in Welfare State Sweden');
    assert.equal(book.author, 'Orsi Husz');
    assert.equal(book.year, '2025');
    assert.equal(book.format, 'pdf');
    assert.equal(book.language, 'en');
    assert.equal(book.genre, 'book');
    assert.equal(book.doi, '10.1007/978-3-031-77653-3');
    assert.equal(book.directUrl, 'https://link.springer.com/content/pdf/10.1007/978-3-031-77653-3.pdf');
    assert.equal(book.pageUrl, 'https://doi.org/10.1007/978-3-031-77653-3');
    assert.ok(rs.every(r => /^https:\/\//.test(r.directUrl) && !/content\.openalex\.org/.test(r.directUrl)));
    assert.equal(rs[2].author, 'Tommy Bengtsson, Kirk Scott');
    console.log('OpenAlex parse: ok');
}

// SocArXiv: the preprint's own file and page on osf.io, even for a work whose DOI is the journal version.
{
    const rs = parseOpenAlex(JSON.parse(fixture('openalex-socarxiv.json')), { socarxiv: true });
    assert.equal(rs.length, 3);
    assert.equal(rs[0].directUrl, 'https://osf.io/96fd2/download');
    assert.equal(rs[0].pageUrl, 'https://osf.io/96fd2');
    assert.equal(rs[0].doi, '10.1080/14616696.2020.1793215');
    assert.equal(rs[2].pageUrl, 'https://osf.io/h8aqe');
    // OpenAlex also lists OSF's versioned link, which serves OSF's web app (HTML), not the PDF (checked live).
    const versioned = { results: [{ id: 'https://openalex.org/W1', title: '&lt;i&gt;Social&lt;/i&gt; trust', locations: [{ pdf_url: 'https://osf.io/nka6s_v3/download', landing_page_url: 'https://osf.io/nka6s_v3', source: { id: 'https://openalex.org/S4306401238' } }] }] };
    for (const socarxiv of [true, false]) {
        const [r] = parseOpenAlex(versioned, { socarxiv });
        assert.equal(r.directUrl, 'https://osf.io/nka6s/download', 'the unversioned link, which redirects to the file');
        assert.equal(r.title, 'Social trust', 'escaped markup is cut from the title');
    }
    console.log('SocArXiv parse: ok');
}

// Search: a refused or used-up key is "needs a key" with a message for Settings, never an outage; other errors
// are readable; redirects are refused so a key in the URL only reaches api.openalex.org.
{
    const f = fakeFetch([200, fixture('openalex-works.json')]);
    assert.equal((await openalex.search('welfare state sweden', 'ebooks', { lang: '', fetch: f })).length, 3);
    assert.equal(f.asked[0].init.redirect, 'error');
    for (const [status, creds, re] of [[429, {}, /shared daily budget/], [401, { key: 'bad' }, /did not accept the API key/], [429, { key: 'k' }, /budget is used up/]]) {
        const out = await openalex.search('x', 'ebooks', { creds, fetch: fakeFetch([status, '{}']) });
        assert.equal(out.length, 0);
        assert.equal(out.needsKey, true, String(status));
        assert.match(out.note, re);
    }
    await assert.rejects(openalex.search('x', 'ebooks', { fetch: fakeFetch([500, '']) }), /OpenAlex answered HTTP 500/);
    const s = fakeFetch([200, fixture('openalex-socarxiv.json')]);
    assert.equal((await socarxiv.search('welfare state', 'ebooks', { fetch: s })).length, 3);
    assert.match(s.asked[0].url, /locations\.source\.id/);
    console.log('OpenAlex search: ok');
}

// Through the registry: SocArXiv uses OpenAlex's keys (keysFrom), and only OpenAlex offers key fields in Settings.
{
    assert.deepEqual(findSource('openalex').secrets.map(f => f.name), ['key', 'mailto']);
    assert.deepEqual(findSource('socarxiv').secrets, []);
    assert.equal(findSource('socarxiv').keysFrom, 'openalex');
    const real = globalThis.fetch;
    let asked = '';
    globalThis.fetch = async url => { asked = url; return new Response(fixture('openalex-socarxiv.json')); };
    try {
        const rs = await runSource(findSource('socarxiv'), 'welfare state', 'ebooks', { lang: 'english' }, { openalex: { key: 'OAKEY' } });
        assert.equal(rs.length, 3);
        assert.equal(rs[0].source, 'SocArXiv');
        assert.equal(rs[0].downloadUrl, 'https://osf.io/96fd2/download');
        assert.equal(new URL(asked).searchParams.get('api_key'), 'OAKEY');
        assert.match(new URL(asked).searchParams.get('filter'), /language:en/);
    } finally { globalThis.fetch = real; }
    console.log('SocArXiv through the registry: ok');
}

console.log('academic sources: ok');
