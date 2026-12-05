// refreshGit vs the block-level git view: the per-block stage buttons
// and the inline diff marks live in the rendered blocks, which are NOT
// part of the git panel's signature. Every answer that changes the block
// diff must reach the blocks, whether or not it changes what the panel
// shows — a block newly edited in a file that is already listed as
// changed, a re-edit of an already-changed block (its word marks must
// follow), a file staged from the panel (its blocks' buttons flip), and
// the recovery from a failed /git/blockdiffs answer, which is not an
// answer: the last known diffs stay until one replaces them
// (TESTING.md #22)
import {beforeEach, describe, expect, it} from 'vitest';
import {loadApp} from './helpers/load-app.js';

const w = loadApp();
// the boot chain (empty project list → no project) runs on microtasks;
// let it finish before the state is set up by hand
await new Promise(r => setTimeout(r, 0));

const state = w.eval('state');
const block = id => w.document.querySelector(`.block[data-id="${id}"]`);
const hasWrap = id => !!(block(id) && block(id).querySelector('.stage-block-wrap'));
const isStaged = id =>
  !!(block(id) && block(id).querySelector('button.stage-block.staged'));
const addedText = id => (block(id) ? [...block(id).querySelectorAll('.git-add')] : [])
  .map(s => s.textContent).join('|');

const A = 'First paragraph edited here.';
const B = 'Second paragraph edited too.';
const DOC = {main: 'main.tex', files: [{path: 'ch.tex', encoding: 'utf-8'}],
  blocks: [
    {id: 'f0b0', file: 'ch.tex', type: 'paragraph', start: 0, end: A.length,
      source: A},
    {id: 'f0b1', file: 'ch.tex', type: 'paragraph',
      start: A.length + 1, end: A.length + 1 + B.length, source: B}]};
const edited = (src, word) => {
  const s = src.indexOf(word);
  return {kind: 'modified', adds: [{s, e: s + word.length}], dels: []};
};
const both = () => ({diffs: {f0b0: edited(A, 'First'), f0b1: edited(B, 'Second')},
  ghosts: []});
const firstOnly = () => ({diffs: {f0b0: edited(A, 'First')}, ghosts: []});

// ch.tex is listed as changed from the first answer on, as it is for
// every later edit inside it — the status payload is not what changes
const clean = {repo: true, branch: 'main', ahead: 0, behind: 0,
  has_remote: false, staged: [], unstaged: [], untracked: []};
const dirty = {...clean, unstaged: ['ch.tex']};
const staged = {...clean, staged: ['ch.tex']};
let status = dirty;
let postStatus = null;  // what a POST /git/<op> answers with
let diffs = {diffs: {}, ghosts: []};
let failBlockdiffs = false;
const reply = (body, code = 200) => ({ok: code < 400, status: code,
  json: async () => body, text: async () => JSON.stringify(body)});
w.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('/api/projects')) return reply([]);
  if (opts && opts.method === 'POST') return reply({status: postStatus || status});
  if (u.includes('/doc')) return reply(DOC);
  if (u.includes('/git/status')) return reply(status);
  if (u.includes('/git/blockdiffs')) {
    return failBlockdiffs ? reply({detail: 'git timed out'}, 503) : reply(diffs);
  }
  if (u.includes('/git/changes')) return reply({ids: Object.keys(diffs.diffs)});
  return reply({});
};

state.project = 'p1';
w.applyDoc(DOC);

// every test starts from the state a freshly loaded page is in
beforeEach(() => {
  w.eval('clearTimeout(gitTimer)'); // applyDoc schedules a refresh in 600 ms
  status = dirty;
  postStatus = null;
  diffs = {diffs: {}, ghosts: []};
  failBlockdiffs = false;
  state.git = null;
  state.gitChanged = new Set();
  state.gitDiff = {diffs: {}, ghosts: []};
  state._gitDiffSig = undefined;
  w.eval('_gitPanelSig = null');
  w.renderContent();
});

describe('the block-level git view follows every changed diff', () => {
  it('a block newly changed in an already-listed file gets its stage button',
    async () => {
      diffs = firstOnly();
      await w.refreshGit();
      expect(hasWrap('f0b0')).toBe(true);
      expect(hasWrap('f0b1'), 'untouched block has no button').toBe(false);
      diffs = both();
      await w.refreshGit();
      expect(hasWrap('f0b1'), 'the second block now has a diff').toBe(true);
    });

  it('re-editing an already-changed block refreshes its inline marks',
    async () => {
      diffs = firstOnly();
      await w.refreshGit();
      expect(addedText('f0b0')).toBe('First');
      diffs = {diffs: {f0b0: edited(A, 'edited')}, ghosts: []};
      await w.refreshGit();
      expect(addedText('f0b0'), 'marks follow the new diff').toBe('edited');
    });

  it('the panel itself is not rebuilt when its inputs did not change',
    async () => {
      diffs = firstOnly();
      await w.refreshGit();
      const row = w.document.querySelector('#gitpanel .gitrow');
      expect(!!row, 'the panel lists ch.tex').toBe(true);
      diffs = both();
      await w.refreshGit();
      expect(row === w.document.querySelector('#gitpanel .gitrow'),
        'the same row element survives the refresh').toBe(true);
      expect(hasWrap('f0b1')).toBe(true);
    });

  it('a diff answer that failed at boot is corrected by the next refresh',
    async () => {
      failBlockdiffs = true;
      await w.refreshGit();  // boot: the panel is built from nothing
      expect(hasWrap('f0b0'), 'nothing is known yet').toBe(false);
      failBlockdiffs = false;
      diffs = firstOnly();
      await w.refreshGit();
      expect(hasWrap('f0b0'), 'the good answer must reach the blocks').toBe(true);
    });

  it('a failed diff answer keeps the last known diffs', async () => {
    diffs = firstOnly();
    await w.refreshGit();
    expect(hasWrap('f0b0')).toBe(true);
    failBlockdiffs = true;
    status = {...dirty, untracked: ['new.tex']};  // the panel does change
    await w.refreshGit();
    expect(Object.keys(state.gitDiff.diffs),
      'a failed answer is not "nothing changed"').toEqual(['f0b0']);
    expect(hasWrap('f0b0'), 'the button stays').toBe(true);
  });

  it('staging a file from the panel flips its blocks\u2019 buttons at once',
    async () => {
      diffs = {...firstOnly(), staged: {f0b0: false}};
      await w.refreshGit();
      expect(!!block('f0b0').querySelector('button.stage-block')).toBe(true);
      expect(isStaged('f0b0')).toBe(false);
      diffs = {...firstOnly(), staged: {f0b0: true}};
      status = staged;
      await w.gitPaths('stage', ['ch.tex']);
      expect(isStaged('f0b0'),
        'the block button shows the staged state without waiting for a refresh')
        .toBe(true);
    });

  it('after a commit the old marks clear even if the diff answer fails',
    async () => {
      diffs = firstOnly();
      status = staged;
      await w.refreshGit();
      expect(hasWrap('f0b0')).toBe(true);
      failBlockdiffs = true;
      postStatus = clean;
      const ta = w.document.createElement('textarea');
      ta.value = 'e2e commit';
      await w.gitCommit(ta);
      expect(hasWrap('f0b0'), 'the committed block is no longer shown as changed')
        .toBe(false);
    });

  it('after a discard the old marks clear even if the diff answer fails',
    async () => {
      diffs = firstOnly();
      await w.refreshGit();
      expect(hasWrap('f0b0')).toBe(true);
      w.confirm = () => true;
      failBlockdiffs = true;
      postStatus = clean;
      await w.gitDiscard(['ch.tex']);
      // gitDiscard reloads the document without awaiting it — let it land
      await new Promise(r => setTimeout(r, 0));
      w.eval('clearTimeout(gitTimer)'); // the doc reload schedules a refresh
      expect(hasWrap('f0b0'), 'the discarded block is no longer shown as changed')
        .toBe(false);
    });
});
