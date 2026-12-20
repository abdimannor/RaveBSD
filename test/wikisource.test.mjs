// The Wikisource source against an answer recorded from sv.wikisource.org. Run: node test/wikisource.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import wikisource, { parseWikisource } from '../src/sources/wikisource.js';

const json = JSON.parse(fs.readFileSync(new URL('./fixtures/wikisource-search.json', import.meta.url), 'utf8'));
const rs = parseWikisource(json, 'sv');
assert.deepEqual(rs.map(r => r.title), ['Röda rummet', 'Från Aftonbladet till Röda Rummet'], 'chapters fold into their work');
assert.equal(rs[0].directUrl, 'https://ws-export.wmcloud.org/?lang=sv&page=R%C3%B6da_rummet&format=epub');

const asked = [];
const fetch = async url => { asked.push(url); return url.includes('//en.') ? new Response('', { status: 500 }) : new Response(JSON.stringify(json)); };
assert.equal((await wikisource.search('röda rummet', 'ebooks', { fetch })).length, 4, 'one failing language keeps the others');
assert.equal(asked.length, 3);
asked.length = 0;
assert.deepEqual(await wikisource.search('x', 'ebooks', { fetch, lang: 'german' }), []);
assert.equal(asked.length, 0, 'a language it does not hold is not asked');
await assert.rejects(wikisource.search('x', 'ebooks', { fetch, lang: 'english' }), /HTTP 500/);
console.log('wikisource: ok');
