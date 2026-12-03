// text environments (flushleft title blocks, quote, center, …) render their
// body as text, and font declarations style that text instead of showing as
// chips — while the inline editor keeps its exact source mapping
import {describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
const R = src => w.renderInline(src);
const B = (name, source) =>
  w.renderBlockContent({type: 'env', meta: {name}, source, id: 'x'});
// esc is a top-level const in app.js — reachable through global eval only
const esc = w.eval('esc');

// the shape of a hand-written title block: a heading and a title in font
// declarations, one comment macro between them, \\par between the lines
const TITLE_BLOCK = [
  '\\begin{flushleft}',
  '  {\\LARGE\\bfseries Proposal (MSc Level) -- Topic Modelling}%',
  '  \\cw{1}{A reviewer note that is invisible in the compiled PDF}',
  '  \\par\\vspace{0.8em}',
  '  {\\large\\bfseries Calibration on More Than',
  '    \\num{12000} Mapped Events: Trends and Transferability}\\par\\vspace{0.2em}',
  '  Ada Example\\par\\vspace{0.6em}',
  '  Advisor: Dr.\\ Grace Example, Department of X, University of Y\\par\\vspace{0.4em}',
  '  Co-advisor: Dr.\\ Bob Example, Institute Z, W',
  '\\end{flushleft}',
].join('\n');

describe('text environments render their body as text', () => {
  it('a flushleft title block shows every line of the title page', () => {
    const html = B('flushleft', TITLE_BLOCK);
    // indented continuation lines are layout: compare with runs of plain
    // spaces collapsed (the thin space of \num is not matched)
    const flat = html.replace(/[ \t\r\n]+/g, ' ');
    expect(flat).toContain('envlabel">flushleft<');
    expect(flat).not.toContain('\\begin{flushleft}');
    expect(flat).not.toContain('\\end{flushleft}');
    expect(flat).toContain(
      '<span class="fs" style="font-size:1.73em"><strong> Proposal (MSc Level) – Topic Modelling</strong></span>');
    expect(flat).toContain(
      '<span class="fs" style="font-size:1.2em"><strong> Calibration on More Than 12\u2009000 Mapped Events: Trends and Transferability</strong></span>');
    // \\par ends the line, Dr.\ is a control space
    expect(flat).toContain('Ada Example<br>');
    expect(flat).toContain('Advisor: Dr. Grace Example, Department of X, University of Y<br>');
    expect(flat).toContain('Co-advisor: Dr. Bob Example, Institute Z, W');
  });

  it('font declarations style the text instead of showing as chips', () => {
    const html = B('flushleft', TITLE_BLOCK);
    expect(html).not.toContain('\\LARGE');
    expect(html).not.toContain('\\bfseries');
    expect(html).not.toContain('cmdchip">\\large');
    expect(html).not.toContain('\\par');
    expect(html).not.toContain('\\vspace');
  });

  it('an unknown macro stays a visible chip (its arguments are never guessed)', () => {
    const html = B('flushleft', TITLE_BLOCK);
    expect(html).toContain('cmdchip">\\cw{1}{A reviewer note');
  });

  it('quote keeps its text, bold and inline math', () => {
    const html = B('quote', '\\begin{quote}\n  \\textbf{RQ1:} How do $\\mu$ and $\\xi$ depend?\n\\end{quote}');
    expect(html).toContain('envtext env-quote');
    expect(html).toContain('<strong>RQ1:</strong> How do <span class="katex-stub">\\mu</span> and');
    expect(html).not.toContain('\\begin{quote}');
  });

  it('center and flushright carry their alignment', () => {
    expect(B('center', '\\begin{center}\nTitle\n\\end{center}')).toContain('envtext env-center');
    expect(B('flushright', '\\begin{flushright}\nDate\\\\\n\\end{flushright}')).toContain('envtext env-right');
    expect(B('flushleft', '\\begin{flushleft}\nTitle\n\\end{flushleft}')).not.toContain('env-center');
  });

  it('\\begin{minipage}[t]{0.5\\linewidth}: the arguments are not text', () => {
    const html = B('minipage', '\\begin{minipage}[t]{0.5\\linewidth}\nSide by side\n\\end{minipage}');
    expect(html).toContain('Side by side');
    expect(html).not.toContain('0.5');
    expect(html).not.toContain('[t]');
  });

  it('a single-line environment renders its inline body', () => {
    const html = B('center', '\\begin{center}Title here\\end{center}');
    expect(html).toContain('envlabel">center<');
    expect(html).not.toContain('\\begin{center}');
    expect(html).not.toContain('\\end{center}');
    expect(html).toContain('>Title here<');
  });

  it('an empty environment is just the label', () => {
    const html = B('quote', '\\begin{quote}\n\\end{quote}');
    expect(html).toContain('envlabel">quote<');
    expect(html).not.toContain('\\begin');
    expect(html).not.toContain('\\end');
  });

  it('a changed environment shows its body text as a green git add-run', () => {
    // diff offsets are block-source coordinates: they must follow the body
    // into the rendered view (and never colour the \\begin/\\end lines)
    const source = '\\begin{flushleft}\nTitle\n\\end{flushleft}';
    const st = w.eval('state');
    const prev = st.gitDiff;
    st.gitDiff = {diffs: {x: {kind: 'new', adds: [{s: 0, e: source.length}], dels: []}},
      ghosts: []};
    try {
      const html = B('flushleft', source);
      expect(html).toContain('<span class="git-add">Title</span>');
      expect(html).not.toContain('git-add">\\begin');
    } finally {
      st.gitDiff = prev;
    }
  });
});

describe('environments that are not text keep the raw-source card', () => {
  // the documented contract: unknown markup is shown, never guessed
  it.each([
    ['mycustomenv', '\\begin{mycustomenv}\nraw body\n\\end{mycustomenv}'],
    ['tikzpicture', '\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}'],
    ['lstlisting', '\\begin{lstlisting}\nprint("hi")\n\\end{lstlisting}'],
    ['verbatim', '\\begin{verbatim}\n100% \\raw\n\\end{verbatim}'],
    ['pmatrix', '\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}'],
    // tab stops flattened into flowing text would misrepresent it
    ['tabbing', '\\begin{tabbing}\n\\hspace{1cm}\\= x\\> y\\\\\n\\end{tabbing}'],
  ])('%s', (name, source) => {
    const html = B(name, source);
    expect(html).toContain('envcard');
    expect(html).toContain(`environment: <b>${name}</b>`);
    // the source is shown as-is (a % inside a listing is not a comment)
    expect(html).toContain(esc(source));
  });
});

describe('font declarations scope like LaTeX groups', () => {
  it('size and weight wrap the rest of the group', () => {
    expect(R('{\\LARGE\\bfseries Exposé}')).toBe(
      '<span class="fs" style="font-size:1.73em"><strong> Exposé</strong></span>');
    expect(R('{\\normalsize plain}')).toBe(' plain');
  });

  it('series, shape and family map to strong / em / code / small caps', () => {
    expect(R('{\\itseries italic text} roman')).toBe('<em> italic text</em> roman');
    expect(R('{\\slanted slanted}')).toBe('<em> slanted</em>');
    expect(R('{\\ttfamily code} x')).toBe('<code> code</code> x');
    expect(R('{\\scshape Small Caps}')).toBe('<span class="smallcaps"> Small Caps</span>');
  });

  it('a declaration applies to the rest of its scope, not only to a group', () => {
    expect(R('\\large bigger text')).toBe('<span class="fs" style="font-size:1.2em"> bigger text</span>');
    expect(R('a {\\large b} c')).toBe('a <span class="fs" style="font-size:1.2em"> b</span> c');
  });

  it('nested groups inherit, a declaration there can switch it off again', () => {
    expect(R('\\bfseries bold {\\itseries both}')).toBe('<strong> bold <em> both</em></strong>');
    expect(R('{\\bfseries a \\textbf{b} \\emph{c}}')).toBe('<strong> a <strong>b</strong> <em>c</em></strong>');
    expect(R('\\bfseries bold {\\mdseries plain} bold again')).toBe(
      '<strong> bold <span class="no-bold"> plain</span> bold again</strong>');
  });

  it('nested size declarations stay absolute (LaTeX sizes do not compound)', () => {
    expect(R('{\\large {\\Large nested}}')).toBe(
      '<span class="fs" style="font-size:1.2em"> <span class="fs" style="font-size:1.2em"> nested</span></span>');
  });

  it('\\em toggles, \\upshape and \\normalfont reset', () => {
    expect(R('\\em emphasized \\em upright')).toBe('<em> emphasized </em> upright');
    expect(R('{\\itseries i \\upshape up}')).toBe('<em> i </em> up');
    expect(R('{\\bfseries\\itseries both \\normalfont neither}')).toBe(
      '<strong><em> both </em></strong> neither');
  });

  it('every attribute can be switched off inside a scope that has it on', () => {
    expect(R('{\\ttfamily a {\\rmfamily b} c}')).toBe('<code> a <span class="no-mono"> b</span> c</code>');
    expect(R('{\\scshape A {\\upshape B}}')).toBe(
      '<span class="smallcaps"> A <span class="no-smallcaps"> B</span></span>');
    expect(R('{\\bfseries\\itseries x {\\upshape y} z}')).toBe(
      '<strong><em> x <span class="no-ital"> y</span> z</em></strong>');
    expect(R('{\\large a {\\normalsize b}}')).toBe(
      '<span class="fs" style="font-size:1.2em"> a <span class="fs" style="font-size:0.833em"> b</span></span>');
  });

  it('alignment declarations block off the rest of the scope', () => {
    expect(R('\\centering Title')).toBe('<span class="al al-center"> Title</span>');
    expect(R('\\centering A\\par B')).toBe('<span class="al al-center"> A<br> B</span>');
    expect(R('{\\centering A} B')).toBe('<span class="al al-center"> A</span> B');
    expect(R('\\centering A {\\raggedright B} C')).toBe(
      '<span class="al al-center"> A <span class="al al-left"> B</span> C</span>');
  });

  it('a declaration inside a command argument styles that argument', () => {
    expect(R('\\textbf{\\large big}')).toBe('<strong><span class="fs" style="font-size:1.2em"> big</span></strong>');
  });

  it('a command that merely starts like a declaration is not one', () => {
    expect(R('\\larger{x}')).toContain('cmdchip">\\larger{x}');
    expect(R('\\bfseriesfoo')).toContain('cmdchip">\\bfseriesfoo');
  });
});

describe('\\par and \\\\ end the line in rendered text', () => {
  it('\\par is a paragraph break', () => {
    expect(R('A\\par B')).toBe('A<br> B');
    expect(R('Title\\par\\vspace{0.4em}\nAuthor')).toBe('Title<br>  Author');
  });

  it('\\\\ is a line break, with or without its optional length', () => {
    expect(R('Title\\\\ Author')).toBe('Title<br> Author');
    expect(R('A\\\\[6pt]B')).toBe('A<br>B');
    expect(R('A\\\\*B')).toBe('A<br>B');
  });
});

describe('proof and git marks survive a declaration', () => {
  const SRC = '{\\bfseries Hello world}';   // "Hello" = [11, 16)

  it('a squiggle lands inside the styled run', () => {
    expect(w.renderInline(SRC, [[11, 16]])).toBe(
      '<strong> <span class="pf-err">Hello</span> world</strong>');
  });

  it('an added run is green inside the styled run', () => {
    expect(w.renderInline(SRC, [], {adds: [{s: 11, e: 16}], dels: []})).toBe(
      '<strong> <span class="git-add">Hello</span> world</strong>');
  });

  it('text deleted where the declaration now sits still shows its placeholder', () => {
    // "old" was replaced by \bfseries itself: the deletion point lies
    // inside the declaration token, which renders to nothing of its own
    expect(w.renderInline('\\bfseries Hello world', [],
      {adds: [], dels: [{s: 0, text: 'old'}]})).toBe(
      '<strong><span class="git-del" data-full="old">old</span> Hello world</strong>');
  });
});

describe('the inline editor is untouched by the display styling', () => {
  const editorHtml = src => w.ceDisplayGroups(src).map(g => g.html).join('');
  const roundTrip = src => {
    const ec = w.document.createElement('div');
    const ref = {ec, source: src};
    w.ceRender(ref);
    return w.ceSourceFromDom(ref);
  };

  it('declarations stay chips and \\par stays a space', () => {
    const src = '{\\LARGE\\bfseries Title}\\par Author';
    const html = editorHtml(src);
    expect(html).toContain('cmdchip">\\LARGE</span>');
    expect(html).toContain('cmdchip">\\bfseries</span>');
    expect(html).not.toContain('<strong>');
    // the \\par token itself: a space atom, not a line break
    const par = w.ceDisplayGroups(src).find(g => src.slice(g.s0, g.s1) === '\\par');
    expect(par.html).toBe(' ');
  });

  it('\\\\ stays the literal backslash atom', () => {
    expect(editorHtml('Title\\\\ Author')).toContain('Title\\ Author');
    expect(editorHtml('Title\\\\ Author')).not.toContain('<br>');
  });

  it('source → editor DOM → source is byte-exact', () => {
    for (const src of [
      'Plain words only.',
      '{\\LARGE\\bfseries Title}\\par Author',
      '\\bfseries bold {\\mdseries plain} bold again',
      'Title\\\\ Author',
      'A\\\\[6pt]B',
      '\\centering A\\par B',
      '{\\large {\\Large nested}}',
      'Dr.~Grace Example,\nUniversity of Y',
    ]) expect(roundTrip(src), src).toBe(src);
  });

  it('leaves editor mode again, even when a nested renderer throws', () => {
    const orig = w.renderInline;
    editorHtml('{\\bfseries x}');
    expect(R('{\\bfseries x}')).toBe('<strong> x</strong>');   // after a normal run
    w.renderInline = () => { throw new Error('boom'); };
    try {
      expect(() => w.ceDisplayGroups('{\\bfseries x}')).toThrow('boom');
    } finally {
      w.renderInline = orig;
    }
    expect(R('{\\bfseries x}')).toBe('<strong> x</strong>');   // after a throw
  });
});
