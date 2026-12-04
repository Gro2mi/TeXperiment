// raw side blank-line collapse: the segment displays a shortened copy,
// keeps the real source for saves, expands on mousedown, collapses back
// on blur while the file is clean
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
// jsdom lacks the CSS namespace and (in the node scope) event constructors
if (!w.CSS) w.CSS = {escape: s => s};
const ME = w.MouseEvent, FE = w.FocusEvent;
const state = w.eval('state');
const BS = String.fromCharCode(92);

function makeSeg(source) {
  state.doc = {blocks: [{id: 'b1', type: 'paragraph', file: 'm.tex',
    source}]};
  return w.rawSeg(state.doc.blocks[0], true, true);
}

const SRC = 'Before.' + BS + 'par' + '\n\n\n\n\n' + 'After the gap.' + BS + 'par';

describe('raw segment blank-line collapse', () => {
  it('displays collapsed runs (one blank line kept), keeps _realSrc', () => {
    const seg = makeSeg(SRC);
    expect(seg.textContent).toBe(
      'Before.' + BS + 'par' + '\n\n' + 'After the gap.' + BS + 'par');
    expect(seg._realSrc).toBe(SRC);
    expect(seg._expanded).toBe(false);
  });

  it('mousedown expands to the real source', () => {
    const seg = makeSeg(SRC);
    const r = seg.getBoundingClientRect();
    seg.dispatchEvent(new ME('mousedown',
      {bubbles: true, clientX: r.left + 10, clientY: r.top + 5}));
    expect(seg.textContent).toBe(SRC);
    expect(seg._expanded).toBe(true);
  });

  it('blur collapses back while the file is clean', () => {
    const seg = makeSeg(SRC);
    seg.dispatchEvent(new ME('mousedown',
      {bubbles: true, clientX: r0().x, clientY: r0().y}));
    function r0() { return {x: 10, y: 10}; }
    seg.dispatchEvent(new FE('blur'));
    expect(seg.textContent).toBe(
      'Before.' + BS + 'par' + '\n\n' + 'After the gap.' + BS + 'par');
    expect(seg._expanded).toBe(false);
  });

  it('rawFileText prefers _realSrc for collapsed segments', () => {
    state.doc = {blocks: [
      {id: 'b1', type: 'paragraph', file: 'm.tex', source: SRC},
      {id: 'b2', type: 'comment', file: 'm.tex', source: '% end'},
    ]};
    const seg = w.rawSeg(state.doc.blocks[0], true, false);
    const seg2 = w.rawSeg(state.doc.blocks[1], false, true);
    w.document.body.append(seg, seg2);   // segsOfFile queries the DOM
    // collapsed seg + a second seg (no blank runs: display == real)
    const texts = w.rawFileText('m.tex');
    expect(texts).toBe(SRC + '% end');
    seg.remove();
    seg2.remove();
  });
});

// regression (register #14): a background re-render (proof check, git
// marks, a watcher reload, the load-time chains) rebuilds every raw
// segment. What the user has in the focused segment must come back with
// it — focus, caret, the expanded state, an open completion popup — and
// the caret the mousedown handler places in the next frame must not move
// once typing has started.
describe('raw segments survive a re-render (register #14)', () => {
  const doc = w.document;
  const type = (seg, text) => {
    seg.textContent = text;
    seg.dispatchEvent(new w.Event('input', {bubbles: true}));
  };
  const click = seg => seg.dispatchEvent(new ME('mousedown',
    {bubbles: true, clientX: 10, clientY: 10}));
  const oneBlock = source => {
    state.doc = {blocks: [{id: 'b1', type: 'paragraph', file: 'm.tex', source}]};
    state.sbsFiles.delete('m.tex');
  };
  // a stand-in selection that records every range the app places
  const fakeSelection = placed => () => ({
    rangeCount: 1, isCollapsed: true, removeAllRanges() {},
    addRange: r => placed.push({node: r.startContainer, off: r.startOffset}),
    getRangeAt: () => ({getBoundingClientRect: () => ({left: 0, bottom: 0})}),
  });
  // frames scheduled by earlier tests may still fire: only the ranges
  // placed inside THIS segment count
  const placedIn = (placed, seg) => placed.filter(p => seg.contains(p.node));

  it('a tracked segment that was expanded is restored expanded — a later mousedown keeps its text', () => {
    // the text came back through the restore, but _expanded did not: the
    // next mousedown into the segment "expanded" it again, which replaced
    // the edited text with the block's original source
    oneBlock('Hello world.');
    const seg = w.rawSeg(state.doc.blocks[0], true, true);
    doc.body.append(seg);
    click(seg);
    type(seg, 'Hello edited world.');
    expect(state.sbsFiles.has('m.tex')).toBe(true);
    const keep = w.harvestRawKeep();
    seg.remove();
    const seg2 = w.rawSeg(state.doc.blocks[0], true, true);
    doc.body.append(seg2);
    w.restoreRawKeep(keep);
    expect(seg2.textContent).toBe('Hello edited world.');
    expect(seg2._expanded).toBe(true);
    click(seg2);
    expect(seg2.textContent).toBe('Hello edited world.');
    seg2.remove();
    state.sbsFiles.delete('m.tex');
  });

  it('a collapsed segment is still restored collapsed (it expands on its next mousedown)', () => {
    oneBlock(SRC);
    const seg = w.rawSeg(state.doc.blocks[0], true, true);
    doc.body.append(seg);
    type(seg, seg._dispSrc);               // another segment of the file was edited
    const keep = w.harvestRawKeep();
    seg.remove();
    const seg2 = w.rawSeg(state.doc.blocks[0], true, true);
    doc.body.append(seg2);
    w.restoreRawKeep(keep);
    expect(seg2._expanded).toBe(false);
    click(seg2);
    expect(seg2.textContent).toBe(SRC);
    seg2.remove();
    state.sbsFiles.delete('m.tex');
  });

  describe('the caret frame after a mousedown', () => {
    // the mousedown handler expands the segment and puts the caret on the
    // clicked line in the NEXT FRAME. The frame can land after a keystroke
    // (a slow machine, a long task): moving the caret then split what was
    // typed — "\se" ended up as "\" where the click was and "se" on the
    // clicked line, and the completion popup never appeared
    let real, placed;
    beforeEach(() => {
      placed = [];
      real = w.getSelection;
      w.getSelection = fakeSelection(placed);
    });
    afterEach(() => { w.getSelection = real; });

    it('does not move the caret once typing has started', async () => {
      oneBlock(SRC);
      const seg = w.rawSeg(state.doc.blocks[0], true, true);
      doc.body.append(seg);
      click(seg);
      type(seg, 'X' + SRC);                // the keystroke lands before the frame
      await new Promise(r => setTimeout(r, 60));
      expect(placedIn(placed, seg).length).toBe(0);
      seg.remove();
      state.sbsFiles.delete('m.tex');
    });

    it('does not move the caret once the segment left the DOM (a re-render rebuilt it)', async () => {
      oneBlock(SRC);
      const seg = w.rawSeg(state.doc.blocks[0], true, true);
      doc.body.append(seg);
      click(seg);
      seg.remove();                        // renderContent wiped the column
      await new Promise(r => setTimeout(r, 60));
      expect(placedIn(placed, seg).length).toBe(0);
    });

    it('still puts the caret on the clicked line when nothing was typed', async () => {
      oneBlock(SRC);
      const seg = w.rawSeg(state.doc.blocks[0], true, true);
      doc.body.append(seg);
      click(seg);
      await new Promise(r => setTimeout(r, 60));
      const p = placedIn(placed, seg);
      expect(p.length).toBe(1);
      expect(p[0] ? [p[0].node === seg.firstChild, p[0].off] : []).toEqual([true, 0]);
      seg.remove();
    });
  });

  describe('the focused segment across renderContent', () => {
    let realSel, realFocus, placed, focused;
    beforeEach(() => {
      placed = [];
      focused = [];
      realSel = w.getSelection;
      realFocus = w.HTMLElement.prototype.focus;
      w.getSelection = fakeSelection(placed);
      // jsdom never focuses a contenteditable: record the call instead
      w.HTMLElement.prototype.focus = function () {
        if (this.classList.contains('sbsfileseg')) focused.push(this);
      };
      state.sbs = true;
      state.doc = {blocks: [
        {id: 'b1', type: 'paragraph', file: 'm.tex', source: 'First block of text.'},
        {id: 'b2', type: 'paragraph', file: 'm.tex', source: 'Second block.'},
      ]};
    });
    afterEach(() => {
      w.getSelection = realSel;
      w.HTMLElement.prototype.focus = realFocus;
      delete doc.activeElement;
      state.sbsFiles.delete('m.tex');
      state.sbs = false;
      doc.querySelector('#content').innerHTML = '';
    });

    const render = () => {
      w.renderContent();
      return doc.querySelector('.sbsfileseg[data-block-id="b1"]');
    };
    // the caret sits at off inside node (a text node of the segment)
    const careting = (node, off) => {
      // like the browser: a node that left the document is no longer the
      // active element — renderContent must capture before its wipe
      Object.defineProperty(doc, 'activeElement',
        {configurable: true, get: () => (node.isConnected ? node.parentElement : doc.body)});
      const sel = w.getSelection;
      w.getSelection = () => ({...sel(), anchorNode: node, anchorOffset: off});
    };

    it('an untouched but focused segment keeps its focus and caret (nothing is tracked before the first keystroke)', () => {
      const seg = render();
      click(seg);                          // expanded, focused — not typed into yet
      expect(state.sbsFiles.size).toBe(0);
      careting(seg.firstChild, 6);
      const seg2 = render();               // a marks refresh / a reload re-renders
      expect(seg2 !== seg).toBe(true);
      expect(seg2._expanded).toBe(true);
      expect(focused.length === 1 && focused[0] === seg2).toBe(true);
      const p = placedIn(placed, seg2);
      expect(p.length === 1 && p[0].node === seg2.firstChild && p[0].off === 6)
        .toBe(true);
    });

    it('focus elsewhere (a button, the body) keeps the re-render hands-off', () => {
      render();
      careting(doc.body, 0);
      const seg2 = render();
      expect(seg2._expanded).toBe(false);
      expect(focused.length).toBe(0);
      expect(placedIn(placed, seg2).length).toBe(0);
    });

    it('a tracked file\'s unsaved edits come back (they used to be rebuilt from the saved document)', () => {
      // the keep was captured after the wipe — the old segments were
      // already gone — so every marks-only re-render (proof check, git
      // marks, bibliography) discarded whatever was typed in the raw column
      const seg = render();
      click(seg);
      type(seg, 'First typed block.');
      expect(state.sbsFiles.has('m.tex')).toBe(true);
      const seg2 = render();
      expect(seg2.textContent).toBe('First typed block.');
      expect(seg2._expanded).toBe(true);
    });
  });
});
