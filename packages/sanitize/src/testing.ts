// SPDX-License-Identifier: AGPL-3.0-only

// The sanitizer's security and fidelity corpora, for tests of code that serves sanitized mail
// (the mail read API). Not part of the runtime API.
export { VECTORS, type Vector } from '../test/vectors.ts';
export { buildCorpus, type CorpusEmail } from '../test/corpus.ts';
export { audit, type Finding } from '../test/oracle.ts';
