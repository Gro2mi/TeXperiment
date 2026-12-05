// Line endings across the editors (TESTING.md #25). Chromium hands a
// <textarea>'s value back with every break as LF, and the app's own Enter
// handlers, snippets and templates wrote a literal LF. In a CRLF file that
// left mixed line endings behind from every editor but the inline one: the
// raw column's Enter, a block saved through a textarea, a table, a list, an
// equation, an inserted template. Every break the app makes now takes the
// convention of the text being edited, else of its file, else of the
// document.
import {afterEach, describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
// jsdom lacks the CSS namespace; its Range cannot insert into a text node
if (!w.CSS) w.CSS = {escape: s => s};
const state = w.eval('state');
const doc = w.document;
const CRLF = '\r\n';
const BS = String.fromCharCode(92);
const LF_ONLY = s => s.replace(/\r\n|\r/g, '\n');

// a CRLF file as the server slices it: a block's last line ends in a lone
// \r, the \n that completes the break sits in the separator after it
const LEAD = '% not a block' + CRLF;
const HEAD = BS + 'section{One}' + '\r', HEAD_SEP = '\n' + CRLF;
const PARA = 'First line.' + CRLF + 'Second line.' + '\r', PARA_SEP = '\n';
const FILE = LEAD + HEAD + HEAD_SEP + PARA + PARA_SEP;
const DOC = {main: 'ch.tex',
  files: [{path: 'ch.tex', encoding: 'utf-8', lead: LEAD}],
  blocks: [
    {id: 'h', file: 'ch.tex', type: 'section', source: HEAD, sep: HEAD_SEP,
      meta: {title: 'One'}},
    {id: 'p', file: 'ch.tex', type: 'paragraph', source: PARA, sep: PARA_SEP,
      meta: {}},
    {id: 'one', file: 'ch.tex', type: 'paragraph', source: 'Only line.\r',
      sep: '\n', meta: {}}]};

// what the server answers, and every POST/PUT the app sends meanwhile
function stubServer(gets = {}, posts = {}) {
  const sends = [];
  const real = w.fetch;
  const reply = body => ({ok: true, status: 200, statusText: 'OK',
    json: async () => body, text: async () => JSON.stringify(body)});
  w.fetch = async (url, opts) => {
    if (opts && opts.method && opts.method !== 'GET') {
      sends.push({url: String(url), body: opts.body ? JSON.parse(opts.body) : null});
      for (const [frag, value] of Object.entries(posts)) {
        if (String(url).includes(frag)) return reply(value);
      }
      return reply({doc: state.doc});
    }
    for (const [frag, value] of Object.entries(gets)) {
      if (String(url).includes(frag)) return reply(value);
    }
    return real(url, opts);
  };
  return {sends, restore: () => { w.fetch = real; }};
}

// a caret collapsed inside a text node; a range inserts into that node
let realSelection;
function caretIn(node, offset) {
  w.getSelection = () => ({
    rangeCount: 1, isCollapsed: true, anchorNode: node, anchorOffset: offset,
    removeAllRanges() {}, addRange() {}, collapseToEnd() {},
    getRangeAt: () => ({
      deleteContents() {},
      insertNode(n) {
        node.nodeValue = node.nodeValue.slice(0, offset) + n.nodeValue +
          node.nodeValue.slice(offset);
      },
    }),
  });
}

const button = (root, text) =>
  [...root.querySelectorAll('button')].find(b => b.textContent === text);
const flush = () => new Promise(r => setTimeout(r, 0));

afterEach(() => {
  w.eval('tableQuickRef = null; listQuickRef = null');
  if (state.edit) w.closeEditor();
  if (state.inlineEdit) state.inlineEdit = null;
  w.closeInsertMenu();
  const overlay = doc.getElementById('rawoverlay');
  if (overlay) overlay.remove();
  state.sbsFiles.clear();
  if (realSelection) w.getSelection = realSelection;
  realSelection = undefined;
});

describe('the convention of a text', () => {
  it('is whichever kind of break it has more of', () => {
    expect(w.eolOf('a' + CRLF + 'b' + CRLF + 'c')).toBe(CRLF);
    expect(w.eolOf('a\nb')).toBe('\n');
    expect(w.eolOf('a' + CRLF + 'b' + CRLF + 'c\nd')).toBe(CRLF);
    expect(w.eolOf('a\nb\nc' + CRLF + 'd')).toBe('\n');
  });

  it('is none for a text without breaks, with a tie, or with lone CRs only',
    () => {
      expect(w.eolOf('one line')).toBe('');
      expect(w.eolOf('a\rb')).toBe('');
      expect(w.eolOf('a' + CRLF + 'b\nc')).toBe('');
      expect(w.eolOf('')).toBe('');
    });

  it('toEol gives every break of a text one convention', () => {
    expect(w.toEol('a' + CRLF + 'b\rc\nd', '\n')).toBe('a\nb\nc\nd');
    expect(w.toEol('a\nb\r\nc', CRLF)).toBe('a' + CRLF + 'b' + CRLF + 'c');
    expect(w.toEol('no break', CRLF)).toBe('no break');
  });
});

describe('where a new break takes its convention from', () => {
  it('the block itself when it has breaks of its own', () => {
    state.doc = DOC;
    expect(w.blockEol(DOC.blocks[1])).toBe(CRLF);
  });

  it('else its file — a one-line block of a CRLF file gets CRLF', () => {
    state.doc = DOC;
    expect(DOC.blocks[0].source.includes('\n')).toBe(false);
    expect(w.blockEol(DOC.blocks[0])).toBe(CRLF);
  });

  it('else the document, else LF', () => {
    state.doc = {main: 'b.tex',
      files: [{path: 'a.tex', lead: ''}, {path: 'b.tex', lead: ''}],
      blocks: [
        {id: 'x', file: 'a.tex', type: 'paragraph',
          source: 'L' + CRLF + 'M' + CRLF, sep: '\n'},
        {id: 'y', file: 'b.tex', type: 'paragraph', source: 'alone', sep: ''}]};
    expect(w.blockEol(state.doc.blocks[1])).toBe(CRLF);
    state.doc.blocks = [state.doc.blocks[1]];
    state.doc.files = [{path: 'b.tex', lead: ''}];
    expect(w.blockEol(state.doc.blocks[0])).toBe('\n');
  });

  it('a separator the client only estimated is not evidence', () => {
    // documents from a server that sends no sep: the estimate is LF
    // whatever the file has; only the lead speaks for the file then
    state.doc = {main: 'ch.tex', files: [{path: 'ch.tex', lead: LEAD}],
      blocks: [{id: 'x', file: 'ch.tex', source: 'a\r', start: 0, end: 2},
        {id: 'y', file: 'ch.tex', source: 'b\r', start: 4, end: 6}]};
    expect(w.sepAfterBlock(state.doc.blocks[0])).toBe('\n\n');
    expect(w.blockEol(state.doc.blocks[1])).toBe(CRLF);
    state.doc.files[0].lead = '';
    expect(w.blockEol(state.doc.blocks[1])).toBe('\n');
  });
});

describe('what a textarea hands back, in the file\'s line endings', () => {
  it('an untouched CRLF text comes back byte for byte', () => {
    const original = 'a' + CRLF + 'b' + CRLF + 'c';
    expect(w.withOriginalEol(LF_ONLY(original), original, CRLF)).toBe(original);
  });

  it('a typed break follows the convention, the other lines keep theirs',
    () => {
      const original = 'a' + CRLF + 'b' + CRLF + 'c';
      const typed = 'a\nB\nb\nc';            // "B" + Enter inside the line "b"
      expect(w.withOriginalEol(typed, original, CRLF))
        .toBe('a' + CRLF + 'B' + CRLF + 'b' + CRLF + 'c');
    });

  it('in a mixed text only the new lines get the convention', () => {
    const original = 'a' + CRLF + 'b\nc';    // one stray LF, the rest CRLF
    const typed = 'a\nB\nb\nc\nd';
    expect(w.withOriginalEol(typed, original, CRLF))
      .toBe('a' + CRLF + 'B' + CRLF + 'b\nc' + CRLF + 'd');
  });

  it('a break added at the end, one taken off the end', () => {
    expect(w.withOriginalEol('a\nb\n', 'a' + CRLF + 'b', CRLF))
      .toBe('a' + CRLF + 'b' + CRLF);
    expect(w.withOriginalEol('a\nb', 'a' + CRLF + 'b' + CRLF, CRLF))
      .toBe('a' + CRLF + 'b');
  });

  it('a deleted line does not disturb the lines after it', () => {
    expect(w.withOriginalEol('a\nc', 'a' + CRLF + 'b\nc', CRLF))
      .toBe('a' + CRLF + 'c');
  });

  it('text that still carries CRLF is read the same way', () => {
    const typed = 'a' + CRLF + 'B' + CRLF + 'b' + CRLF + 'c';
    expect(w.withOriginalEol(typed, 'a' + CRLF + 'b' + CRLF + 'c', CRLF))
      .toBe(typed);
  });

  it('a very long text skips the alignment: every break takes the convention',
    () => {
      const lines = n => Array.from({length: n}, (_, i) => 'line ' + i);
      const original = lines(4000).join('\n') + '\n' + 'x\ry';  // one stray break
      const typed = LF_ONLY(original);
      const out = w.withOriginalEol(typed, original, CRLF);
      expect(out.replace(/\r\n/g, '\n')).toBe(typed);
      // nothing kept: the stray lone \r is a CRLF now too
      expect(out.endsWith('x' + CRLF + 'y')).toBe(true);
      expect(out.replace(/\r\n/g, '').includes('\r')).toBe(false);
      expect(out.replace(/\r\n/g, '').includes('\n')).toBe(false);
    });
});

describe('what a textarea shows for a block, and back', () => {
  it('not the empty last line a CRLF block\'s lone \\r would turn into', () => {
    expect(w.blockToTa(PARA)).toBe('First line.\nSecond line.');
    expect(w.blockToTa(HEAD)).toBe(BS + 'section{One}');
  });

  it('the lone \\r comes back after whatever is now the last line', () => {
    expect(w.taToBlock('First line.\nSecond line.\nTyped', PARA, CRLF))
      .toBe('First line.' + CRLF + 'Second line.' + CRLF + 'Typed\r');
    expect(w.taToBlock(w.blockToTa(PARA), PARA, CRLF)).toBe(PARA);
    // an Enter at the very end is a new, empty last line — not the artifact
    expect(w.taToBlock(w.blockToTa(PARA) + '\n', PARA, CRLF))
      .toBe('First line.' + CRLF + 'Second line.' + CRLF + '\r');
    expect(w.taToBlock(BS + 'section{Two}', HEAD, CRLF))
      .toBe(BS + 'section{Two}\r');
  });
});

describe('every editor writes the file\'s line endings', () => {
  it('reflowLongLines wraps with the given convention', () => {
    const long = 'word '.repeat(30).trim();     // one line, 149 characters
    const out = w.reflowLongLines(long, 120, CRLF);
    expect(out.replace(/\r\n/g, ' ')).toBe(long);
    expect(out.split(CRLF).length).toBe(2);
    expect(w.reflowLongLines(long, 120, '\n').split('\n').length).toBe(2);
  });

  it('rebuildListSource joins the items with it', () => {
    // the first item keeps joining the \begin line, as it always did
    const src = BS + 'begin{itemize}' + CRLF + BS + 'item a' + CRLF +
      BS + 'end{itemize}' + '\r';
    expect(w.rebuildListSource(src, ['x', 'y'], CRLF)).toBe(
      BS + 'begin{itemize}' + BS + 'item x' + CRLF + BS + 'item y' +
      CRLF + BS + 'end{itemize}' + '\r');
  });

  it('serializeTableRich joins the rows with it', () => {
    const m = w.parseTableRich(BS + 'begin{tabular}{ll}\nAlpha & Beta ' +
      BS + BS + '\n' + BS + 'end{tabular}');
    expect(w.serializeTableRich(m, CRLF)).toBe(BS + 'begin{tabular}{ll}' + CRLF +
      'Alpha & Beta ' + BS + BS + CRLF + BS + 'end{tabular}');
  });

  it('the block editor: an untouched CRLF block is not saved', async () => {
    state.doc = DOC;
    state.project = 'p1';
    w.applyDoc(DOC);
    const {sends, restore} = stubServer();
    w.reallyOpenEditor(w.blockById('p'));
    const ta = doc.querySelector('.block[data-id="p"] .editor textarea');
    expect(ta.value).toBe('First line.\nSecond line.');
    await doc.querySelector('.block[data-id="p"] .editor .edbtn.primary').onclick();
    expect(sends).toEqual([]);
    restore();
  });

  it('the block editor: a line typed in between is saved with CRLF', async () => {
    state.doc = DOC;
    state.project = 'p1';
    w.applyDoc(DOC);
    const {sends, restore} = stubServer();
    w.reallyOpenEditor(w.blockById('p'));
    const ta = doc.querySelector('.block[data-id="p"] .editor textarea');
    ta.value = 'First line.\nTyped in between.\nSecond line.';
    await doc.querySelector('.block[data-id="p"] .editor .edbtn.primary').onclick();
    expect(sends[0].url).toContain('/block/p/save');
    expect(sends[0].body.source).toBe('First line.' + CRLF +
      'Typed in between.' + CRLF + 'Second line.' + '\r');
    restore();
  });

  it('the section editor: an untouched CRLF section is not saved, a typed one is saved with CRLF',
    async () => {
      state.doc = DOC;
      state.project = 'p1';
      w.applyDoc(DOC);
      const source = HEAD + HEAD_SEP + PARA;      // ends in the paragraph's lone \r
      const section = {file: 'ch.tex', start: LEAD.length,
        end: LEAD.length + source.length, source, ids: ['h', 'p'],
        heading_id: 'h', level: 1, title: 'One'};
      const {sends, restore} = stubServer({'/section': section});
      w.reallyOpenEditor(w.blockById('h'));
      await button(doc.querySelector('.block[data-id="h"] .editor'),
        'Edit whole section').onclick();
      const editor = () => doc.querySelector('.block[data-id="h"] .editor');
      const ta = editor().querySelector('textarea');
      expect(ta.value).toBe(LF_ONLY(source).slice(0, -1));
      await editor().querySelector('.edbtn.primary').onclick();     // untouched
      expect(sends).toEqual([]);
      // it closed unsaved: open it again, type a line and save
      w.reallyOpenEditor(w.blockById('h'));
      await button(editor(), 'Edit whole section').onclick();
      const ta2 = editor().querySelector('textarea');
      ta2.value = ta2.value.replace('Second line.', 'Second line.\nTyped');
      await editor().querySelector('.edbtn.primary').onclick();
      expect(sends[0].url).toContain('/section/save');
      expect(sends[0].body.source).toBe(HEAD + HEAD_SEP +
        'First line.' + CRLF + 'Second line.' + CRLF + 'Typed\r');
      restore();
    });

  it('the equation editor saves a CRLF equation with CRLF, its indentation intact',
    async () => {
      const src = BS + 'begin{equation}' + CRLF + '  e^{i' + BS + 'pi} + 1 = 0' +
        CRLF + BS + 'end{equation}' + '\r';
      state.doc = {...DOC, blocks: [...DOC.blocks,
        {id: 'm', file: 'ch.tex', type: 'math', source: src, sep: '\n',
          meta: {wrap: 'env:equation'}}]};
      state.project = 'p1';
      w.applyDoc(state.doc);
      const {sends, restore} = stubServer();
      w.reallyOpenEditor(w.blockById('m'));
      const editor = doc.querySelector('.block[data-id="m"] .editor');
      // the visual editor opens first when MathLive is there — the source pane is what a test can type into
      await button(editor, 'LaTeX source').onclick();
      const ta = editor.querySelector('textarea');
      // the body's indentation is what the file has, not something to drop
      // (register #28)
      expect(ta.value).toBe('  e^{i' + BS + 'pi} + 1 = 0');
      ta.value += ' TYPED';
      await editor.querySelector('.edbtn.primary').onclick();
      expect(sends[0].body.source).toBe(BS + 'begin{equation}' + CRLF +
        '  e^{i' + BS + 'pi} + 1 = 0 TYPED' + CRLF + BS + 'end{equation}' + '\r');
      restore();
    });

  it('an untouched equation is not saved', async () => {
    const src = BS + 'begin{equation}' + CRLF + '  e^{i' + BS + 'pi} + 1 = 0' +
      CRLF + BS + 'end{equation}' + '\r';
    state.doc = {...DOC, blocks: [...DOC.blocks,
      {id: 'm', file: 'ch.tex', type: 'math', source: src, sep: '\n',
        meta: {wrap: 'env:equation'}}]};
    state.project = 'p1';
    w.applyDoc(state.doc);
    const {sends, restore} = stubServer();
    w.reallyOpenEditor(w.blockById('m'));
    const editor = doc.querySelector('.block[data-id="m"] .editor');
    await button(editor, 'LaTeX source').onclick();
    await editor.querySelector('.edbtn.primary').onclick();
    expect(sends).toEqual([]);
    expect(doc.querySelector('.block[data-id="m"] .editor')).toBe(null);
    restore();
  });

  // the harness registers a math-field stub, so every editor here opens
  // in MathLive's visual mode; its value is a plain property, which is all
  // the untouched check needs (a real MathLive field serializes what it
  // shows — the untouched check compares against what was set)
  it('an untouched visual equation editor writes the block\'s own source',
    async () => {
      const src = BS + 'begin{equation}' + CRLF + '  e^{i' + BS + 'pi} + 1 = 0' +
        CRLF + BS + 'end{equation}' + '\r';
      state.doc = {...DOC, blocks: [...DOC.blocks,
        {id: 'm', file: 'ch.tex', type: 'math', source: src, sep: '\n',
          meta: {wrap: 'env:equation'}}]};
      state.project = 'p1';
      w.applyDoc(state.doc);
      const {sends, restore} = stubServer();
      w.reallyOpenEditor(w.blockById('m'));
      const editor = doc.querySelector('.block[data-id="m"] .editor');
      expect(editor.querySelector('math-field')).not.toBe(null);   // visual mode
      await editor.querySelector('.edbtn.primary').onclick();
      expect(sends).toEqual([]);
      expect(doc.querySelector('.block[data-id="m"] .editor')).toBe(null);
      restore();
    });

  it('a visual equation edited by hand is saved as MathLive serialized it',
    async () => {
      const src = BS + 'begin{equation}' + CRLF + '  e^{i' + BS + 'pi} + 1 = 0' +
        CRLF + BS + 'end{equation}' + '\r';
      state.doc = {...DOC, blocks: [...DOC.blocks,
        {id: 'm', file: 'ch.tex', type: 'math', source: src, sep: '\n',
          meta: {wrap: 'env:equation'}}]};
      state.project = 'p1';
      w.applyDoc(state.doc);
      const {sends, restore} = stubServer();
      w.reallyOpenEditor(w.blockById('m'));
      const editor = doc.querySelector('.block[data-id="m"] .editor');
      editor.querySelector('math-field').value = 'x + 1';
      await editor.querySelector('.edbtn.primary').onclick();
      expect(sends[0].body.source).toBe(BS + 'begin{equation}' + CRLF +
        'x + 1' + CRLF + BS + 'end{equation}' + '\r');
      restore();
    });

  it('the table editor saves its grid with CRLF, the last line keeping its lone \\r',
    async () => {
      const src = BS + 'begin{tabular}{ll}' + CRLF + 'Alpha & Beta ' + BS + BS +
        CRLF + BS + 'end{tabular}' + '\r';
      state.doc = {...DOC, blocks: [...DOC.blocks,
        {id: 't', file: 'ch.tex', type: 'table', source: src, sep: '\n'}]};
      state.project = 'p1';
      w.applyDoc(state.doc);
      const {sends, restore} = stubServer();
      w.reallyOpenEditor(w.blockById('t'));
      const editor = doc.querySelector('.block[data-id="t"] .editor');
      const cell = editor.querySelector('td textarea');
      cell.value = 'ALPHA';
      cell.dispatchEvent(new w.Event('input', {bubbles: true}));
      await editor.querySelector('.edbtn.primary').onclick();
      expect(sends[0].body.source).toBe(BS + 'begin{tabular}{ll}' + CRLF +
        'ALPHA & Beta ' + BS + BS + CRLF + BS + 'end{tabular}' + '\r');
      restore();
    });

  it('the table quick edit saves with CRLF too', async () => {
    const src = BS + 'begin{tabular}{ll}' + CRLF + 'Alpha & Beta ' + BS + BS +
      CRLF + BS + 'end{tabular}' + '\r';
    const block = {id: 't', file: 'ch.tex', type: 'table', source: src, sep: '\n'};
    state.doc = {...DOC, blocks: [...DOC.blocks, block]};
    state.project = 'p1';
    const model = w.parseTableRich(src);
    w.__tq = {block, model, original: w.serializeTableRich(model)};
    w.eval('tableQuickRef = {id: "t", block: window.__tq.block, ' +
      'model: window.__tq.model, root: null, original: window.__tq.original}');
    const {sends, restore} = stubServer();
    model.rows[0].cells[0].text = 'ALPHA';
    w.commitTableQuick();
    await flush();
    expect(sends[0].body.source).toBe(BS + 'begin{tabular}{ll}' + CRLF +
      'ALPHA & Beta ' + BS + BS + CRLF + BS + 'end{tabular}' + '\r');
    restore();
    delete w.__tq;
  });

  it('the list quick edit saves with CRLF too', async () => {
    const src = BS + 'begin{itemize}' + CRLF + BS + 'item one' + CRLF +
      BS + 'item two' + CRLF + BS + 'end{itemize}' + '\r';
    const block = {id: 'l', file: 'ch.tex', type: 'list', source: src, sep: '\n'};
    state.doc = {...DOC, blocks: [...DOC.blocks, block]};
    state.project = 'p1';
    const ul = doc.createElement('ul');
    ul.id = 'lq-ul';
    for (const t of ['one', 'TWO']) {
      const li = doc.createElement('li');
      li.textContent = t;
      li.setAttribute('contenteditable', 'true');   // what the quick edit selects
      ul.append(li);
    }
    doc.body.append(ul);
    w.__lq = {block, src};
    w.eval('listQuickRef = {id: "l", block: window.__lq.block, ' +
      'ul: document.getElementById("lq-ul"), src: window.__lq.src, env: "itemize"}');
    const {sends, restore} = stubServer();
    w.commitListQuick();
    await flush();
    // the first item keeps joining the \begin line, as it always did
    expect(sends[0].body.source).toBe(BS + 'begin{itemize}' + BS + 'item one' +
      CRLF + BS + 'item TWO' + CRLF + BS + 'end{itemize}' + '\r');
    restore();
    ul.remove();
    delete w.__lq;
  });

  it('an inserted template takes the convention of the block it follows',
    async () => {
      state.doc = DOC;
      state.project = 'p1';
      const {sends, restore} = stubServer();
      w.showInsertMenu(DOC.blocks[1], {clientX: 10, clientY: 10});
      await button(doc.getElementById('insertmenu'), 'Itemized list').onclick();
      expect(sends[0].url).toContain('/block/insert');
      expect(sends[0].body.after).toBe('p');
      expect(sends[0].body.source).toBe(BS + 'begin{itemize}' + CRLF +
        '  ' + BS + 'item First point' + CRLF + '  ' + BS + 'item Second point' +
        CRLF + BS + 'end{itemize}');
      restore();
    });

  it('the raw file editor leaves an untouched CRLF file alone and saves a typed word with CRLF around it',
    async () => {
      state.doc = DOC;
      state.project = 'p1';
      const {sends, restore} = stubServer({'/file?path=': {source: FILE}});
      await w.openRaw('ch.tex');
      let overlay = doc.getElementById('rawoverlay');
      await overlay.querySelector('.edbtn.primary').onclick();
      expect(sends).toEqual([]);
      expect(doc.getElementById('rawoverlay')).toBe(null);

      await w.openRaw('ch.tex');
      overlay = doc.getElementById('rawoverlay');
      const ta = overlay.querySelector('textarea');
      const at = ta.value.indexOf('Second line.');
      ta.value = ta.value.slice(0, at) + 'Typed\n' + ta.value.slice(at);
      await overlay.querySelector('.edbtn.primary').onclick();
      expect(sends[0].url).toContain('/file');
      expect(sends[0].body.source).toBe(
        LEAD + HEAD + HEAD_SEP + 'First line.' + CRLF + 'Typed' + CRLF +
        'Second line.' + '\r' + PARA_SEP);
      restore();
    });
});

describe('the inline editor', () => {
  // U+2028, how a typed break is carried — read per test, so that a client
  // without it fails these tests and not the whole file
  const CE_BREAK = () => w.eval('CE_BREAK');
  const open = id => {
    state.doc = DOC;
    state.project = 'p1';
    w.applyDoc(DOC);
    w.reallyOpenInlineEdit(w.blockById(id));
    return state.inlineEdit;
  };
  // what the browser does to the DOM on a keystroke: text lands in the node
  const type = (node, offset, text) => {
    node.nodeValue = node.nodeValue.slice(0, offset) + text +
      node.nodeValue.slice(offset);
  };
  const enter = ref => ref.ec.dispatchEvent(new w.KeyboardEvent('keydown',
    {key: 'Enter', bubbles: true, cancelable: true}));
  const caretAtEnd = node => {
    realSelection = w.getSelection;
    caretIn(node, node.nodeValue.length);
  };

  it('shows a CRLF block without the lone \\r it ends in — no trailing space',
    () => {
      const ref = open('p');
      expect(ref.source).toBe('First line.' + CRLF + 'Second line.');
      expect(ref.ec.textContent).toBe('First line. Second line.');
      expect(ref.original).toBe(PARA);
      w.cancelInlineEdit();
    });

  it('a break typed with Enter is not a raw newline, which the browser would rewrite',
    () => {
      const ref = open('p');
      const node = ref.ec.querySelector('span[data-s0]').firstChild;
      caretAtEnd(node);
      enter(ref);
      expect(node.nodeValue).toBe('First line. Second line.' + CE_BREAK());
      expect(node.nodeValue.includes('\n')).toBe(false);
      w.cancelInlineEdit();
    });

  it('it reaches the source as the block\'s convention, the lone \\r following it',
    async () => {
      const ref = open('p');
      const node = ref.ec.querySelector('span[data-s0]').firstChild;
      caretAtEnd(node);
      enter(ref);
      type(node, node.nodeValue.length, 'Typed after Enter');
      ref.ec.dispatchEvent(new w.Event('input', {bubbles: true}));
      expect(ref.source).toBe('First line.' + CRLF + 'Second line.' + CRLF +
        'Typed after Enter');
      const {sends, restore} = stubServer();
      await w.commitInlineEdit();
      expect(sends[0].url).toContain('/block/p/save');
      expect(sends[0].body.source).toBe('First line.' + CRLF + 'Second line.' +
        CRLF + 'Typed after Enter\r');
      restore();
    });

  it('in a one-line block of a CRLF file, the typed break is CRLF too', async () => {
    const ref = open('one');
    const node = ref.ec.querySelector('span[data-s0]').firstChild;
    expect(node.nodeValue).toBe('Only line.');     // no trailing space
    caretAtEnd(node);
    enter(ref);
    type(node, node.nodeValue.length, 'Typed');
    ref.ec.dispatchEvent(new w.Event('input', {bubbles: true}));
    const {sends, restore} = stubServer();
    await w.commitInlineEdit();
    expect(sends[0].body.source).toBe('Only line.' + CRLF + 'Typed\r');
    restore();
  });

  it('saved untouched, the block keeps its lone \\r and nothing is written',
    async () => {
      open('p');
      const {sends, restore} = stubServer();
      await w.commitInlineEdit();
      expect(sends).toEqual([]);
      restore();
    });

  it('a typed break right before an existing one collapses into it', () => {
    // the mapping hands a typed break on as CE_BREAK; one break in, one out
    expect(w.ceUnmapText('a' + CRLF + 'b', 'a' + CE_BREAK() + ' b', 'a b'))
      .toBe('a' + CE_BREAK() + 'b');
    expect(w.ceUnmapText('ab', 'a' + CE_BREAK() + 'b', 'ab'))
      .toBe('a' + CE_BREAK() + 'b');
    // the read-back writes it as the block's convention
    const ref = open('p');
    const node = ref.ec.querySelector('span[data-s0]').firstChild;
    // the caret right before the display space of the existing break
    realSelection = w.getSelection;
    caretIn(node, 'First line.'.length);
    enter(ref);
    expect(w.ceSourceFromDom(ref)).toBe(PARA.replace(/\r$/, ''));
    w.cancelInlineEdit();
  });

  it('a multi-line paste is handed on with its breaks as spaces', () => {
    const ref = open('p');
    const calls = [];
    w.document.execCommand = (cmd, show, text) => calls.push([cmd, text]);
    const ev = new w.Event('paste', {bubbles: true, cancelable: true});
    ev.clipboardData = {getData: () => 'pasted one\npasted two\n'};
    ref.ec.dispatchEvent(ev);
    delete w.document.execCommand;
    expect(calls).toEqual([['insertText', 'pasted one pasted two ']]);
    w.cancelInlineEdit();
  });
});

describe('the raw column', () => {
  const enter = seg => seg.dispatchEvent(new w.KeyboardEvent('keydown',
    {key: 'Enter', bubbles: true, cancelable: true}));
  const paste = (seg, text) => {
    const ev = new w.Event('paste', {bubbles: true, cancelable: true});
    ev.clipboardData = {getData: () => text};
    seg.dispatchEvent(ev);
  };
  const segment = (b, first) => {
    const seg = w.rawSeg(b, first, false);
    doc.body.append(seg);
    seg._expanded = true;                 // what the mousedown handler does
    seg.textContent = seg._realSrc;
    return seg;
  };

  it('Enter writes the segment\'s convention, not a bare LF', () => {
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    realSelection = w.getSelection;
    const node = seg.firstChild;
    caretIn(node, node.nodeValue.length);
    enter(seg);
    expect(seg.textContent).toBe(seg._realSrc + CRLF);
    state.sbsFiles.delete('ch.tex');
  });

  it('in a file without any break, Enter writes LF', () => {
    state.doc = {main: 'ch.tex', files: [{path: 'ch.tex', lead: ''}],
      blocks: [{id: 'x', file: 'ch.tex', type: 'paragraph',
        source: 'Only line.', sep: ''}]};
    const seg = segment(state.doc.blocks[0], true);
    realSelection = w.getSelection;
    const node = seg.firstChild;
    caretIn(node, 2);
    enter(seg);
    expect(seg.textContent).toBe('On' + '\n' + 'ly line.');
    state.sbsFiles.delete('ch.tex');
  });

  it('a multi-line paste keeps its breaks, in the convention', () => {
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    realSelection = w.getSelection;
    const node = seg.firstChild;
    const real = seg._realSrc;
    caretIn(node, real.indexOf('One'));
    // whatever the clipboard carries: LF, CRLF, a lone CR
    paste(seg, 'pasted one\npasted two\r\npasted three\rfour');
    const ins = 'pasted one' + CRLF + 'pasted two' + CRLF + 'pasted three' +
      CRLF + 'four';
    expect(seg.textContent).toBe(real.slice(0, real.indexOf('One')) + ins +
      real.slice(real.indexOf('One')));
    state.sbsFiles.delete('ch.tex');
  });

  it('a single-line paste still goes through the editing command', () => {
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    realSelection = w.getSelection;
    const node = seg.firstChild;
    caretIn(node, 0);
    const calls = [];
    w.document.execCommand = (cmd, show, text) => {
      calls.push([cmd, text]);
      node.nodeValue = text + node.nodeValue;
    };
    paste(seg, 'pasted');
    delete w.document.execCommand;
    expect(calls).toEqual([['insertText', 'pasted']]);
    expect(seg.textContent).toBe('pasted' + seg._realSrc);
    state.sbsFiles.delete('ch.tex');
  });

  it('lines a drop or dictation leaves as <div>s become the file\'s breaks', () => {
    // what an insertion by another way leaves behind: the editing command's
    // block elements, whose boundaries textContent drops — the lines came
    // back joined (register #29). The input event flattens them
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    seg.textContent = '';
    for (const t of ['dropped one', 'dropped two']) {
      const d = doc.createElement('div');
      d.textContent = t;
      seg.append(d);
    }
    seg.dispatchEvent(new w.Event('input', {bubbles: true}));
    expect(seg.textContent).toBe('dropped one' + CRLF + 'dropped two');
    state.sbsFiles.delete('ch.tex');
  });

  it('an empty line between the <div>s keeps its break (the placeholder <br>)', () => {
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    seg.textContent = '';
    for (const kids of [['first'], ['BR'], ['last']]) {
      const d = doc.createElement('div');
      if (kids[0] === 'BR') d.append(doc.createElement('br'));
      else d.textContent = kids[0];
      seg.append(d);
    }
    seg.dispatchEvent(new w.Event('input', {bubbles: true}));
    expect(seg.textContent).toBe('first' + CRLF + CRLF + 'last');
    state.sbsFiles.delete('ch.tex');
  });

  it('a <br> between plain text becomes a break too', () => {
    state.doc = DOC;
    const seg = segment(DOC.blocks[0], true);
    seg.textContent = '';
    seg.append('one');
    seg.append(doc.createElement('br'));
    seg.append('two');
    seg.dispatchEvent(new w.Event('input', {bubbles: true}));
    expect(seg.textContent).toBe('one' + CRLF + 'two');
    state.sbsFiles.delete('ch.tex');
  });
});

describe('the align-line-endings command', () => {
  it('sends the command and names the files it aligned', async () => {
    state.doc = DOC;
    state.project = 'p1';
    const {sends, restore} = stubServer({}, {'/align-line-endings': {
      changed: [{path: 'ch.tex', eol: CRLF}], doc: DOC}});
    await w.alignEol();
    expect(sends[0].url).toContain('/align-line-endings');
    const t = doc.getElementById('toast').textContent;
    expect(t).toContain('ch.tex');
    expect(t).toContain('CRLF');
    restore();
  });

  it('says there is nothing to align when every file is consistent', async () => {
    state.doc = DOC;
    state.project = 'p1';
    const {sends, restore} = stubServer({}, {'/align-line-endings': {
      changed: [], doc: DOC}});
    await w.alignEol();
    expect(sends[0].url).toContain('/align-line-endings');
    expect(doc.getElementById('toast').textContent).toContain('consistent');
    restore();
  });
});
