// The source registry (src/registry.js) and its hooks in sources.js, with fake sources only: every search here
// names its sources (sources=<id>), so no live library is asked.
// Run: node test/registry.test.mjs
import assert from 'node:assert/strict';
import worker, { getResult, sourceHealth, setCreds, RESOLVABLE } from '../src/sources.js';
import { registerSource, unregisterSource, findSource, sourceNote, sourceLabels, redact, runSource } from '../src/registry.js';

// waitUntil work (the streamed search itself, cache writes) is kept so a test can wait for it.
const pending = [];
const ctx = { waitUntil(p) { pending.push(p); }, passThroughOnException() {} };
const settle = () => Promise.all(pending.splice(0));
const call = path => worker.fetch(new Request('http://x' + path), {}, ctx);
// A streamed search as the page reads it: one JSON object per line.
async function stream(path) {
    const res = await call(path);
    const text = await res.text();
    await settle();
    const ct = res.headers.get('content-type') || '';
    return ct.includes('ndjson') ? text.split('\n').filter(Boolean).map(l => JSON.parse(l)) : [{ final: JSON.parse(text), cached: true }];
}

// registerSource refuses ids the router could not reach or that would shadow a built-in source.
{
    const ok = { name: 'X', kinds: ['ebooks'], search: async () => [] };
    for (const id of ['Upper', 'with-dash', 'digits1', '', 'all', 'libgen', 'annas', 'zlib']) assert.throws(() => registerSource({ ...ok, id }), /lowercase letters|already used/, id);
    for (const keysFrom of ['zlib', 'mobilism', 'annas']) assert.throws(() => registerSource({ ...ok, id: 'borrower', keysFrom }), /built-in/, keysFrom);
    assert.throws(() => registerSource({ id: 'nokinds', name: 'X', search: async () => [] }), /kinds/);
    assert.throws(() => registerSource({ id: 'nosearch', name: 'X', kinds: ['ebooks'] }), /search/);
    registerSource({ ...ok, id: 'twice' });
    assert.throws(() => registerSource({ ...ok, id: 'twice' }), /already registered/);
    unregisterSource('twice');
    // The real modules are registered by importing sources.js.
    for (const id of ['libris', 'litteraturbanken', 'diva', 'openalex', 'socarxiv']) assert.ok(findSource(id), id + ' is registered');
    assert.equal(sourceLabels().openalex, 'OpenAlex');
    console.log('registerSource: ok');
}

// Keys never reach an error message or a log.
{
    assert.equal(redact('https://api.openalex.org/works?search=x&api_key=SECRET&mailto=me@example.org'), 'https://api.openalex.org/works?search=x&api_key=***&mailto=***');
    assert.equal(redact('https://a.example/?q=key'), 'https://a.example/?q=key');
    console.log('redact: ok');
}

// A fake source through /search/all?stream=1: it is listed with its label, its results come back in the usual
// shape, meta counts it, and a repeat search answered from the cache still carries the labels.
{
    let seen = null;
    registerSource({
        id: 'fakelib', name: 'Fake Library', kinds: ['ebooks'], group: 'academic',
        async search(q, mode, opts) {
            seen = { q, mode, lang: opts.lang, creds: opts.creds, fetch: typeof opts.fetch };
            return [
                { title: ' Röda rummet ', author: 'August Strindberg', year: 1879, format: 'EPUB', directUrl: 'https://files.example/rr.epub', pageUrl: 'https://files.example/rr' },
                { title: 'Röda rummet: kommentar', author: 'August Strindberg', pageUrl: 'https://files.example/rr-kommentar' },
                { author: 'no title, dropped' },
            ];
        },
    });
    setCreds({ fakelib: { key: 'k1' }, other: { key: 'not for fakelib' } });
    const store = new Map();
    globalThis.caches = { default: { async match(req) { const b = store.get(req.url); return b && new Response(b); }, async put(req, res) { store.set(req.url, await res.text()); } } };
    try {
        const lines = await stream('/search/all?stream=1&sources=fakelib&q=r%C3%B6da%20rummet&lang=swedish');
        assert.deepEqual(lines[0].sources, ['fakelib'], 'only the chosen source runs');
        assert.equal(lines[0].labels.fakelib, 'Fake Library');
        assert.deepEqual(seen, { q: 'röda rummet', mode: 'ebooks', lang: 'swedish', creds: { key: 'k1' }, fetch: 'function' }, 'the module gets the options and only its own keys');
        const done = lines.find(l => l.done === 'fakelib');
        assert.equal(done.status, 'ok');
        assert.equal(done.count, 2);
        const fin = lines.at(-1).final;
        assert.equal(fin.meta.fakelib, 2);
        assert.equal(fin.labels.fakelib, 'Fake Library', 'labels are in the final answer');
        const book = fin.results.find(r => r.format === 'epub');
        assert.equal(book.source, 'Fake Library');
        assert.equal(book.title, 'Röda rummet');
        assert.equal(book.year, '1879');
        assert.equal(book.downloadUrl, 'https://files.example/rr.epub', 'downloadUrl is the file');
        assert.equal(getResult(book.id).directUrl, 'https://files.example/rr.epub', 'the result can be downloaded by id');
        const page = fin.results.find(r => !r.directUrl);
        assert.equal(page.downloadUrl, 'https://files.example/rr-kommentar', 'a page-only result links its page');
        assert.equal(sourceHealth.fakelib.status, 'ok');

        // The same search again comes from the cache as plain JSON, with no progress line, and still names it.
        const again = await stream('/search/all?stream=1&sources=fakelib&q=r%C3%B6da%20rummet&lang=swedish');
        assert.ok(again[0].cached, 'answered from the cache');
        assert.equal(again[0].final.labels.fakelib, 'Fake Library', 'labels survive the cache');
        assert.equal(again[0].final.meta.fakelib, 2);
    } finally { delete globalThis.caches; }

    // Its own route, like /search/libgen. Not an audiobook source, so an audiobook search finds nothing there.
    const own = await (await call('/search/fakelib?q=r%C3%B6da')).json();
    assert.equal(own.source, 'fakelib');
    assert.equal(own.results.length, 2);
    assert.equal((await (await call('/search/fakelib?q=r%C3%B6da&mode=audiobooks')).json()).results.length, 0);
    unregisterSource('fakelib');
    assert.equal((await call('/search/fakelib?q=x')).status, 404, 'gone once unregistered');
    console.log('registry source in a streamed search: ok');
}

// A source that wants a key reports needsKey (not "needs a human"), with its own message for Settings.
// keysFrom lets a source use another's keys.
{
    let got = null;
    registerSource({ id: 'fakekey', name: 'Fake Keyed', kinds: ['ebooks'], keysFrom: 'fakeparent', async search(q, m, opts) { got = opts.creds; return Object.assign([], { needsKey: true, note: 'Add a key for Fake Keyed.' }); } });
    setCreds({ fakeparent: { key: 'shared' } });
    const lines = await stream('/search/all?stream=1&sources=fakekey&q=needs%20a%20key');
    assert.equal(lines.find(l => l.done === 'fakekey').status, 'needsKey');
    assert.equal(sourceHealth.fakekey.status, 'needsKey');
    assert.equal(sourceNote('fakekey'), 'Add a key for Fake Keyed.');
    assert.deepEqual(got, { key: 'shared' });
    unregisterSource('fakekey');
    console.log('needsKey: ok');
}

// A failing source: the search goes on without it, and an error naming a URL with a key does not show the key.
{
    registerSource({ id: 'fakeerr', name: 'Fake Broken', kinds: ['ebooks'], async search() { throw new Error('could not read https://api.example/?api_key=SECRET123'); } });
    const lines = await stream('/search/all?stream=1&sources=fakeerr&q=broken%20source');
    assert.equal(lines.find(l => l.done === 'fakeerr').status, 'error');
    assert.deepEqual(lines.at(-1).final.results, []);
    const own = await (await call('/search/fakeerr?q=x')).json();
    assert.ok(!JSON.stringify(own).includes('SECRET123'), 'the key is cut out of the error');
    await assert.rejects(runSource(findSource('fakeerr'), 'x', 'ebooks', {}, {}), e => !e.message.includes('SECRET123') && e.message.includes('api_key=***'));
    unregisterSource('fakeerr');
    console.log('failing source: ok');
}

// resolve(): the page's /resolve finds the file later, and a plain (non-streaming) search resolves before it answers.
{
    registerSource({
        id: 'fakeres', name: 'Fake Resolver', kinds: ['ebooks'],
        async search() { return [{ title: 'Resolvable book', author: 'A. Writer', pageUrl: 'https://files.example/book' }]; },
        async resolve(r) { r.directUrl = r.pageUrl + '.pdf'; r.format = 'pdf'; },
    });
    const lines = await stream('/search/all?stream=1&sources=fakeres&q=resolvable%20book');
    assert.ok(RESOLVABLE.has('Fake Resolver'), 'the page is told a file link may come later');
    const r = lines.at(-1).final.results[0];
    assert.equal(r.directUrl || '', '', 'a streamed search leaves resolving to /resolve');
    const res = await (await call('/resolve?id=' + r.id)).json();
    assert.equal(res.directUrl, 'https://files.example/book.pdf');
    const plain = await (await call('/search/all?sources=fakeres&q=resolvable%20book%20again')).json();
    assert.equal(plain.results[0].directUrl, 'https://files.example/book.pdf', 'resolved before a plain answer');
    unregisterSource('fakeres');
    console.log('resolve: ok');
}

setCreds({});
console.log('registry: ok');
