// ceSourceFromDom must read the editor DOM IN ORDER and take bare text
// nodes literally: after select-all + type the browser replaces the
// token spans with one plain text node, and the old spans-only read
// returned '' — the typed text was dropped and an empty source
// committed (the select-all e2e failed on exactly that).
import {describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
const doc = w.document;

function span(kind, src, text) {
  const sp = doc.createElement('span');
  sp.dataset.s0 = '0';
  sp.dataset.s1 = String(src.length);
  sp.dataset.src = src;
  sp.dataset.kind = kind;
  sp.textContent = text;
  return sp;
}

describe('ceSourceFromDom', () => {
  it('a bare text node (select-all + type) is the source, not ""', () => {
    const ec = doc.createElement('div');
    ec.append(doc.createTextNode('Chapter one, replaced by select-all.'));
    expect(w.ceSourceFromDom({ec}))
      .toBe('Chapter one, replaced by select-all.');
  });

  it('text nodes and spans keep their document order', () => {
    const ec = doc.createElement('div');
    ec.append(doc.createTextNode('before '));
    ec.append(span('plain', 'run', w.srcToText('run')));
    ec.append(doc.createTextNode(' after'));
    expect(w.ceSourceFromDom({ec})).toBe('before run after');
  });

  it('atomic spans contribute their source slice, not their text', () => {
    const ec = doc.createElement('div');
    ec.append(span('atomic', '\\texttt{x}', 'x'));
    expect(w.ceSourceFromDom({ec})).toBe('\\texttt{x}');
  });

  it('unedited plain spans map back to their source slice', () => {
    const ec = doc.createElement('div');
    ec.append(span('plain', 'a~b\nc', w.srcToText('a~b\nc')));
    expect(w.ceSourceFromDom({ec})).toBe('a~b\nc');
  });

  it('an edited plain span contributes its live text', () => {
    const ec = doc.createElement('div');
    ec.append(span('plain', 'original', 'rewritten by hand'));
    expect(w.ceSourceFromDom({ec})).toBe('rewritten by hand');
  });

  it('a raw fragment contributes its literal source text', () => {
    const ec = doc.createElement('div');
    ec.append(span('raw', '\\emph{word}', '\\emph{word}'));
    expect(w.ceSourceFromDom({ec})).toBe('\\emph{word}');
  });
});

// regression (register #17): the editor showed -- as one typographic
// character while the span carried the source's hyphens. The read-back
// trusts the DOM text whenever it differs from the source, so opening a
// paragraph next to a dash — let alone typing there — saved – or — into
// the .tex file. These run the real editor path: groups → spans → read-back
describe('dash runs keep their source form through the editor', () => {
  const open = src => {
    const ec = doc.createElement('div');
    const ref = {ec, source: src};
    w.ceRender(ref);
    return ref;
  };
  const dashSpan = ref => ref.ec.querySelector('[data-dash]');

  it('an opened paragraph with dashes reads back byte-exact', () => {
    for (const src of ['In 2016--2025.', 'a --- b', 'x----y', 'a--b---c']) {
      expect(w.ceSourceFromDom(open(src)), src).toBe(src);
    }
  });

  it('the editor still shows the typographic dash (clicks map by text length)', () => {
    expect(open('In 2016--2025.').ec.textContent).toBe('In 2016–2025.');
    expect(open('a --- b').ec.textContent).toBe('a — b');
  });

  it('the dash is plain text to the caret, not a command atom', () => {
    const ref = open('a--b');
    const d = dashSpan(ref);
    expect(d.dataset.kind).toBe('plain');
    expect(d.contentEditable).not.toBe('false');
    expect([d.dataset.s0, d.dataset.s1]).toEqual(['1', '3']);
    expect(w.ceDisplayGroups('a--b').map(g => g.kind)).toEqual(['plain', 'plain', 'plain']);
  });

  it('no span ends in a space where a dash span follows (Chromium would turn it into U+00A0)', () => {
    // typing right before such a space makes the browser replace it with a
    // non-breaking space, which the read-back would save into the file —
    // the whitespace before a dash therefore belongs to the dash's span
    for (const src of ['In 2016 --2025.', 'a --- b', 'x~---y', 'p\n--q', '  --r']) {
      const ref = open(src);
      const spans = [...ref.ec.querySelectorAll('[data-s0]')];
      for (let i = 0; i + 1 < spans.length; i++) {
        if (spans[i + 1].dataset.dash) {
          expect(spans[i].textContent.endsWith(' '), src).toBe(false);
        }
      }
      expect(w.ceSourceFromDom(ref), src).toBe(src);
    }
    const d = dashSpan(open('a --- b'));
    expect(d.dataset.src).toBe(' ---');       // the space before travels with the dash
    expect(d.textContent).toBe(' —');
    // the space after it belongs to the following word (that span does not
    // end in a space either)
    expect([...open('a --- b').ec.querySelectorAll('[data-s0]')].map(s => s.textContent))
      .toEqual(['a', ' —', ' b']);
  });

  it('typing right after a dash leaves the hyphens alone', () => {
    const ref = open('In 2016--2025, really.');
    dashSpan(ref).firstChild.nodeValue += '!';   // the caret sat after the dash
    expect(w.ceSourceFromDom(ref)).toBe('In 2016--!2025, really.');
  });

  it('typing at the end of the word before a space and a dash keeps both', () => {
    // "ranges. ---" and the like: the caret after the last letter, the
    // space and the dash untouched
    const ref = open('In 2016 --2025.');
    const first = ref.ec.querySelector('[data-s0]');     // "In 2016"
    first.firstChild.nodeValue += 'XY';
    expect(w.ceSourceFromDom(ref)).toBe('In 2016XY --2025.');
  });

  it('editing the words around a dash leaves it alone', () => {
    const ref = open('In 2016--2025, really.');
    const after = dashSpan(ref).nextSibling;     // "2025, really."
    after.firstChild.nodeValue = 'X' + after.textContent;
    expect(w.ceSourceFromDom(ref)).toBe('In 2016--X2025, really.');
    const before = dashSpan(ref).previousSibling;   // "In 2016"
    before.firstChild.nodeValue = 'Y' + before.textContent;
    expect(w.ceSourceFromDom(ref)).toBe('YIn 2016--X2025, really.');
  });

  it('deleting a dash removes its hyphens, not one of them', () => {
    const ref = open('In 2016--2025.');
    dashSpan(ref).textContent = '';
    expect(w.ceSourceFromDom(ref)).toBe('In 20162025.');
  });

  it('a dash the user types elsewhere stays the character they typed', () => {
    const ref = open('Range 2016--2025.');
    const first = ref.ec.querySelector('[data-s0]');     // "Range 2016"
    first.firstChild.nodeValue = '–' + first.textContent;   // a literal en dash
    expect(w.ceSourceFromDom(ref)).toBe('–Range 2016--2025.');
  });
});

// regression (register #18): the display pipeline left \r in a plain
// span's text (srcToText only mapped \n), the HTML parser turned it into
// \n, and the read-back's unedited test failed for EVERY span of a CRLF
// file — opening a paragraph and typing one word saved \n plus a stray
// space in place of the file's \r\n. These run the real editor path.
describe('CRLF sources keep their line endings through the editor', () => {
  const open = src => {
    const ec = doc.createElement('div');
    const ref = {ec, source: src};
    w.ceRender(ref);
    return ref;
  };

  it('an opened CRLF/mixed paragraph reads back byte-exact', () => {
    for (const src of ['alpha\r\nbeta gamma.', 'one\r\ntwo\nthree\rfour.',
        'end of line.\r\n-- and more']) {
      expect(w.ceSourceFromDom(open(src)), JSON.stringify(src)).toBe(src);
    }
  });

  it('CRLF breaks display as one space, the pair acting as one unit', () => {
    const ref = open('alpha\r\nbeta.');
    expect(ref.ec.textContent).toBe('alpha beta.');
    const sp = ref.ec.querySelector('[data-s0]');
    expect([sp.dataset.s0, sp.dataset.s1]).toEqual(['0', '12']);
  });

  it("editing a word keeps the paragraph's line endings", () => {
    const ref = open('alpha\r\nbeta gamma.');
    const sp = ref.ec.querySelector('[data-s0]');
    sp.firstChild.nodeValue = 'alphx beta gamma.';      // one word typed into
    expect(w.ceSourceFromDom(ref)).toBe('alphx\r\nbeta gamma.');
  });

  it('editing a word in an LF-wrapped paragraph keeps its break too', () => {
    // before this fix the edited span's text was saved verbatim, so the
    // break was flattened into the space it displayed as — same bug, LF
    const ref = open('alpha\nbeta gamma.');
    const sp = ref.ec.querySelector('[data-s0]');
    sp.firstChild.nodeValue = 'alphx beta gamma.';
    expect(w.ceSourceFromDom(ref)).toBe('alphx\nbeta gamma.');
  });

  it('a tie survives an edit in its span', () => {
    const ref = open('a~b c.');
    const sp = ref.ec.querySelector('[data-s0]');
    sp.firstChild.nodeValue = 'ax b c.';               // typed x after a
    expect(w.ceSourceFromDom(ref)).toBe('ax~b c.');
  });

  it('deleting the visible break space removes the whole break', () => {
    // the collapsed pair looks like one space; deleting it is the user
    // removing the line break — both source chars go
    const ref = open('alpha\r\nbeta gamma.');
    const sp = ref.ec.querySelector('[data-s0]');
    sp.firstChild.nodeValue = 'alphabeta gamma.';
    expect(w.ceSourceFromDom(ref)).toBe('alphabeta gamma.');
  });

  it('a break the user types inside a CRLF span keeps the CRLF bytes', () => {
    // Enter inserts CE_BREAK, the carrier of a typed break — a raw \r\n in
    // a text node is rewritten by the browser's editing commands at the
    // next keystroke (TESTING.md #25). The typed break replaces the pair's
    // unit instead of doubling it, and the read-back writes it as the
    // block's convention
    const CE_BREAK = w.eval('CE_BREAK');
    const ref = {...open('alpha\r\nbeta gamma.'),
      block: {file: 'ch.tex', source: 'alpha\r\nbeta gamma.'}};
    const sp = ref.ec.querySelector('[data-s0]');
    sp.firstChild.nodeValue = 'alpha' + CE_BREAK + ' beta gamma.';
    // one break where the source had one: the typed break replaced the
    // pair's unit, and nothing else changed
    expect(w.ceSourceFromDom(ref)).toBe('alpha\r\nbeta gamma.');
  });

  it('a carrier break is written as LF when nothing says otherwise', () => {
    const CE_BREAK = w.eval('CE_BREAK');
    const ref = open('alpha beta gamma.');
    ref.ec.querySelector('[data-s0]').firstChild.nodeValue =
      'alpha' + CE_BREAK + 'beta gamma.';
    expect(w.ceSourceFromDom(ref)).toBe('alpha\nbeta gamma.');
  });

  it('a carrier break inside a raw span is written as the block does', () => {
    // text typed after a backslash becomes a raw span, and a completion's
    // template is inserted right into it. The read-back took a raw span
    // literally and wrote the U+2028 itself into the file (seen in a real
    // browser: the itemize template came out with carriers for breaks)
    const CE_BREAK = w.eval('CE_BREAK');
    const ec = doc.createElement('div');
    const ref = {ec, block: {file: 'ch.tex', source: 'x\r\ny'}};
    ec.append(span('plain', '', ''));
    ec.append(span('raw', '\\The ',
      '\\begin{itemize}' + CE_BREAK + '  \\item ' + CE_BREAK +
      '\\end{itemize}The '));
    ec.append(span('plain', 'Euler identity.', 'Euler identity.'));
    expect(w.ceSourceFromDom(ref))
      .toBe('\\begin{itemize}\r\n  \\item \r\n\\end{itemize}The Euler identity.');
  });

  it('a carrier break in a bare text node is written as the block does', () => {
    // select-all + type leaves one plain text node; Enter puts the carrier
    // into it
    const CE_BREAK = w.eval('CE_BREAK');
    const ec = doc.createElement('div');
    const ref = {ec, block: {file: 'ch.tex', source: 'x\r\ny'}};
    ec.append(doc.createTextNode('first' + CE_BREAK + 'second'));
    expect(w.ceSourceFromDom(ref)).toBe('first\r\nsecond');
  });

  it('a raw fragment contributes its literal text, CR bytes included', () => {
    const ec = doc.createElement('div');
    ec.append(span('raw', '\\textbf{a\r\nb}', '\\textbf{a\r\nb}'));
    expect(w.ceSourceFromDom({ec})).toBe('\\textbf{a\r\nb}');
  });

  it('editing around a dash that follows a CRLF break leaves both alone', () => {
    const ref = open('end of line.\r\n-- and more');
    const dashSpan = ref.ec.querySelector('[data-dash]');
    expect(dashSpan.dataset.src).toBe('\r\n--');     // the break travels with it
    const before = dashSpan.previousSibling;
    before.firstChild.nodeValue += '!';
    expect(w.ceSourceFromDom(ref)).toBe('end of line.!\r\n-- and more');
  });
});

describe('reflowLongLines keeps the line-ending convention', () => {
  const long = 'a '.repeat(70);                      // 140 chars, one line

  it('new breaks in a CRLF source are CRLF', () => {
    const wrapped = w.reflowLongLines(long + '\r\n' + 'tail.');
    expect(wrapped).toBe(long.slice(0, 119) + '\r\n' + long.slice(120) + '\r\n' + 'tail.');
  });

  it('new breaks in an LF source stay LF', () => {
    expect(w.reflowLongLines(long)).toBe(long.slice(0, 119) + '\n' + long.slice(120));
    expect(w.reflowLongLines(long + '\n' + 'tail.')).not.toContain('\r');
  });

  it('comment lines are still never broken', () => {
    const src = '% ' + long;
    expect(w.reflowLongLines(src)).toBe(src);
  });
});
