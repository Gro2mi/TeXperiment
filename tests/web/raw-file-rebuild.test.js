// the raw column rebuilds a whole file from the document model and saves
// it with PUT /file: the file's lead + every block's source + the text up
// to its next block (or the end of the file). The server sends both
// (TESTING.md #21). Before, the gaps came back as '\n'.repeat(gap): a
// save through the raw column turned every CRLF gap into LF-only bytes
// (each CRLF into two LFs) and dropped everything after the last block
import {describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
if (!w.CSS) w.CSS = {escape: s => s};
const state = w.eval('state');

const CRLF = '\r\n';
const LEAD = '% a comment line the parser does not make a block' + CRLF;
const A = 'First paragraph.';
const B = 'Second paragraph.';
// CRLF blocks end in a lone \r; the \n that closes the line sits in the
// gap, here followed by one blank line
const SRC0 = A + '\r', SEP0 = '\n' + CRLF, SRC1 = B + '\r', SEP1 = '\n';
const FILE = LEAD + SRC0 + SEP0 + SRC1 + SEP1;
const DOC = {main: 'ch.tex',
  files: [{path: 'ch.tex', encoding: 'utf-8', lead: LEAD}],
  blocks: [
    {id: 'f0b0', file: 'ch.tex', type: 'paragraph',
      start: LEAD.length, end: LEAD.length + SRC0.length,
      source: SRC0, sep: SEP0},
    {id: 'f0b1', file: 'ch.tex', type: 'paragraph',
      start: LEAD.length + SRC0.length + SEP0.length,
      end: LEAD.length + SRC0.length + SEP0.length + SRC1.length,
      source: SRC1, sep: SEP1}]};

function segments() {
  const first = w.rawSeg(DOC.blocks[0], true, false);
  const last = w.rawSeg(DOC.blocks[1], false, true);
  w.document.body.append(first, last);
  return {first, last};
}

describe('the raw column rebuilds a file from the model byte for byte', () => {
  it('sepAfterBlock is the text the server sent, not LF repeated', () => {
    expect(w.sepAfterBlock(DOC.blocks[0])).toBe('\n' + CRLF);
    expect(w.sepAfterBlock(DOC.blocks[1])).toBe('\n');
  });

  it('without a sent separator the old estimate still serves', () => {
    const b = {id: 'x', file: 'ch.tex', source: A, start: 20, end: 20 + A.length};
    state.doc = {blocks: [b, {id: 'y', file: 'ch.tex', start: b.end + 4}]};
    expect(w.sepAfterBlock(b)).toBe('\n\n\n\n');
  });

  it('rawFileOriginal is the file: lead, gaps and tail included', () => {
    state.doc = DOC;
    expect(w.rawFileOriginal('ch.tex')).toBe(FILE);
  });

  it('the segments carry it: the lead on the first, the tail on the last',
    () => {
      const {first, last} = segments();
      expect(first._realSrc).toBe(LEAD + A + '\r\n' + CRLF);
      expect(last._realSrc).toBe(B + '\r\n');
      expect(w.rawFileText('ch.tex')).toBe(FILE);
      first.remove();
      last.remove();
    });

  it('one typed character is the only difference in what gets saved', () => {
    const {first, last} = segments();
    first._expanded = true;           // what the mousedown handler does
    first.textContent = first._realSrc.replace('First', 'XFirst');
    expect(w.rawFileText('ch.tex')).toBe(FILE.replace('First', 'XFirst'));
    first.remove();
    last.remove();
  });
});
