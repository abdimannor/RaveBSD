// Checks reading SLUM's status feed and page, and ordering mirrors with them. Run: node test/slum.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseSlum, parseSlumStatus, slumOrder, slumSummary, slum } from '../src/slum.js';

const fixture = name => fs.readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const LIBGEN = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];

// status.json, a trimmed snapshot of the live feed: sites keyed by the ids RaveBSD uses.
{
    const { sites, downloadHosts } = parseSlumStatus(JSON.parse(fixture('slum-status.json')));
    assert.deepEqual(Object.keys(sites).sort(), ['annas', 'libgen', 'randombook', 'zlibrary']);
    assert.deepEqual(sites.libgen.map(d => [d.host, d.status]),
        [['libgen.bz', 'up'], ['libgen.gl', 'protected'], ['libgen.la', 'protected'], ['libgen.vg', 'up'], ['libgen.li', 'up']]);
    assert.equal(sites.libgen.find(d => d.host === 'libgen.gl').protection, 'Cloudflare');
    assert.equal(sites.annas[0].protection, 'DDoS-Guard');
    // Anna's file servers are kept apart and never ordered as search mirrors.
    assert.deepEqual(downloadHosts.annas.map(d => d.host), ['yqrii5.org', 'wbsg8v.xyz']);
    assert.ok(!sites.annas.some(d => d.host === 'yqrii5.org'));
    // A domain still being measured counts as unknown, whatever its last status.
    assert.equal(sites.zlibrary[1].status, 'unknown');
    assert.deepEqual(parseSlumStatus({}), { sites: {}, downloadHosts: {} });
    assert.deepEqual(parseSlumStatus({ sites: [{ id: 'libgen', domains: [{ url: 'not a url', status: 'UP' }] }] }).sites, {});

    slum.sites = sites;
    // Up first, protected after, ties keep the built-in order.
    assert.deepEqual(slumOrder('libgen', LIBGEN), ['https://libgen.li', 'https://libgen.bz', 'https://libgen.vg', 'https://libgen.gl', 'https://libgen.la']);
    // Domains SLUM does not know sit between protected and down; SLUM never adds a domain.
    assert.deepEqual(slumOrder('libgen', ['https://libgen.xx', 'https://libgen.gl', 'https://libgen.bz']), ['https://libgen.bz', 'https://libgen.gl', 'https://libgen.xx']);
    assert.deepEqual(slumOrder('annas', ['https://annas-archive.gl']), ['https://annas-archive.gl']);
    assert.ok(slumSummary().groups.annas.every(d => /^annas-archive\./.test(d.host)));
    assert.equal(slumSummary().groups.libgen.length, 5);
    console.log('slum status.json: ok');
}

// The page, the fallback: cards are keyed by their link's slug ("libgen"), not the display name ("Library Genesis").
{
    const sites = parseSlum(fixture('slum-page.html'));
    assert.deepEqual(Object.keys(sites).sort(), ['annas', 'libgen']);
    assert.deepEqual(sites.libgen.map(d => d.status), ['up', 'protected', 'protected', 'up', 'up']);
    slum.sites = sites;
    assert.deepEqual(slumOrder('libgen', LIBGEN), ['https://libgen.li', 'https://libgen.bz', 'https://libgen.vg', 'https://libgen.gl', 'https://libgen.la']);
    // Down sorts last.
    slum.sites = parseSlum('<div class="site-card"><a href="libgen.html" class="site-card-title">Library Genesis</a><ul>'
        + [['libgen.li', 'down'], ['libgen.bz', 'degraded']].map(([h, st]) => `<li><a href="https://${h}" class="domain-link" title="https://${h}">${h}</a><a href="libgen.html#${h}" class="status-badge compact ${st}">${st}</a></li>`).join('') + '</ul></div>');
    assert.deepEqual(slumOrder('libgen', ['https://libgen.li', 'https://libgen.bz', 'https://libgen.vg']), ['https://libgen.bz', 'https://libgen.vg', 'https://libgen.li']);
    console.log('slum page: ok');
}
console.log('slum: ok');
