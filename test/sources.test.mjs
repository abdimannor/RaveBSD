// Plain Node checks for the pure helpers (parsing, ranking, caching, mirror order). No framework.
// Run: node test/sources.test.mjs
// Each block tests one helper. When you add parsing or ranking code, add a block here.
import assert from 'node:assert/strict';
import http from 'node:http';
import worker, { parseFilesizeBytes, royallibUnitChar, get, withDeadline, withEdgeCache, rankMirrors, fetchFirstValid, scoreResult, tokenCoverage, currentUA, setUserAgentMode, BROWSER_UA, RAVE_UA, parseOpts, relevance, relevanceBand, interleaveGroups, isbnOf, libgenSearchParams, getResult, parseLibgenTable, parseLibgenTitleCell, isPlaceholderPage, freshLibgenLink, sourceHealth, parseZlibCards, zlibPageState, parseRoyalLibFormats, iaEbookFormat, iaPickEbookFile } from '../src/sources.js';

import fs from 'node:fs';
import { LANGS, langOf } from '../src/sources.js';

// parseFilesizeBytes: LibGen, Anna's and AudiobookBay each write the size unit differently.
{
    // LibGen: single lowercase letter, e.g. '5.2', 'm'
    assert.equal(parseFilesizeBytes('5.2', 'm'), 5.2 * 1e6);
    assert.equal(parseFilesizeBytes('1', 'g'), 1e9);
    assert.equal(parseFilesizeBytes('500', 'k'), 500 * 1e3);

    // Anna's Archive: uppercase 2-letter unit, e.g. '0.5', 'MB'
    assert.equal(parseFilesizeBytes('0.5', 'MB'), 0.5 * 1e6);
    assert.equal(parseFilesizeBytes('2', 'GB'), 2e9);
    assert.equal(parseFilesizeBytes('10', 'KB'), 10 * 1e3);

    // AudiobookBay: lowercased full word, matched via startsWith originally
    assert.equal(parseFilesizeBytes('750', 'mb'), 750 * 1e6);
    assert.equal(parseFilesizeBytes('1.5', 'gb'), 1.5e9);

    // Unknown/missing unit falls back to KB scale, matching all 3 originals'
    // ternary default branch
    assert.equal(parseFilesizeBytes('3', ''), 3 * 1e3);

    console.log('parseFilesizeBytes: ok');
}

// royallibUnitChar: turns RoyalLib's Cyrillic size units into the k/m/g letter parseFilesizeBytes expects.
{
    assert.equal(royallibUnitChar('Кб'), 'k');
    assert.equal(royallibUnitChar('кб'), 'k');
    assert.equal(royallibUnitChar('Мб'), 'm');
    assert.equal(royallibUnitChar('мб'), 'm');
    assert.equal(royallibUnitChar('Гб'), 'g');
    assert.equal(royallibUnitChar(''), 'k'); // unknown/missing falls back to KB scale

    console.log('royallibUnitChar: ok');
}

// Sanity: sources.js still loads as a valid ES module with a fetch handler.
assert.equal(typeof worker.fetch, 'function');
console.log('sources.js module shape: ok');

// get() timeout must cover the body read: a server that sends headers and then no body must not hang text().
{
    const srv = http.createServer((req, res) => { res.writeHead(200); res.write('x'); /* never ends */ });
    await new Promise(r => srv.listen(0, r));
    const started = Date.now();
    const res = await get(`http://127.0.0.1:${srv.address().port}/`, 400);
    await assert.rejects(res.text());
    assert.ok(Date.now() - started < 3000);
    srv.closeAllConnections(); srv.close();
    console.log('get body timeout: ok');
}

// withDeadline: slow job yields fallback, fast job passes through
{
    assert.deepEqual(await withDeadline(new Promise(() => {}), 30, []), []);
    assert.equal(await withDeadline(Promise.resolve(7), 30, 0), 7);
    console.log('withDeadline: ok');
}


// withEdgeCache: no Cache API (plain Node) falls through to produce()
{
    const r = await withEdgeCache('https://x/y', { waitUntil() {} }, 60, async () => [new Response('hi'), true]);
    assert.equal(await r.text(), 'hi');
    console.log('withEdgeCache fallthrough: ok');
}

// rankMirrors
{
    const st = ['https://a.li', 'https://b.li', 'https://c.li'];
    const health = new Map();
    // no health data: list order kept
    assert.deepEqual(rankMirrors(st, health), st);
    // observed latency wins, unknown-latency hosts go last
    health.set('c.li', { fails: 0, coolUntil: 0, avgMs: 100 });
    health.set('b.li', { fails: 0, coolUntil: 0, avgMs: 900 });
    assert.deepEqual(rankMirrors(st, health), ['https://c.li', 'https://b.li', 'https://a.li']);
    // cooldown excludes, then readmits after it expires
    health.set('c.li', { fails: 0, coolUntil: Date.now() + 60000, avgMs: 100 });
    assert.ok(!rankMirrors(st, health).includes('https://c.li'));
    assert.ok(rankMirrors(st, health, Date.now() + 120000).includes('https://c.li'));
    // never empty
    st.forEach(u => health.set(u.slice(8), { fails: 0, coolUntil: Date.now() + 60000, avgMs: 1 }));
    assert.deepEqual(rankMirrors(st, health), st);
    console.log('rankMirrors: ok');
}

// fetchFirstValid: slow + challenge-page + good mirror
{
    const mk = handler => new Promise(r => { const sv = http.createServer(handler); sv.listen(0, () => r(sv)); });
    const slow = await mk((q, s) => setTimeout(() => { s.end('tablelibgen slow'); }, 1500));
    const chal = await mk((q, s) => { s.writeHead(403); s.end('<title>DDoS-Guard</title>'); });
    const good = await mk((q, s) => s.end('tablelibgen good'));
    const url = sv => `http://127.0.0.1:${sv.address().port}`;
    const validate = t => t.includes('tablelibgen') ? true : (t.includes('DDoS-Guard') ? 'challenged' : false);
    const t0 = Date.now();
    const r = await fetchFirstValid([url(slow), url(chal), url(good)], m => m + '/x', validate, { ms: 3000 });
    assert.equal(r.mirror, url(good));
    assert.ok(Date.now() - t0 < 1000, 'good mirror wins without waiting for the slow one');
    const allChal = await fetchFirstValid([url(chal)], m => m + '/x', validate, { ms: 3000 });
    assert.equal(allChal.challengedAll, true);
    assert.equal((await fetchFirstValid([], m => m, validate)).mirror, null);
    [slow, chal, good].forEach(sv => { sv.closeAllConnections(); sv.close(); });
    console.log('fetchFirstValid: ok');
}

// Ranking: punctuation-insensitive title match and title+author token coverage
{
    const q = 'Hollywood Ending John Green';
    const jg = { title: 'Hollywood, Ending', author: 'John Green', format: 'epub', source: 'Library Genesis' };
    const junk = { title: 'Pizzagate', author: '', format: 'pdf', source: 'Internet Archive', year: '2020', filesize: 99999 };
    const other = { title: 'Hollywood Ending', author: 'Charles, Kathy', format: 'epub', source: 'Library Genesis' };
    assert.ok(scoreResult(jg, q) > scoreResult(junk, q));
    assert.ok(scoreResult(jg, q) > scoreResult(other, q), 'author match outranks same-title other author');
    assert.equal(tokenCoverage(jg, q), 1);
    // title only query: comma in the stored title must not defeat the exact-match tier
    assert.ok(scoreResult(jg, 'hollywood ending') >= 60);
    console.log('scoreResult token coverage: ok');
}


// User-Agent: browser by default, honest Rave UA on request, unknown values fall back to browser.
{
    assert.equal(currentUA(), BROWSER_UA);
    setUserAgentMode('rave');
    assert.equal(currentUA(), RAVE_UA);
    setUserAgentMode('nonsense');
    assert.equal(currentUA(), BROWSER_UA);
    console.log('user agent mode: ok');
}

// Advanced search options: year or range, formats and sources are lowercased lists, junk is ignored.
{
    const o = parseOpts(new URL('http://x/?year=1990-2000&formats=EPUB, pdf&sources=libgen,,Annas'));
    assert.deepEqual(o, { formats: ['epub', 'pdf'], sources: ['libgen', 'annas'], yearFrom: 1990, yearTo: 2000, lang: '', title: '' });
    assert.equal(parseOpts(new URL('http://x/?year=2019')).yearTo, 2019);
    assert.equal(parseOpts(new URL('http://x/?year=abc')).yearFrom, 0);
    assert.deepEqual(parseOpts(new URL('http://x/')), { formats: [], sources: [], yearFrom: 0, yearTo: 0, lang: '', title: '' });
    console.log('parseOpts: ok');
}

// The Language menu in advanced search offers every language the server's filter knows, and each name it
// sends maps to that language (search.js sends the name in lower case).
{
    const src = fs.readFileSync(new URL('../public/js/search.js', import.meta.url), 'utf8');
    const names = JSON.parse(src.match(/const langs = (\[[^\]]*\]);/)[1].replace(/'/g, '"')).slice(1);
    assert.deepEqual(names.map(n => langOf(n.toLowerCase())).sort(), Object.keys(LANGS).sort());
    console.log('language menu: ok');
}

// Relevance: small words don't count, accents and plurals fold, unrelated results score 0.
{
    const q = 'the word for world is forest';
    assert.equal(relevance({ title: 'The Word for World Is Forest', author: 'Ursula K. Le Guin' }, q), 1);
    assert.equal(relevanceBand({ title: 'Critical Explorations in Science Fiction' }, q), 0);
    assert.equal(relevanceBand({ title: 'Forests of the World' }, q), 2);
    assert.equal(relevance({ title: 'Dune', author: 'Frank Herbert' }, 'dune frank herbert'), 1);
    assert.equal(relevanceBand({ title: 'The Dune Encyclopedia', author: 'Willis McNelly' }, 'dune frank herbert'), 1);
    assert.equal(relevance({ title: 'Les Misérables' }, 'les miserables'), 1);
    // Swedish small words do not count either, accents or not: "och", "på", "är", "det".
    assert.equal(relevance({ title: 'Samhället' }, 'och samhället'), 1);
    assert.equal(relevance({ title: 'Makt i Sverige' }, 'makt och demokrati i sverige'), 2 / 3);
    assert.equal(relevance({ title: 'Livet på landet' }, 'livet pa landet'), 1);
    assert.equal(relevanceBand({ title: 'Vad är det som gäller' }, 'vad är det som gäller'), 3);
    // Words that are also English stay meaningful: "till" in "Till We Have Faces".
    assert.equal(relevance({ title: 'We Have Faces' }, 'till we have faces') < 1, true);
    // Round-robin by source only inside a group: the second group never comes before the first.
    const list = [{ source: 'A', g: 3 }, { source: 'A', g: 3 }, { source: 'B', g: 3 }, { source: 'C', g: 1 }];
    assert.deepEqual(interleaveGroups(list, r => r.g).map(r => r.source), ['A', 'B', 'A', 'C']);
    console.log('relevance: ok');
}
console.log('All sources tests passed.');

// Author names in the search: the title is judged without them, and the title words can be worked out.
{
    const { titleWordsOf } = await import('../src/sources.js');
    const novel = { title: 'Dune', author: 'Frank Herbert' }, other = { title: 'Dune Messiah', author: 'Frank Herbert' }, junk = { title: 'Sur la dune', author: 'Anon' };
    assert.equal(titleWordsOf('dune frank herbert', [novel, other, junk]), 'dune');
    assert.equal(titleWordsOf('frank herbert dune', [novel]), 'dune');
    assert.equal(titleWordsOf('dune', [novel]), '');
    console.log('title words: ok');
}

// ISBN queries: hyphens, spaces and an "ISBN" prefix are dropped, the check digit must be right.
{
    assert.equal(isbnOf('9780547928227'), '9780547928227');
    assert.equal(isbnOf(' ISBN 978-0-547-92822-7 '), '9780547928227');
    assert.equal(isbnOf('isbn: 0-261-10221-4'), '0261102214');
    assert.equal(isbnOf('080442957X'), '080442957X');
    assert.equal(isbnOf('080442957x'), '080442957X');
    assert.equal(isbnOf('9780547928228'), '');   // wrong check digit
    assert.equal(isbnOf('1234567890123'), '');   // 13 digits, but not an ISBN
    assert.equal(isbnOf('the hobbit'), '');
    assert.equal(isbnOf('catch 22'), '');
    console.log('isbnOf: ok');
}

// LibGen: an ISBN is looked up in the ISBN column, anything else in title and author.
{
    const isbn = libgenSearchParams('978-0-547-92822-7', 'ebooks');
    assert.equal(isbn.get('req'), '9780547928227');
    assert.deepEqual(isbn.getAll('columns[]'), ['i']);
    const text = libgenSearchParams('the hobbit', 'ebooks');
    assert.equal(text.get('req'), 'the hobbit');
    assert.deepEqual(text.getAll('columns[]'), ['t', 'a']);
    assert.deepEqual(libgenSearchParams('x', 'audiobooks').getAll('topics[]'), ['a', 'm']);
    console.log('libgenSearchParams: ok');
}

// LibGen search rows, from a trimmed live libgen.li page (covers on). Rows without a cover are kept, and the
// series and edition are split off the title, so files are named after the book alone.
{
    const rows = parseLibgenTable(fs.readFileSync(new URL('./fixtures/libgen-search.html', import.meta.url), 'utf8'), 'https://libgen.li');
    assert.equal(rows.length, 8, 'every row is read, with or without a cover');
    const by = md5 => rows.find(r => r.md5.startsWith(md5));
    // No cover: the empty cover cell is skipped, not read as the title.
    assert.equal(by('B7BFB1').coverUrl, '');
    assert.match(by('B7BFB1').title, /^VIRTUALIZING THE WORD/);
    assert.equal(by('45F051').coverUrl.startsWith('https://libgen.li/'), true);
    // "New accents (Routledge (Firm))" in bold is the series.
    assert.deepEqual([by('45F051').title, by('45F051').series, by('45F051').edition],
        ['Orality and Literacy: The Technologizing of the Word', 'New accents (Routledge (Firm))', '']);
    assert.equal(by('45F051').author, 'Walter J. Ong');
    assert.equal(by('45F051').format, 'epub');
    // The <i>2</i> after the title is the edition, not part of the title.
    assert.deepEqual([by('BB1E45').title, by('BB1E45').edition], ['Orality and Literacy (New Accents)', '2']);
    // A volume number is kept apart from the series: "Mnemosyne Supplements 298", "<a>Sophia Studies</a> №6".
    assert.deepEqual([by('9517D0').series, by('9517D0').seriesIndex], ['Mnemosyne Supplements', '298']);
    assert.deepEqual([by('64A849').series, by('64A849').seriesIndex, by('64A849').edition],
        ['Sophia Studies in Cross-cultural Philosophy of Traditions and Cultures', '6', '1']);
    // An edition statement in the bold line is not a series.
    assert.deepEqual([by('47943E').series, by('47943E').edition], ['', '30th anniversary ed.']);
    // Articles: "Book || Chapter", the chapter is the title. The DOI line is not an ISBN.
    assert.deepEqual([by('F4710A').title, by('F4710A').series, by('F4710A').isbn],
        ['Orality, Literacy, and Medieval Textualization', 'Oral and Written Traditions in the Middle Ages', '']);
    // The journal from a series.php link, without the issue and pages that follow it.
    const article = parseLibgenTitleCell('<b><a href="series.php?id=12104">Journal of African Cultural Studies   </a><a href="edition.php?id=37686611"><i> 2006-jun vol. 18 iss. 1</i></a> pp.89—103</b><br><a href="edition.php?id=37686611">War and remembrance <i></i></a><br><a href="edition.php?id=37686611"><i><font color="green">DOI: 10.1080/13696850600750335</font></a></i>');
    assert.deepEqual([article.title, article.series, article.seriesIndex, article.doi], ['War and remembrance', 'Journal of African Cultural Studies', '', '10.1080/13696850600750335']);
    // A series that only repeats the title is no series (live: "The Hobbit 1" over "The Hobbit").
    const hobbit = parseLibgenTitleCell('<b>The Hobbit 1</b><br><a href="edition.php?id=1">The Hobbit <i></i></a>');
    assert.deepEqual([hobbit.title, hobbit.series, hobbit.seriesIndex], ['The Hobbit', '', '']);
    // A series with "Edition" in its name stays a series; an edition statement ending in "edition" does not.
    const conrad = parseLibgenTitleCell('<b>The Cambridge Edition of the Works of Joseph Conrad</b><br><a href="edition.php?id=2">Lord Jim <i></i></a>');
    assert.deepEqual([conrad.series, conrad.edition], ['The Cambridge Edition of the Works of Joseph Conrad', '']);
    const smaug = parseLibgenTitleCell('<b>First U.S. edition</b><br><a href="edition.php?id=3">The Desolation of Smaug <i></i></a>');
    assert.deepEqual([smaug.series, smaug.edition], ['', 'First U.S. edition']);
    console.log('LibGen rows and title cells: ok');
}

// LibGen's "Welcome to nginx!" placeholder (what some networks get from every mirror) is told apart from an empty
// search: the source is reported as blocked, not as "found nothing" or "needs a human", and links are not made.
{
    const page = fs.readFileSync(new URL('./fixtures/libgen-placeholder.html', import.meta.url), 'utf8');
    assert.equal(isPlaceholderPage(page), true);
    assert.equal(isPlaceholderPage('<html><title>Library Genesis</title><table id="tablelibgen"></table>'), false);
    assert.equal(isPlaceholderPage(page + 'x'.repeat(3000)), false, 'a real page that mentions nginx is not the placeholder');
    const realFetch = globalThis.fetch, asked = [];
    globalThis.fetch = async url => { asked.push(String(url)); return new Response(page, { headers: { 'content-type': 'text/html' } }); };
    try {
        const res = await worker.fetch(new Request('http://x/search/all?q=orality+and+literacy&stream=1&sources=libgen'), {}, { waitUntil() {}, passThroughOnException() {} });
        const lines = (await res.text()).trim().split('\n').map(l => JSON.parse(l));
        assert.ok(asked.some(u => u.includes('/index.php?')), 'LibGen was asked');
        assert.equal(lines.find(l => l.done === 'libgen').status, 'blocked');
        assert.equal(sourceHealth.libgen.status, 'blocked');
        assert.equal(await freshLibgenLink('9517d01e5ad25a72f9306c3a68cef5b0'), '', 'no download link from a placeholder ads.php');
    } finally { globalThis.fetch = realFetch; }
    console.log('LibGen placeholder: ok');
}

// Z-Library guest cards: the author comes from its slot or the author attribute, and a slot that only repeats the
// title is no author. Removed books are left out.
{
    const cards = parseZlibCards(fs.readFileSync(new URL('./fixtures/zlib-search.html', import.meta.url), 'utf8'), 'https://z-library.sk');
    assert.deepEqual(cards.map(c => c.author), ['William A. Graham', 'Walter J. Ong', '', 'Lindqvist, Anna, Berg, Per']);
    assert.equal(cards[0].title, 'Beyond the Written Word: Oral Aspects of Scripture in the History of Religion');
    assert.deepEqual([cards[0].year, cards[0].format, cards[0].filesize, cards[0].publisher], ['1987', 'pdf', 9.4e6, 'Cambridge University Press']);
    assert.equal(cards[0].directUrl, 'https://z-library.sk/dl/2513701/a1b2c3');
    assert.equal(cards[0].downloadUrl, 'https://z-library.sk/book/2513701/7c2e9a/beyond-the-written-word.html');
    assert.equal(cards[2].coverUrl, '');
    assert.equal(cards[3].title, 'Ström & tid');
    assert.ok(!JSON.stringify(cards).includes('fake-token'), 'the session token on a card is never kept');
    // Live pages carry a hidden decoy card that repeats the query as title, author and publisher: never a result,
    // and a page with no hits but the decoy is an empty answer.
    const live = fs.readFileSync(new URL('./fixtures/zlib-search-live.html', import.meta.url), 'utf8');
    const [hits, none] = live.split('<!-- zero hits -->');
    const liveCards = parseZlibCards(hits, 'https://z-library.sk');
    assert.deepEqual(liveCards.map(c => c.title), ['Orality and Literacy (New Accents)', 'Orality, Literacy and Performance in the Ancient World', 'Orality, Literacy, Memory in the Ancient Greek and Roman World']);
    assert.deepEqual([liveCards[0].author, liveCards[0].publisher, liveCards[0].directUrl], ['Walter J. Ong', 'Routledge', 'https://z-library.sk/dl/ElZlgEE4wK']);
    assert.deepEqual(parseZlibCards(none, 'https://z-library.sk'), []);
    assert.equal(zlibPageState(none), 'solved');
    // The verify view's reading of a page: a check waits for a person, a loaded search page (even an empty one)
    // means the check is passed.
    assert.equal(zlibPageState('<html><body><div id="diamwall">DiamWall</div></body></html>'), 'captcha');
    assert.equal(zlibPageState('<html><head><title>Just a moment...</title></head></html>'), 'captcha');
    assert.equal(zlibPageState('<div id="searchResultBox"><div class="notFound">On your request nothing has been found</div></div>'), 'solved');
    assert.equal(zlibPageState('<html><body></body></html>'), 'loading');
    console.log('Z-Library cards: ok');
}

// RoyalLib: every format link ends in .zip, but EPUB arrives as the .epub itself and the others zipped, so only
// those are marked for unpacking. EPUB is preferred.
{
    const page = fs.readFileSync(new URL('./fixtures/royallib-book.html', import.meta.url), 'utf8');
    const formats = parseRoyalLibFormats(page);
    assert.deepEqual(formats.map(f => f.format), ['epub', 'fb2', 'doc', 'rtf', 'txt', 'html']);
    assert.deepEqual(formats[0], { format: 'epub', url: 'https://royallib.com/get/epub/Tolkien_John/The_Hobbit.zip', filesize: 1852e3, zipped: false });
    assert.equal(formats[1].zipped, true);
    assert.equal(formats[1].filesize, 1683e3);
    // Without EPUB the next format is taken, zipped. A direct link to the file itself is taken as it is.
    assert.deepEqual(parseRoyalLibFormats(page.replace(/<span class="bv-fmt"><a href="\/\/royallib\.com\/get\/epub\/[\s\S]*?<\/span><\/span>/, ''))[0].format, 'fb2');
    const direct = parseRoyalLibFormats('<div class="bv-dl-h">x</div><span class="bv-fmt"><a href="//royallib.com/get/fb2/A/B.fb2">FB2</a><span class="bv-sz">(10 Кб)</span></span><div class="bv-side">');
    assert.deepEqual(direct, [{ format: 'fb2', url: 'https://royallib.com/get/fb2/A/B.fb2', filesize: 10e3, zipped: false }]);
    assert.deepEqual(parseRoyalLibFormats('<html>no downloads</html>'), []);
    console.log('RoyalLib formats: ok');
}

// Internet Archive: the search and the download agree on the format, and OCR dumps (_djvu.txt) are never the book.
{
    // A live item (ERIC_ED348652): a Text PDF, its DjVu, and the archive's OCR outputs.
    const eric = ['ERIC_ED348652.djvu', 'ERIC_ED348652.pdf', 'ERIC_ED348652_abbyy.gz', 'ERIC_ED348652_djvu.txt', 'ERIC_ED348652_djvu.xml', 'ERIC_ED348652_jp2.zip', '__ia_thumb.jpg'].map(name => ({ name, size: '492093' }));
    assert.equal(iaPickEbookFile(eric).file.name, 'ERIC_ED348652.pdf');
    assert.equal(iaEbookFormat(['Abbyy GZ', 'DjVu', 'DjVuTXT', 'Djvu XML', 'Single Page Processed JP2 ZIP', 'Text PDF']), 'pdf');
    // Only OCR text: no book file, and the search does not call it a text book either.
    assert.equal(iaPickEbookFile([{ name: 'x_djvu.txt' }, { name: 'x_chocr.html.gz' }, { name: 'x_hocr.html' }]), null);
    assert.equal(iaEbookFormat(['DjVuTXT', 'OCR Search Text', 'chOCR', 'hOCR']), '');
    assert.equal(iaEbookFormat(['DjVuTXT', 'Djvu XML', 'Single Page Processed JP2 ZIP']), '', 'the OCR layer is not a DjVu book');
    // PDF and MOBI: both sides pick MOBI (the search used to say mobi while the download took the PDF).
    assert.equal(iaPickEbookFile([{ name: 'b.pdf' }, { name: 'b.mobi' }]).format, 'mobi');
    assert.equal(iaEbookFormat(['Text PDF', 'Kindle']), 'mobi');
    assert.equal(iaEbookFormat(['EPUB', 'Text PDF']), 'epub');
    // A plain text upload still counts.
    assert.deepEqual([iaPickEbookFile([{ name: 'poems.txt' }]).format, iaEbookFormat(['Text'])], ['txt', 'txt']);
    console.log('Internet Archive formats: ok');
}

// A cached search answer outlives the result store, which keeps only the newest results: every answer, cached
// or not, puts its results back, so a download from it never says "expired".
{
    const store = new Map();
    globalThis.caches = { default: { async match(req) { const b = store.get(req.url); return b && new Response(b); }, async put() {} } };
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    for (const [q, extra] of [['cached plain', ''], ['cached stream', '&stream=1']]) {
        const id = 'gone' + extra.length;
        store.set('https://edge-cache.internal/search/all?mode=ebooks&q=' + encodeURIComponent(q),
            JSON.stringify({ source: 'all', results: [{ id, title: 'T', source: 'Test', directUrl: 'https://files.example/t.epub' }], meta: {} }));
        assert.equal(getResult(id), undefined);
        const res = await worker.fetch(new Request('http://x/search/all?q=' + encodeURIComponent(q) + extra), {}, ctx);
        assert.equal((await res.json()).results[0].id, id);
        assert.equal(getResult(id)?.directUrl, 'https://files.example/t.epub', 'a cached result can be downloaded' + extra);
    }
    delete globalThis.caches;
    console.log('cached results stay downloadable: ok');
}
