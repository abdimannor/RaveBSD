// The registry's sources. Adding one: write src/sources/<id>.js (see the contract in src/registry.js), import
// it here, and add a test with a recorded answer. Nothing else needs a list edited.
import { registerSource } from '../registry.js';
import libris from './libris.js';
import litteraturbanken from './litteraturbanken.js';
import diva from './diva.js';
import openalex, { socarxiv } from './openalex.js';
import wikisource from './wikisource.js';

for (const s of [libris, litteraturbanken, diva, openalex, socarxiv, wikisource]) registerSource(s);
