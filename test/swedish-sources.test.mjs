// The Swedish registry sources (src/sources/libris.js, litteraturbanken.js, diva.js) against answers recorded
// from the live APIs on 2026-12-07, trimmed. A fake fetch stands in for the network, so nothing live is asked.
// Run: node test/swedish-sources.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import libris, { parseLibris, freeLinks, personName } from '../src/sources/libris.js';
import litteraturbanken, { parseLitteraturbanken } from '../src/sources/litteraturbanken.js';
import diva, { parseDivaMods, divaUrl } from '../src/sources/diva.js';

const fixture = name => fs.readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
// A fetch that records what was asked and answers from a list of [status, body, headers].
function fakeFetch(...answers) {
    const asked = [];
    const f = async (url, init = {}) => {
        asked.push({ url, init });
        const [status, body, headers] = answers.shift() || [500, ''];
        return new Response(status >= 300 && status < 400 ? null : body, { status, headers: headers || {} });
    };
    f.asked = asked;
    return f;
}

// LIBRIS: only free links count, a link that is a file becomes the download, and duplicates of one free text
// (http and https, or a thesis listed again with only its landing page) are shown once.
{
    assert.equal(personName('Strindberg, August, 1849-1912'), 'August Strindberg');
    assert.equal(personName(['Harju, Anne']), 'Anne Harju');
    assert.deepEqual(freeLinks(['https://a.se/x.pdf', ['Fritt tillgänglig'], 'urn:nbn:se:x', 'http://b.se/y', ['Tillgänglig för användare inom Sverige']]),
        [{ url: 'https://a.se/x.pdf', label: 'Fritt tillgänglig' }], 'restricted links and non-web links are dropped');

    const rs = parseLibris(JSON.parse(fixture('libris-xsearch.json')));
    const titles = rs.map(r => r.title);
    const epub = rs.find(r => r.format === 'epub');
    assert.equal(epub.directUrl, 'https://litteraturbanken.se/txt/epub/StrindbergA_RodaRummet.epub');
    assert.equal(epub.pageUrl, 'https://litteraturbanken.se/forfattare/StrindbergA/titlar/RodaRummet/info');
    assert.equal(epub.author, 'August Strindberg');
    assert.equal(epub.language, 'sv');
    assert.equal(epub.title, 'Röda rummet: skildringar ur artist- och författarlivet', 'the catalogue\'s " : " reads as ": "');
    assert.equal(rs.filter(r => r.directUrl.endsWith('StrindbergA_RodaRummet.epub')).length, 1, 'the same EPUB over http is one result');
    // DiVA's FULLTEXT links are files even without .pdf, and diva-portal.org is asked over https.
    const thesis = rs.find(r => r.directUrl.includes('diva2:1653055'));
    assert.equal(thesis.directUrl, 'https://mau.diva-portal.org/smash/get/diva2:1653055/FULLTEXT01');
    assert.equal(thesis.format, 'pdf');
    assert.ok(rs.find(r => r.directUrl.endsWith('/FULLTEXT03')), 'any FULLTEXT number');
    // A host not known to answer https keeps its http link rather than being guessed into a broken one.
    assert.ok(rs.find(r => r.directUrl.startsWith('http://www.score.su.se/')));
    // Page-only results: a repository or Litteraturbanken page, never a course page.
    const pageOnly = rs.filter(r => !r.directUrl);
    assert.ok(pageOnly.length >= 2);
    for (const r of pageOnly) assert.match(new URL(r.pageUrl).hostname, /hdl\.handle\.net|urn\.kb\.se|litteraturbanken\.se/);
    assert.ok(!titles.some(t => /helfart|campus/i.test(t)), 'course pages are left out');
    assert.ok(!rs.some(r => /play\.gu\.se|nordu\.net/.test(r.pageUrl + r.directUrl)), 'sound recordings are left out');
    assert.ok(!rs.some(r => r.isbn === '9789178937691'), 'a bought e-book with no free link is left out');
    assert.ok(!rs.some(r => r.pageUrl.includes('su:diva-142849')), 'a text open only inside Sweden is left out');
    for (const r of rs) for (const k of ['title', 'author', 'year', 'format', 'filesize', 'language', 'directUrl', 'pageUrl']) assert.ok(k in r, k);
    console.log('LIBRIS parse: ok');
}

// LIBRIS search: e-resources only, the language menu's name becomes LIBRIS's code, HTTP errors are readable.
{
    const f = fakeFetch([200, fixture('libris-xsearch.json')]);
    const rs = await libris.search('röda rummet', 'ebooks', { lang: 'swedish', fetch: f });
    assert.ok(rs.length > 0);
    const q = new URL(f.asked[0].url).searchParams.get('query');
    assert.equal(q, 'röda rummet mat:eresurser SPR:swe');
    assert.equal(new URL(f.asked[0].url).host, 'libris.kb.se');
    const noLang = fakeFetch([200, '{"xsearch":{"list":[]}}']);
    await libris.search('x', 'ebooks', { lang: '', fetch: noLang });
    assert.equal(new URL(noLang.asked[0].url).searchParams.get('query'), 'x mat:eresurser');
    await assert.rejects(libris.search('x', 'ebooks', { fetch: fakeFetch([503, '']) }), /LIBRIS answered HTTP 503/);
    console.log('LIBRIS search: ok');
}

// Litteraturbanken: EPUB where the work has one (the whole volume's for a part), the scanned PDF otherwise,
// hidden works left out, and an e-text without an EPUB offered as its page.
{
    const rs = parseLitteraturbanken(JSON.parse(fixture('litteraturbanken-list.json')));
    const part = rs.find(r => r.title === 'Tjänstekvinnans son III–IV');
    assert.equal(part.directUrl, 'https://litteraturbanken.se/txt/epub/StrindbergA_' + encodeURIComponent('TjänstekvinnansSon34') + '.epub', 'a part uses its work\'s EPUB');
    assert.equal(part.format, 'epub');
    assert.ok(part.filesize > 0, 'size from the export list');
    assert.equal(part.language, 'sv');
    assert.equal(rs.filter(r => r.directUrl.endsWith(encodeURIComponent('RödaRummet') + '.epub')).length, 1, 'one volume, one result');
    const pdf = rs.find(r => r.format === 'pdf');
    assert.equal(pdf.directUrl, 'https://litteraturbanken.se/txt/lb99909006/lb99909006.pdf');
    assert.equal(pdf.pageUrl, 'https://litteraturbanken.se/' + encodeURIComponent('författare') + '/StrindbergA/titlar/StrindbergTK6/info');
    assert.ok(!rs.some(r => r.title === 'Hidden'), 'show:false is left out');
    const plain = rs.find(r => r.title === 'Etext utan epub');
    assert.equal(plain.directUrl, '');
    assert.ok(plain.pageUrl.startsWith('https://litteraturbanken.se/'));
    assert.ok(rs.every(r => !r.coverUrl), 'no cover links (the site has none to give)');
    console.log('Litteraturbanken parse: ok');
}

// Litteraturbanken search: its list API, and nothing to ask for a language it does not hold.
{
    const f = fakeFetch([200, fixture('litteraturbanken-list.json')]);
    assert.ok((await litteraturbanken.search('röda rummet', 'ebooks', { lang: 'swedish', fetch: f })).length > 0);
    const u = new URL(f.asked[0].url);
    assert.equal(u.pathname, '/api/list_all/etext,pdf');
    assert.equal(u.searchParams.get('filter_string'), 'röda rummet');
    assert.match(u.searchParams.get('exclude'), /pages/, 'page texts are left out of the answer');
    const none = fakeFetch();
    assert.deepEqual(await litteraturbanken.search('x', 'ebooks', { lang: 'french', fetch: none }), []);
    assert.equal(none.asked.length, 0, 'a French search does not ask');
    console.log('Litteraturbanken search: ok');
}

// DiVA: the record's own title and authors, the free full-text PDF, the kind of thesis; records without a free
// full text are left out.
{
    const rs = parseDivaMods(fixture('diva-mods.xml'));
    assert.equal(rs.length, 3, 'the record with no free full text is left out');
    const [article, student, doctoral] = rs;
    assert.equal(article.title, 'Beständig ojämlikhet i välfärdsstaten?: En teoriillustrerande ansats för att synliggöra ojämlikhet i det sociala arbetets praktik');
    assert.equal(article.author, 'Kristina Carlsson Stylianides, Ellen Parsland', 'authors only, not the publisher');
    assert.equal(article.directUrl, 'https://lnu.diva-portal.org/smash/get/diva2:2090767/FULLTEXT01.pdf');
    assert.equal(article.pageUrl, 'https://urn.kb.se/resolve?urn=urn:nbn:se:lnu:diva-148974');
    assert.equal(article.year, '2026');
    assert.equal(article.language, 'sv');
    assert.equal(article.format, 'pdf');
    assert.equal(student.genre, 'Studentuppsats');
    assert.equal(doctoral.genre, 'Doktorsavhandling');
    assert.ok(!/Anachronistic|alternative/i.test(doctoral.title), 'the main title, not the translated one');
    // Some titles carry escaped HTML inside the XML (seen live for "röda rummet").
    const marked = '<mods><titleInfo lang="swe"><title>Tre versioner av &lt;em&gt;Röda rummet &lt;/em&gt;på högstadiet&lt;em&gt;&lt;/em&gt;</title></titleInfo>'
        + '<location><url displayLabel="fulltext" note="free">http://uu.diva-portal.org/smash/get/diva2:1391289/FULLTEXT01.pdf</url></location></mods>';
    assert.equal(parseDivaMods(marked)[0].title, 'Tre versioner av Röda rummet på högstadiet', 'no tags in the title');
    console.log('DiVA parse: ok');
}

// DiVA search: its first answer is a redirect with a session cookie, which is carried to the next request on
// diva-portal.org only; a redirect anywhere else is refused.
{
    assert.deepEqual(JSON.parse(new URL(divaUrl('välfärdsstaten')).searchParams.get('aq')), [[{ titleAll: 'välfärdsstaten' }]]);
    assert.equal(new URL(divaUrl('x')).searchParams.get('onlyFullText'), 'true');
    const f = fakeFetch(
        [302, '', { location: '/smash/export.jsf?x=1&dswid=42', 'set-cookie': 'JSESSIONID=abc; Path=/smash; Secure' }],
        [200, fixture('diva-mods.xml')],
    );
    const rs = await diva.search('välfärdsstaten', 'ebooks', { fetch: f });
    assert.equal(rs.length, 3);
    assert.equal(f.asked[0].init.redirect, 'manual');
    assert.equal(f.asked[1].url, 'https://www.diva-portal.org/smash/export.jsf?x=1&dswid=42');
    assert.equal(f.asked[1].init.headers.Cookie, 'JSESSIONID=abc');
    const away = fakeFetch([302, '', { location: 'https://elsewhere.example/smash' }]);
    await assert.rejects(diva.search('x', 'ebooks', { fetch: away }), /somewhere else/);
    assert.equal(away.asked.length, 1, 'the other host is never asked');
    const loop = fakeFetch(...Array(5).fill([302, '', { location: '/smash/export.jsf?again' }]));
    await assert.rejects(diva.search('x', 'ebooks', { fetch: loop }), /kept redirecting/);
    console.log('DiVA search: ok');
}

console.log('swedish sources: ok');
