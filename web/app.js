/* TeXperiment — frontend (vanilla JS, no build step). */
'use strict';

/* ------------------------------------------------------------------ */
/* state + tiny helpers                                                */
/* ------------------------------------------------------------------ */

const state = {
  projects: [],
  project: null,     // current project id
  doc: null,
  ws: null,
  edit: null,        // {id, kind, original, root, block}
  sbsFiles: new Map(), // side-by-side per-file editors {path → {ec, wrap, ...}}
  inlineEdit: null,  // in-place rendered-column editor {id, block, original, ta}
  selBlocks: [],     // multi-selection: block ids in selection order
  selAnchor: null,   // anchor id for shift+click ranges
  sbs: localStorage.getItem('sbs') !== '0', // side-by-side mode (persisted; default on)
  docSize: parseFloat(localStorage.getItem('doc-size')) || 17, // document font size
  browsePath: null,  // disk browser location
  collapsed: new Set(), // section block ids hidden via their chevron
  git: null,         // last /git/status payload (null = not fetched yet)
  gitSel: new Set(), // multi-selected git file paths (click / ctrl / shift)
  gitSelLast: null,  // anchor path for shift+click ranges
  gitChanged: new Set(), // block ids whose content differs from git HEAD
  gitHl: localStorage.getItem('git-hl') !== '0',  // highlight changes (persisted)
  gitShowDiff: localStorage.getItem('git-show-diff') === '1', // persisted
  diskHl: localStorage.getItem('disk-hl') !== '0', // yellow external-change highlights (persisted)
  gitMsgDraft: (() => { try { return sessionStorage.getItem('git-msg') || ''; }
    catch (e) { return ''; } })(), // commit message draft (survives re-renders)
  diskAcked: false,   // 'acknowledge all' pressed for the current set
  diskAckedKeys: new Set(), // block keys acknowledged this session
  desktop: false,     // native window shell (pywebview) — /api/env
  proofTimer: null,   // LanguageTool install-state polling
  proof: {           // proofreading state
    config: null,    // /proof/config payload (engine availability)
    issues: [],
    checking: false,
    checked: false,
  },
  gitBusy: 0,        // in-flight git operations (stage/commit/push/...)
  gitBusyLabel: '',  // what is running, shown in the git panel banner
  history: {can_undo: false, can_redo: false}, // server-side undo/redo flags
  bib: null,         // parsed .bbl: {style, entries} — null = not loaded
  graphics: [],      // project graphics files for \includegraphics autocomplete
  graphicCache: new Map(), // \includegraphics arg → resolved rel path or null
  dropLiveFigures: false,  // graphics changed on disk — remount all figure media
  graphicPending: new Map(), // \includegraphics arg → in-flight resolve promise
  gitDiff: {diffs: {}, ghosts: []}, // word-level diffs vs git HEAD
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s).replace(/[&<>"']/g,
  c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  clearTimeout(toast._h);
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  // an error relayed from the server (callers pass the caught Error
  // object) never auto-hides: server messages can be long (a 503 lock
  // hint, a git failure) and vanish too fast to read — they stay until
  // the ✕ is clicked, and carry a copy button: long reportable text
  // (compile failures, git errors) gets pasted into an issue or search.
  // The message text itself stays selectable
  const actions = el('span', 'toast-actions');
  if (isErr && typeof isErr === 'object') {
    const copy = el('button', 'toast-copy', '⧉');
    copy.title = 'Copy the message to the clipboard';
    copy.setAttribute('aria-label', 'Copy error message');
    copy.onclick = () => {
      navigator.clipboard.writeText(msg).then(() => {
        copy.textContent = '✓';
        setTimeout(() => { copy.textContent = '⧉'; }, 1500);
      }).catch(() => {});
    };
    actions.append(copy);
    const x = el('button', 'toast-x', '✕');
    x.title = 'Dismiss';
    x.setAttribute('aria-label', 'Dismiss error');
    x.onclick = () => t.classList.add('hidden');
    actions.append(x);
    t.append(actions);
  } else {
    toast._h = setTimeout(() => t.classList.add('hidden'), 3500);
  }
  t.classList.remove('hidden');
}

function banner(msg) {
  const b = $('#banner');
  if (!msg) { b.classList.add('hidden'); b.innerHTML = ''; return; }
  b.innerHTML = '';
  b.append(el('span', '', esc(msg)));
  const btn = el('button', 'edbtn', 'Reload from disk');
  btn.onclick = () => { b.classList.add('hidden'); refreshDoc(); };
  b.append(btn);
  b.classList.remove('hidden');
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let detail = r.statusText;
    try { detail = (await r.json()).detail || detail; } catch (e) { /* noop */ }
    const err = new Error(detail);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

const post = (path, body) => api(path, {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify(body),
});

// per-project API prefix
const P = () => `/api/project/${state.project}`;
const papi = (path, opts) => api(P() + path, opts);
const ppost = (path, body) => papi(path, {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify(body),
});

/* ------------------------------------------------------------------ */
/* LaTeX inline renderer (paragraph text → HTML)                       */
/* ------------------------------------------------------------------ */

const INLINE_ARG_CMDS = ['textbf', 'textit', 'emph', 'underline', 'texttt',
  'text', 'textrm', 'mbox', 'footnote', 'ref', 'eqref', 'label', 'url'];

// common no-argument text symbols → their unicode rendering
const TEXT_SYMBOLS = {
  copyright: '©', textcopyright: '©',
  textregistered: '®', texttrademark: '™',
  textdegree: '°', texteuro: '€', textpound: '£', textyen: '¥',
  textcent: '¢', textsection: '§', textparagraph: '¶',
  textdagger: '†', textdaggerdbl: '‡', textbullet: '•',
  textendash: '–', textemdash: '—', textellipsis: '…',
  textquotedblleft: '“', textquotedblright: '”',
  textquoteleft: '‘', textquoteright: '’',
  textasciitilde: '~', textasciicircum: '^', textasciigrave: '`',
  textasteriskcentered: '∗', textbackslash: '\\',
  textbar: '|', textless: '<', textgreater: '>',
  textbraceleft: '{', textbraceright: '}',
  textexclamdown: '¡', textquestiondown: '¿',
  textordfeminine: 'ª', textordmasculine: 'º',
  textnumero: '№', textmu: 'µ', textbigstar: '★',
  checkmark: '✓', dag: '†', ddag: '‡', S: '§', P: '¶',
  dots: '…', ldots: '…', pound: '£',
};
// natbib & friends: rendered as one chip including optional args and keys
const CITE_CMDS = new Set(['cite', 'citep', 'citet', 'citealp', 'citealt',
  'citeauthor', 'citeyear', 'citeyearpar', 'Citep', 'Citet', 'citeonline']);
// run-in headings rendered as bold lead-ins
const RUNIN_CMDS = new Set(['paragraph', 'subparagraph']);
const SI_SIMPLE = new Set(['si', 'num', 'ang']);

const UNIT_MACROS = {kilo: 'k', centi: 'c', milli: 'm', micro: 'µ', nano: 'n',
  metre: 'm', meter: 'm', gram: 'g', second: 's', kelvin: 'K', mole: 'mol',
  hour: 'h', day: 'd', percent: '%', degree: '°', metrePerSecond: 'm/s'};

// Unicode superscripts for unit exponents (\SI{20}{kg.m^{-2}} → kg m⁻²);
// characters without a superscript form pass through unchanged
const SUPER_CHARS = {'-': '⁻', '+': '⁺', '0': '⁰', '1': '¹', '2': '²',
  '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹'};

function renderUnit(u) {
  let s = u.replace(/\\squared\b/g, '²').replace(/\\cubic\b/g, '³')
           .replace(/\\per\b/g, '/');
  s = s.replace(/\\([a-zA-Z]+)/g, (m, name) => UNIT_MACROS[name] ?? name);
  // exponents: ^{-2}, ^{2}, ^-2, ^2 → superscript characters
  s = s.replace(/\^\{([^}]*)\}/g, (m, e) =>
        [...e].map(ch => SUPER_CHARS[ch] ?? ch).join(''))
       .replace(/\^([0-9+-])/g, (m, c) => SUPER_CHARS[c]);
  // siunitx unit products: `.` and `~` separate units → thin space
  s = s.replace(/[.~]/g, '\u2009');
  return s.replace(/\\[,;:! ]/g, '\u2009').trim();
}

function readGroups(src, from, count) {
  // read `count` brace groups, skipping horizontal whitespace between them
  const groups = [];
  let j = from;
  for (let k = 0; k < count; k++) {
    while (j < src.length && ' \t'.includes(src[j])) j++;
    const g = readGroup(src, j);
    if (!g) return null;
    groups.push(g.body);
    j = g.end;
  }
  return {groups, end: j};
}

// siunitx-style grouping: thin space every 3 digits, only from 4 digits up
// (mirrors \sisetup{group-minimum-digits=4}); decimal parts stay untouched
function groupDigits(s) {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(s.trim());
  if (!m || m[2].length < 4) return s;
  return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, '\u2009') + (m[3] || '');
}
const SPACING_CMDS = new Set(['', 'par', 'newline', 'noindent', 'quad', 'qquad',
  'thinspace', 'enspace', 'medspace', 'thickspace', 'negthinspace',
  'negmedspace', 'negthickspace',
  'big', 'Big', 'bigl', 'Bigl', 'left', 'right', 'centering', 'small', 'large',
  'normalsize', 'hfill', 'vspace', 'hspace', 'clearpage', 'newpage']);

// font declarations (\LARGE, \bfseries, \centering, …) scope to the rest of
// their group or environment, so renderInline splits a slice at each one
// and styles the run that follows. They also sit in SPACING_CMDS: that is
// the inline editor's plain rendering (see _ceMode)
const FONT_SIZE_EM = {1: .5, 2: .7, 3: .8, 4: .9, 5: 1.2, 6: 1.44, 7: 1.73,
  8: 2.07, 9: 2.49};   // LaTeX's size steps relative to \normalsize
const FONT_DECLS = {
  tiny: {size: 1}, scriptsize: {size: 2}, footnotesize: {size: 3},
  small: {size: 4}, normalsize: {size: 0}, large: {size: 5}, Large: {size: 6},
  LARGE: {size: 7}, huge: {size: 8}, Huge: {size: 9},
  bfseries: {b: 1}, mdseries: {b: 0},
  itseries: {i: 1}, slanted: {i: 1}, upshape: {i: 0, sc: 0},
  ttfamily: {tt: 1}, rmfamily: {tt: 0}, sffamily: {tt: 0},
  scshape: {sc: 1}, normalfont: {b: 0, i: 0, tt: 0, sc: 0},
  em: {toggle: 'i'},   // \em switches emphasis: on inside upright, off inside italic
  centering: {align: 'center'}, raggedright: {align: 'left'},
  raggedleft: {align: 'right'},
};

function findUnescaped(s, from, ch) {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === ch) return i;
  }
  return -1;
}

function readGroup(s, pos) {
  let i = pos;
  while (i < s.length && ' \t\r\n'.includes(s[i])) i++;
  if (s[i] !== '{') return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '{') depth++;
    else if (s[j] === '}') {
      depth--;
      if (!depth) return {body: s.slice(i + 1, j), bodyStart: i + 1, end: j + 1};
    }
  }
  return null;
}

/* siunitx inside math: KaTeX doesn't know \SI/\ang/\num/\si — expand them
   into plain math (value + \mathrm{unit}) before handing the tex to KaTeX */

const SI_UNIT_MATH = {
  metre: 'm', meter: 'm', kilometre: 'km', kilometer: 'km',
  centimetre: 'cm', centimeter: 'cm', millimetre: 'mm', millimeter: 'mm',
  micrometre: '\\mu\\mathrm{m}', micrometer: '\\mu\\mathrm{m}',
  nanometre: 'nm', nanometer: 'nm',
  gram: 'g', kilogram: 'kg', milligram: 'mg', tonne: 't',
  second: 's', millisecond: 'ms', minute: 'min', hour: 'h', day: 'd',
  ampere: 'A', volt: 'V', ohm: '\\Omega', kelvin: 'K',
  degreeCelsius: '^\\circ\\mathrm{C}', mole: 'mol', candela: 'cd',
  newton: 'N', pascal: 'Pa', hectopascal: 'hPa', kilopascal: 'kPa',
  bar: 'bar', joule: 'J', kilojoule: 'kJ', electronvolt: 'eV',
  watt: 'W', kilowatt: 'kW', megawatt: 'MW', hertz: 'Hz', coulomb: 'C',
  tesla: 'T', litre: 'L', liter: 'L',
  metrePerSecond: 'm/s', metrePerSecondSquared: 'm/s^{2}',
  percent: '\\%', degree: '^\\circ',
};
const SI_PREFIX_MATH = { kilo: 'k', hecto: 'h', deci: 'd', centi: 'c',
  milli: 'm', micro: '\\mu', nano: 'n', mega: 'M', giga: 'G', tera: 'T' };

// siunitx unit string → KaTeX math fragment ("m\\,s^{-1}" style)
function siUnitToMath(u) {
  // `.` and `~` are siunitx unit products → thin space; the exponent part of
  // e.g. "kg.m^{-2}" passes through for KaTeX to typeset
  u = u.replace(/[.~]/g, '\\,');
  const parts = [];   // {sym, exp, kind} — kind: 'unit' | 'raw' | 'lit'
  let prefix = '';    // pending siunitx prefix (\\kilo + \\metre → km)
  let inv = 0;        // pending \\per depth
  let i = 0;

  const pushRaw = sym => parts.push({sym, exp: 1, kind: 'raw'});
  const pushLit = chunk => {
    const last = parts[parts.length - 1];
    if (last && last.kind === 'lit') last.sym += chunk;
    else parts.push({sym: chunk, exp: 1, kind: 'lit'});
  };
  const pushSym = sym => {
    if (sym.startsWith('^')) { pushRaw(sym); return; }   // \\degree etc.
    parts.push({sym: prefix + sym, exp: inv > 0 ? -inv : 1, kind: 'unit'});
    prefix = '';
    inv = 0;
  };

  while (i < u.length) {
    if (u[i] === '\\') {
      const m = /^\\([a-zA-Z]+)/.exec(u.slice(i));
      if (!m) { pushLit(u.slice(i, i + 2)); i += 2; continue; }
      const name = m[1];
      i += m[0].length;
      if (name === 'per') { inv++; continue; }
      if (name === 'squared' || name === 'cubic') {
        const mult = name === 'squared' ? 2 : 3;
        const last = parts[parts.length - 1];
        if (last && last.kind === 'unit') last.exp *= mult;
        continue;
      }
      if (SI_PREFIX_MATH[name]) { prefix += SI_PREFIX_MATH[name]; continue; } // \kilo + \\metre → km
      pushSym(SI_UNIT_MATH[name] ?? name);      continue;
    }
    let j = i;
    while (j < u.length && u[j] !== '\\') j++;
    pushLit(u.slice(i, j));
    i = j;
  }

  return parts.map((p, ix) => {
    const piece = p.kind === 'raw' ? p.sym
      : p.sym + (p.exp === 1 ? '' : '^{' + p.exp + '}');
    const prev = parts[ix - 1];
    return ix && prev.kind === 'unit' && p.kind === 'unit' ? '\\,' + piece : piece;
  }).join('').replace(/^(\^)/, '{}$1') || u;
}

function mathGroupDigits(s) {
  return groupDigits(s).replace(/\u2009/g, '\\,');
}

// rewrite \SI/\qty/\si/\ang/\num inside math into KaTeX-native tex;
// returns the input untouched when anything looks malformed
function expandSiunitxMath(tex) {
  const re = /\\(SI|qty|si|ang|num)(?![a-zA-Z])/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(tex))) {
    let j = m.index + m[0].length;
    while (tex[j] === '[') {           // optional siunitx options — skip
      const e = findUnescaped(tex, j, ']');
      if (e < 0) return tex;
      j = e + 1;
    }
    const two = (m[1] === 'SI' || m[1] === 'qty');
    const gs = readGroups(tex, j, two ? 2 : 1);
    if (!gs) return tex;
    const g1 = gs.groups[0];
    const g2 = gs.groups[1];
    let rep;
    if (m[1] === 'si') rep = '\\mathrm{' + siUnitToMath(g1) + '}';
    else if (m[1] === 'ang') rep = '{' + g1 + '}^{\\circ}';
    else if (m[1] === 'num') rep = '{' + mathGroupDigits(g1) + '}';
    else rep = '{' + mathGroupDigits(g1) + '}\\,\\mathrm{' + siUnitToMath(g2) + '}';
    out += tex.slice(last, m.index) + rep;
    last = gs.end;
    re.lastIndex = gs.end;
  }
  return out + tex.slice(last);
}

function katexSpan(tex, display) {
  tex = expandSiunitxMath(tex);
  if (typeof katex === 'undefined') return `<code class="kerr">${esc(tex)}</code>`;
  try {
    return katex.renderToString(tex,
      {displayMode: display, throwOnError: true, output: 'html'});
  } catch (e) {
    try {
      return katex.renderToString(tex,
        {displayMode: display, throwOnError: false, output: 'html'});
    } catch (e2) {
      return `<code class="kerr">${esc(tex)}</code>`;
    }
  }
}

// proof marks [s,e) in a block's source — the squiggle spans for rendering
function proofMarksFor(b) {
  if (!state.proof || !state.proof.issues.length) return [];
  return state.proof.issues.filter(i => i.block_id === b.id)
    .map(i => [i.start, i.end]).sort((a, c) => a[0] - c[0]);
}

// shift marks from block-source coordinates into a sub-string that starts
// at srcOffset and has length len (used for titles, list items, captions)
// shift git diff annotations into a sub-string starting at srcOffset
function shiftGit(git, srcOffset, len) {
  if (!git) return null;
  const adds = git.adds
    .filter(m => m.e > srcOffset && m.s < srcOffset + len)
    .map(m => ({s: Math.max(0, m.s - srcOffset), e: Math.min(len, m.e - srcOffset)}));
  const dels = git.dels
    .filter(d => d.s >= srcOffset && d.s < srcOffset + len)
    .map(d => ({s: d.s - srcOffset, text: d.text}));
  return (adds.length || dels.length) ? {adds, dels} : null;
}

// word-level diff annotations for a block (null = no inline detail)
function gitMarksFor(b) {
  if (!state.gitHl || !state.gitDiff || !state.gitDiff.diffs) return null;
  const d = state.gitDiff.diffs[b.id];
  if (!d) return null;
  if (d.kind === 'new') return {adds: [{s: 0, e: b.source.length}], dels: []};
  return d;
}

function shiftMarks(marks, srcOffset, len) {
  if (!marks || !marks.length) return [];
  return marks
    .filter(m => m[1] > srcOffset && m[0] < srcOffset + len)
    .map(m => [Math.max(0, m[0] - srcOffset), Math.min(len, m[1] - srcOffset)]);
}

// resolved citation display from the parsed .bbl — shows what LaTeX typesets.
// Returns null when the bibliography is unknown or a key is missing, so the
// caller falls back to the raw-source chip
function renderCitation(cmd, opts, keys) {
  const bib = state.bib;
  if (!bib || !bib.available || !keys.length) return null;
  const byKey = new Map(bib.entries.map(e => [e.key, e]));
  const es = keys.map(k => byKey.get(k));
  if (es.some(e => !e)) return null;
  const low = cmd.toLowerCase();
  const kind = (low.replace(/^cite/, '').replace(/\*$/, '') || 'p');
  const wrap = s => `<span class="citeref" data-keys="${esc(keys.join(','))}">${s}</span>`;
  let html;
  if (bib.style === 'numeric') {
    // a key known from .bib but not yet in the .bbl has no number —
    // fall back to the raw chip rather than printing gaps
    if (es.some(e => e.num === undefined)) return null;
    const nums = es.map(e => String(e.num)).join(', ');
    if (kind === 'year') html = esc(nums);
    else if (kind === 'yearpar') html = '(' + esc(nums) + ')';
    else {
      html = (opts[0] ? esc(opts[0]) + ' ' : '') + '[' + esc(nums) + ']' +
        (opts[1] ? ' ' + esc(opts[1]) : '');
    }
  } else {
    const ap = es.map(e => ({
      a: esc(e.authors || '?'), y: esc(e.year || 'n.d.'),
    }));
    if (kind === 'year') html = ap.map(x => x.y).join(', ');
    else if (kind === 'yearpar') html = '(' + ap.map(x => x.y).join(', ') + ')';
    else if (kind === 'author') html = ap.map(x => x.a).join('; ');
    else if (kind === 'alp' || kind === 'alt') {
      html = ap.map(x => x.a + ' ' + x.y).join('; ');
    } else if (kind === 't') {
      html = ap.map(x => x.a + ' (' + x.y + ')').join('; ');
      if (opts[0]) html = esc(opts[0]) + ' ' + html;
      if (opts[1]) html += ' ' + esc(opts[1]);
    } else { // citep, cite, citeonline
      const inner = ap.map(x => x.a + ', ' + x.y).join('; ');
      html = '(' + (opts[0] ? esc(opts[0]) + ' ' : '') + inner +
        (opts[1] ? ', ' + esc(opts[1]) : '') + ')';
    }
    if (cmd[0] === 'C') html = html.charAt(0).toUpperCase() + html.slice(1);
  }
  return wrap(html);
}

let _renderRec = null;  // array: record source-token → html map while rendering
// true while renderInline builds the inline editor's spans. The editor maps
// its DOM back to the source token by token, so it keeps the plain chip
// rendering of declarations and its flat text flow (\par, \\ as before) —
// styling and line breaks are for the rendered view only
let _ceMode = false;

// the top-level font declarations of a source slice: not inside a brace
// group, math or a comment
function declCuts(src) {
  const cuts = [];
  let i = 0, depth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\\') { i += 2; continue; }   // \\ line break
      const m = /^\\([a-zA-Z]+)\*?/.exec(src.slice(i));
      if (!m) { i += 2; continue; }                     // escaped char
      if (depth === 0 && FONT_DECLS[m[1]]) {
        cuts.push({s: i, e: i + m[0].length, name: m[1]});
      }
      i += m[0].length;
      continue;
    }
    if (c === '$') {
      const d = src[i + 1] === '$' ? '$$' : '$';
      const j = src.indexOf(d, i + d.length);
      if (j < 0) return cuts;
      i = j + d.length;
      continue;
    }
    if (c === '%') {
      const j = src.indexOf('\n', i);
      if (j < 0) return cuts;
      i = j + 1;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    i++;
  }
  return cuts;
}

// git annotations of a run that starts right after a declaration: the diff
// offsets of a slice shifted to the run, plus any text deleted where the
// declaration now sits (it would fall between the runs otherwise)
function runGit(git, declFrom, from, to) {
  if (!git) return null;
  const g = shiftGit(git, from, to - from);
  const moved = git.dels.filter(d => d.s >= declFrom && d.s < from)
    .map(d => ({s: 0, text: d.text}));
  if (!moved.length) return g;
  return {adds: g ? g.adds : [], dels: moved.concat(g ? g.dels : [])};
}

// the elements for what st changes against the enclosing scope. Each wrap
// goes around the previous ones, so the order here is innermost first:
// alignment ends up outside size, size outside weight
function wrapRun(html, st, base) {
  let out = html;
  if (!!st.sc !== !!base.sc) out = st.sc ? `<span class="smallcaps">${out}</span>` : `<span class="no-smallcaps">${out}</span>`;
  if (!!st.i !== !!base.i) out = st.i ? `<em>${out}</em>` : `<span class="no-ital">${out}</span>`;
  if (!!st.b !== !!base.b) out = st.b ? `<strong>${out}</strong>` : `<span class="no-bold">${out}</span>`;
  if (!!st.tt !== !!base.tt) out = st.tt ? `<code>${out}</code>` : `<span class="no-mono">${out}</span>`;
  if ((st.size || 0) !== (base.size || 0)) {
    // relative to the enclosing declared size: LaTeX sizes are absolute
    const em = Math.round((FONT_SIZE_EM[st.size] || 1) /
      (FONT_SIZE_EM[base.size] || 1) * 1000) / 1000;
    out = `<span class="fs" style="font-size:${em}em">${out}</span>`;
  }
  if (st.align !== base.align) {
    out = `<span class="al al-${st.align || 'left'}">${out}</span>`;
  }
  return out;
}

// a slice with top-level font declarations: the run after each one renders
// in the style the declarations leave behind. A run is wrapped in what its
// style changes against the enclosing scope st — an attribute switched OFF
// inside a scope that has it on needs the explicit reset, the outer
// <strong> stays open. Empty runs (back-to-back declarations) emit nothing
function renderDeclRuns(src, marks, git, st, cuts) {
  const base = st || {};
  let cur = base, from = 0, declFrom = 0, out = '';
  const run = to => {
    const html = renderInline(src.slice(from, to),
      shiftMarks(marks, from, to - from), runGit(git, declFrom, from, to), cur);
    out += html.trim() ? wrapRun(html, cur, base) : html;
  };
  for (const c of cuts) {
    if (c.s > from) { run(c.s); declFrom = c.s; }
    const d = FONT_DECLS[c.name];
    cur = d.toggle ? {...cur, [d.toggle]: !cur[d.toggle]} : {...cur, ...d};
    from = c.e;
  }
  run(src.length);
  return out;
}

function renderInline(src, marks, git, st) {
  marks = marks || [];
  const adds = git && git.adds ? git.adds : [];
  const dels = git && git.dels ? git.dels : [];
  let di = 0, ai = 0;
  const emitDel = d => {
    const full = d.text.replace(/\s+/g, ' ').trim();
    const shown = full.length > 60 ? full.slice(0, 60) + '…' : full;
    out += `<span class="git-del" data-full="${esc(full).replace(/"/g, '&quot;')}">${esc(shown)}</span>`;
  };
  // source ranges whose deletions a nested call (brace group, command
  // argument) showed itself: the next flush steps over them instead of
  // showing them again (register #19)
  let shownByNested = [];
  const delsShownInside = (bodyStart, len) => {
    shownByNested.push([bodyStart, bodyStart + len]);
  };
  const flushDels = () => {
    while (di < dels.length && dels[di].s <= i) {
      const d = dels[di++];
      if (shownByNested.some(r => d.s >= r[0] && d.s < r[1])) continue;
      emitDel(d);
    }
    shownByNested = [];
  };
  marks = marks || [];
  let mi = 0;
  let out = '';
  let i = 0;
  const n = src.length;
  // when a source→html map is requested, slice out each consumed token's
  // html (nested renderInline calls — e.g. footnotes — never record)
  const rec = _renderRec;
  _renderRec = null;
  // font declarations: styled runs instead of chips (rendered view only)
  if (!_ceMode) {
    const cuts = declCuts(src);
    if (cuts.length) return renderDeclRuns(src, marks, git, st, cuts);
  }
  let tokS = i, tokR = 0;
  while (i < n) {
    if (rec) {
      rec.push({s0: tokS, s1: i, html: out.slice(tokR)});
      tokS = i;
      tokR = out.length;
    }
    // new text first: a green add-run at this position renders before
    // the crossed-out old text that follows it
        // wrap runs inside a git add-range in green
        if (adds.length) {
          while (ai < adds.length && i >= adds[ai].e) ai++;
          const ga = adds[ai];
          if (ga && i >= ga.s && i < ga.e) {
            let run = '';
            while (i < n && i < ga.e) {
              const ch = src[i];
              if (ch === '\\' || ch === '$' || ch === '%') break;
              run += (ch === '\n' || ch === '~') ? ' ' : ch;
              i++;
            }
            if (run) {
              out += `<span class="git-add">${esc(run)}</span>`;
              continue;
            }
            // run starts on a command/math char - fall through so the
            // normal branches advance past it (never loop without progress)
          }
        }
    flushDels();
    const c = src[i];
    if (c === '\\') {
      const m = /^\\([a-zA-Z]+)\*?/.exec(src.slice(i));
      if (!m) { // escaped char like \% \& \$ \_ \#
        if (i + 1 < n) {
          const nx = src[i + 1];
          // \\ or \\[len]: ends the line (rendered view only — the inline
          // editor keeps the literal backslash atom)
          if (nx === '\\' && !_ceMode) {
            let j = i + 2;
            if (src[j] === '*') j++;
            if (src[j] === '[') {
              const close = findUnescaped(src, j + 1, ']');
              if (close > 0) j = close + 1;
            }
            out += '<br>';
            i = j;
            continue;
          }
          // \, \; \: are spacing commands (thin/medium space) — render
          // as space; \! is negative space — renders nothing
          if (',;:'.includes(nx)) { out += ' '; i += 2; }
          else if (nx === '!') { i += 2; }
          else { out += esc(nx); i += 2; }
        }
        else { out += esc(c); i++; }
        continue;
      }
      const cmd = m[1];
      const after = i + m[0].length;
      if (CITE_CMDS.has(cmd)) {
        // \citep[opts]{keys} — whole call becomes one chip
        let j = after;
        const opts = [];
        for (;;) {
          while (j < n && ' \t\r\n'.includes(src[j])) j++;
          if (src[j] === '[') {
            const close = findUnescaped(src, j + 1, ']');
            if (close > 0) { opts.push(src.slice(j + 1, close)); j = close + 1; continue; }
          }
          break;
        }
        const g = readGroup(src, j);
        if (g) {
          const keys = g.body.split(',').map(s => s.trim()).filter(Boolean);
          const resolved = renderCitation(cmd, opts, keys);
          if (resolved !== null) {
            out += resolved;
            i = g.end;
            continue;
          }
          const optStr = opts.length ? '[' + opts.join('][') + ']' : '';
          out += `<span class="citechip">${esc(cmd)}${esc(optStr)}{${esc(g.body)}}</span>`;
          i = g.end;
          continue;
        }
        // unclosed brace group (command still being typed): the whole
        // rest is one atomic token so the inline editor can flip it raw
        if (src[j] === '{') {
          out += `<span class="cmdchip">${esc(src.slice(i, n))}</span>`;
          i = n;
          continue;
        }
      }
      if (cmd === 'textcolor' || cmd === 'color') {
        const g1 = readGroup(src, after);
        if (g1) {
          const col = g1.body.replace(/[^a-zA-Z0-9#!]/g, '');
          const g2 = readGroup(src, g1.end);
          if (g2) {
            const inner = renderInline(g2.body,
              shiftMarks(marks, g2.bodyStart, g2.body.length),
              shiftGit(git, g2.bodyStart, g2.body.length), st);
            out += `<span style="color:${esc(col)}">${inner}</span>`;
            delsShownInside(g2.bodyStart, g2.body.length);
            i = g2.end;
            continue;
          }
        }
      }
      if (INLINE_ARG_CMDS.includes(cmd)) {
        const g = readGroup(src, after);
        if (g) {
          if (cmd === 'footnote') {
            out += `<sup class="fn" title="footnote">${renderInline(g.body, shiftMarks(marks, g.bodyStart, g.body.length), shiftGit(git, g.bodyStart, g.body.length), st)}</sup>`;
          } else if (['ref', 'eqref'].includes(cmd)) {
            // reference to a labelled block — hover highlights it, click jumps.
            // dark red when the label doesn't exist (same test as the jump)
            const ok = !!(state.doc && labelBlock(g.body));
            out += `<span class="refchip${ok ? '' : ' ref-unresolved'}" data-label="${esc(g.body)}">${esc(g.body)}</span>`;
            i = g.end;
            continue;
          } else if (cmd === 'cite') {
            out += `${lineStart ? '<br>' : ''}<span class="citechip">cite:${esc(g.body)}</span>`;
          } else if (cmd === 'label') {
            out += `<span class="chip">label:${esc(g.body)}</span>`;
          } else if (cmd === 'url') {
            // LaTeX \url prints the url verbatim — render it as a
            // clickable link (mono), opened via the system hand-off in
            // the desktop shell (global click delegate below)
            const u = g.body.trim();
            if (/^https?:\/\//i.test(u)) {
              out += `<a class="rtlink" href="${esc(u)}" ` +
                `target="_blank" rel="noopener noreferrer">${esc(u)}</a>`;
            } else {
              out += `<code>${esc(u)}</code>`;
            }
          } else if (cmd === 'textbf') {
            out += `<strong>${renderInline(g.body, shiftMarks(marks, g.bodyStart, g.body.length), shiftGit(git, g.bodyStart, g.body.length), st)}</strong>`;
          } else if (cmd === 'texttt') {
            out += `<code>${esc(g.body)}</code>`;
          } else if (cmd === 'underline') {
            out += `<u>${renderInline(g.body, shiftMarks(marks, g.bodyStart, g.body.length), shiftGit(git, g.bodyStart, g.body.length), st)}</u>`;
          } else { // textit, emph, text, textrm, mbox
            out += `<em>${renderInline(g.body, shiftMarks(marks, g.bodyStart, g.body.length), shiftGit(git, g.bodyStart, g.body.length), st)}</em>`;
          }
          // the argument of cite/label/url/texttt is not rendered nested:
          // its deletions are still this loop's to show
          if (!['cite', 'label', 'url', 'texttt'].includes(cmd)) {
            delsShownInside(g.bodyStart, g.body.length);
          }
          i = g.end;
          continue;
        }
      }
      if (cmd === 'item') { i = after; continue; }
      // \href{url}{text} — the text renders (nested commands allowed),
      // hyperlinked; \url with a scheme becomes a clickable link
      if (cmd === 'href') {
        const u = readGroup(src, after);
        if (u) {
          const t = readGroup(src, u.end);
          if (t) {
            const url2 = u.body.trim();
            const inner = renderInline(t.body,
              shiftMarks(marks, t.bodyStart, t.body.length),
              shiftGit(git, t.bodyStart, t.body.length), st);
            if (/^https?:\/\//i.test(url2)) {
              out += `<a class="rtlink" href="${esc(url2)}" ` +
                `target="_blank" rel="noopener noreferrer">${inner}</a>`;
            } else {
              out += inner;
            }
            delsShownInside(t.bodyStart, t.body.length);
            i = t.end;
            continue;
          }
        }
      }
      // common no-argument symbols: \textcopyright ©, \textdegree ° …
      if (TEXT_SYMBOLS[cmd]) {
        out += esc(TEXT_SYMBOLS[cmd]);
        i = after;
        continue;
      }
      if (SPACING_CMDS.has(cmd)) {
        let rep = ' ';
        if (cmd === 'quad' || cmd === 'qquad') rep = '&nbsp;&nbsp;';
        else if (cmd === 'newline') rep = '<br>';
        // \par ends the paragraph: a line break in the rendered view; the
        // inline editor keeps its flat text flow
        else if (cmd === 'par' && !_ceMode) rep = '<br>';
        else if (cmd.startsWith('neg')) rep = '';
        out += rep;
        i = after;
        const g = readGroup(src, after); // consume arg of vspace/hspace
        if (g && ['vspace', 'hspace'].includes(cmd)) i = g.end;
        continue;
      }
      const lineStart = i === 0 || src[i - 1] === '\n';
      if (RUNIN_CMDS.has(cmd)) {
        // \paragraph{Title.} → bold run-in heading; LaTeX puts vertical
        // space before it, so the title breaks onto its own line
        const g = readGroup(src, after);
        if (g) {
          out += `<span class="runin"><strong>${renderInline(g.body, shiftMarks(marks, g.bodyStart, g.body.length), shiftGit(git, g.bodyStart, g.body.length), st)}</strong> </span>`;
          delsShownInside(g.bodyStart, g.body.length);
          i = g.end;
          continue;
        }
      }
      if (cmd === 'SI' || cmd === 'qty' || SI_SIMPLE.has(cmd)) {
        const n = SI_SIMPLE.has(cmd) ? 1 : 2;
        const r = readGroups(src, after, n);
        if (r) {
          let val;
          if (cmd === 'si') val = renderUnit(r.groups[0]);
          else if (cmd === 'num') val = groupDigits(r.groups[0]);
          else if (cmd === 'ang') val = r.groups[0].trim() + '°';
          else val = `${groupDigits(r.groups[0])}\u2009${renderUnit(r.groups[1])}`;
          out += esc(val);
          i = r.end;
          continue;
        }
      }
      if (cmd === 'SIrange' || cmd === 'numrange' || cmd === 'qtyrange') {
        const r = readGroups(src, after, 3);
        if (r) {
          const joiner = cmd === 'SIrange' ? ' to ' : '–';
          out += esc(`${groupDigits(r.groups[0])}${joiner}${groupDigits(r.groups[1])}`) +
            (r.groups[2].trim() ? `\u2009${esc(renderUnit(r.groups[2]))}` : '');
          i = r.end;
          continue;
        }
      }
      // unknown command: pull in the following [..]/{..} arguments so the
      // whole call is one chip, e.g. \paragraph{Terrain parameters.}
      let j = after;
      const parts = [];
      for (;;) {
        while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
        if (src[j] === '[') {
          const close = findUnescaped(src, j + 1, ']');
          if (close > 0) { parts.push(`[${src.slice(j + 1, close)}]`); j = close + 1; continue; }
          break;
        }
        if (src[j] === '{') {
          const g = readGroup(src, j);
          if (g) { parts.push(`{${g.body}}`); j = g.end; continue; }
          // unclosed group: everything typed so far is part of this chip
          parts.push(src.slice(j, n));
          j = n;
          continue;
        }
        break;
      }
      out += `${lineStart ? '<br>' : ''}<span class="cmdchip">\\${esc(cmd)}${esc(parts.join(''))}</span>`;
      i = j;
    } else if (c === '$') {
      if (src[i + 1] === '$') { i += 2; continue; } // display math is block-level
      const j = findUnescaped(src, i + 1, '$');
      if (j > 0) { out += katexSpan(src.slice(i + 1, j), false); i = j + 1; }
      else { out += esc(c); i++; }
    } else if (c === '%' && (i === 0 || src[i - 1] !== '\\')) {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      out += `<span class="icomment">${esc(src.slice(i, j))}</span>`;
      i = j;
    } else if (c === '{') {
      // a bare brace group is markup, not content: {\textbf{Difference}}
      // in a table cell renders bold WITHOUT the braces. Unclosed group
      // (still typing): the rest of the source is the group body
      const g = readGroup(src, i);
      const body = g ? g.body : src.slice(i + 1);
      const off = g ? g.bodyStart : i + 1;
      const len = g ? g.body.length : n - off;
      out += renderInline(body, shiftMarks(marks, off, len),
        shiftGit(git, off, len), st);
      delsShownInside(off, len);
      i = g ? g.end : n;
    } else if (c === '}') {
      out += esc(c); i++;  // stray closing brace — keep it visible
    } else if (c === '-' && src[i + 1] === '-') {
      // LaTeX dashes: --- em, -- en (a lone - stays a hyphen; a 4th
      // hyphen re-enters this branch and renders as a hyphen, like
      // LaTeX's left-to-right dash munching)
      if (src[i + 2] === '-') { out += '—'; i += 3; }
      else { out += '–'; i += 2; }
    } else if (c === '\n' || c === '~') {
      out += ' '; i++;
    } else if (_ceMode && c === '\r') {
      // the \r of a \r\n pair lets its \n render the space (the pair is
      // one display unit); a lone \r displays as a space on its own. A
      // raw \r in the span's html would come back as \n through the
      // parser and make every span of a CRLF file read back as edited
      if (src[i + 1] !== '\n') out += ' ';
      i++;
    } else if (c === '&') {
      out += '<span class="chip">&amp;</span>'; i++;
    } else {
      // plain character — wrap runs inside a proof mark in a squiggle
      if (marks.length) {
        while (mi < marks.length && i >= marks[mi][1]) mi++;
        const mk = marks[mi];
        if (mk && i >= mk[0] && i < mk[1]) {
          let run = '';
          while (i < n && i < mk[1] && src[i] !== '\\' && src[i] !== '$' &&
                 src[i] !== '%') {
            run += (src[i] === '\n' || src[i] === '~') ? ' ' : src[i];
            i++;
          }
          out += `<span class="pf-err">${esc(run)}</span>`;
          continue;
        }
      }
      out += esc(c); i++;
    }
  }
    flushDels(); // trailing deletions after an add that reached the end
  if (rec) {
    rec.push({s0: tokS, s1: n, html: out.slice(tokR)});
    _renderRec = rec;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* math / table / figure source helpers                                */
/* ------------------------------------------------------------------ */

const MATH_WRAP_ENV_RE = /^\s*\\begin\{([A-Za-z]+\*?)\}(?:\[[^\]]*\])?([\s\S]*)\\end\{[A-Za-z]+\*?\}\s*$/;

function mathInner(b) {
  const wrap = (b.meta && b.meta.wrap) || 'dollars';
  if (wrap === 'dollars' || wrap === 'brackets') {
    return b.source.slice(2, b.source.length - 2).trim();
  }
  const m = MATH_WRAP_ENV_RE.exec(b.source);
  return m ? m[2].trim() : b.source;
}

// the body an editor shows for a math block: like mathInner, but only the
// line breaks at its edges go — the indentation of its lines stays, the
// file's bytes come back for an untouched save (register #28)
function mathBodyForEdit(b) {
  const edge = s => s.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
  const wrap = (b.meta && b.meta.wrap) || 'dollars';
  if (wrap === 'dollars' || wrap === 'brackets') {
    return edge(b.source.slice(2, b.source.length - 2));
  }
  const m = MATH_WRAP_ENV_RE.exec(b.source);
  return m ? edge(m[2]) : b.source;
}

function mathWrap(wrap, latex) {
  if (wrap === 'dollars') return `$$\n${latex}\n$$`;
  if (wrap === 'brackets') return `\\[\n${latex}\n\\]`;
  if (wrap.startsWith('env:')) {
    const name = wrap.slice(4);
    return `\\begin{${name}}\n${latex}\n\\end{${name}}`;
  }
  return latex;
}

// multi-line math environments that KaTeX needs wrapped in an amsmath
// sub-environment so bare & alignment and \\ row separators parse
const ALIGNED_ENVS = new Set(['align', 'align*', 'eqnarray', 'eqnarray*']);
const GATHERED_ENVS = new Set(['gather', 'gather*']);

function displayTex(b) {
  // \label is not KaTeX-supported — stripped here, shown as a chip instead
  const inner = mathInner(b).replace(/\\label\{[^}]*\}/g, '').trim();
  const wrap = (b.meta && b.meta.wrap) || 'dollars';
  if (wrap.startsWith('env:')) {
    const name = wrap.slice(4);
    if (ALIGNED_ENVS.has(name)) return `\\begin{aligned}${inner}\\end{aligned}`;
    if (GATHERED_ENVS.has(name)) return `\\begin{gathered}${inner}\\end{gathered}`;
  }
  return inner;
}

function mathLabels(src) {
  return [...src.matchAll(/\\label\{([^}]*)\}/g)].map(m => m[1].trim());
}

function labelChips(labels) {
  return labels.map(l => `<span class="chip">label:${esc(l)}</span>`).join(' ');
}

/* ------------------------------------------------------------------ */
/* rich table model: parse/serialize real tables (wrapper, booktabs,   */
/* tabularx, captions) so the grid editor can open them                */
/* ------------------------------------------------------------------ */

const TABLE_RULE_CMDS = new Set(['toprule', 'midrule', 'bottomrule',
  'hline', 'cline', 'cmidrule']);

// end index just past the balanced {...} group starting at s[i] == '{'
function groupEndAt(s, i) {
  let d = 0;
  for (let k = i; k < s.length; k++) {
    if (s[k] === '\\') { k++; continue; }
    if (s[k] === '{') d++;
    else if (s[k] === '}') { d--; if (!d) return k + 1; }
  }
  return -1;
}

// scan a tabular body into cells / rules / row ends — escape-aware, so
// `\&` stays in its cell and `\\[1ex]` spacing never leaks into cells
function tokenizeTableBody(body) {
  const toks = [];
  let cur = '';
  const pushCell = () => { toks.push({t: 'cell', text: cur}); cur = ''; };
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '\\') {
      if (body[i + 1] === '\\') {
        pushCell();
        let spacing = '';
        const sm = /^\[[^\]]*\]/.exec(body.slice(i + 2));
        if (sm) { spacing = sm[0]; i += sm[0].length; }
        toks.push({t: 'rowend', spacing});
        i += 2;
        continue;
      }
      const m = /^\\([a-zA-Z]+)\*?/.exec(body.slice(i));
      if (!m) { cur += body.slice(i, i + 2); i += 2; continue; }
      const cmd = m[1];
      if (TABLE_RULE_CMDS.has(cmd)) {
        pushCell();
        // consume the rule's [..]/(..)/{..} arguments verbatim — cline{2-3},
        // cmidrule(lr){2-3}; the (..) trim spec comes BEFORE the range
        let j = i + m[0].length;
        let arg = '';
        for (;;) {
          const ws = /^[ \t]*/.exec(body.slice(j));
          j += ws[0].length;
          if (body[j] === '[') {
            const e = body.indexOf(']', j);
            if (e < 0) break;
            arg += ws[0] + body.slice(j, e + 1); j = e + 1; continue;
          }
          if (body[j] === '(') {
            // \cmidrule(lr){2-5}: the parenthesised trim spec must be
            // consumed or it leaks into the following cell's text
            const e = body.indexOf(')', j);
            if (e < 0) break;
            arg += body.slice(j, e + 1); j = e + 1; continue;
          }
          if (body[j] === '{') {
            const g = groupEndAt(body, j);
            if (g < 0) break;
            arg += ws[0] + body.slice(j, g); j = g; continue;
          }
          break;
        }
        toks.push({t: 'rule', kind: cmd, arg});
        i = j;
        continue;
      }
      cur += m[0]; i += m[0].length;
      continue;
    }
    if (c === '&') { pushCell(); toks.push({t: 'sep'}); i++; continue; }
    cur += c; i++;
  }
  if (cur.trim() || !toks.length) pushCell();
  return toks;
}

const MC_RE = /^\\multicolumn\{(\d+)\}\{([^{}]*)\}\{([\s\S]*)\}$/;

// fold body tokens into rows + boundary rules (`before` = index of the
// row the rule precedes, 0..rows.length); multicolumn cells become
// span-annotated, exotic constructs set the advanced flag
function tableBodyToModel(body) {
  const rows = [];
  const rules = [];
  let cells = [];
  let spacing = '';
  let advanced = false;
  // a lone whitespace-only cell pending before a rule/row end is an
  // inter-token artifact (e.g. the newline after \toprule), not a cell
  const dropArtifact = () => {
    if (cells.length === 1 && !cells[0].text && !cells[0].mc) cells = [];
  };
  const flushRow = () => {
    dropArtifact();
    if (!cells.length) return;
    rows.push({cells, spacing});
    cells = [];
  };
  for (const tk of tokenizeTableBody(body)) {
    if (tk.t === 'cell') {
      const text = tk.text.trim();
      const mc = MC_RE.exec(text);
      if (mc) {
        cells.push({text: mc[3].trim(), mc: {n: +mc[1], spec: mc[2]}});
      } else {
        if (/\\multirow|\\cline/.test(text)) advanced = true;
        cells.push({text, mc: null});
      }
    } else if (tk.t === 'rowend') {
      spacing = tk.spacing;
      flushRow();
    } else if (tk.t === 'rule') {
      dropArtifact();
      if (tk.kind === 'cline' || tk.kind === 'cmidrule') advanced = true;
      // a rule binds to the boundary after the row currently being built
      // (rows.length + 1 once it flushes), or the next row when none is
      rules.push({before: rows.length + (cells.length ? 1 : 0),
        kind: tk.kind, arg: tk.arg});
    }
  }
  flushRow();
  for (const r of rules) {
    if (r.before > rows.length) r.before = rows.length;
  }
  return {rows, rules, advanced};
}

// parse a full table block source into the rich model, or null
function parseTableRich(src) {
  const s = src.trim();
  let wrap = null;
  let inner = s;
  const wm = /^\\begin\{(table\*?)\}(\[[^\]]*\])?/.exec(s);
  if (wm) {
    const endTag = '\\end{' + wm[1] + '}';
    const endI = s.lastIndexOf(endTag);
    if (endI < 0) return null;
    if (s.slice(endI + endTag.length).trim()) return null;
    wrap = {env: wm[1], pos: wm[2] || '', pre: '', post: ''};
    inner = s.slice(wm[0].length, endI);
  }
  const tm = /\\begin\{(tabularx|tabular\*?|longtable)\*?\}/.exec(inner);
  if (!tm) return null;
  const tabEnv = tm[1];
  let i = tm.index + tm[0].length;
  const skipWs = () => { while (i < inner.length && inner[i] === ' ') i++; };
  skipWs();
  if (inner[i] === '[') {
    const e = inner.indexOf(']', i);
    if (e < 0) return null;
    i = e + 1; skipWs();
  }
  let widthArg = null;
  if (/^(tabularx|tabular\*)$/.test(tabEnv)) {
    if (inner[i] !== '{') return null;
    const g = groupEndAt(inner, i);
    if (g < 0) return null;
    widthArg = inner.slice(i + 1, g - 1);
    i = g; skipWs();
    if (inner[i] === '[') {
      const e = inner.indexOf(']', i);
      if (e < 0) return null;
      i = e + 1; skipWs();
    }
  }
  if (inner[i] !== '{') return null;
  const cg = groupEndAt(inner, i);
  if (cg < 0) return null;
  const colspec = inner.slice(i + 1, cg - 1);
  const endTag = '\\end{' + tabEnv + '}';
  const envEnd = inner.indexOf(endTag, cg);
  if (envEnd < 0) return null;
  const body = inner.slice(cg, envEnd);
  const beforeTab = inner.slice(0, tm.index);
  const afterTab = inner.slice(envEnd + endTag.length);

  const {rows, rules, advanced} = tableBodyToModel(body);
  if (!rows.length) return null;

  // caption/label sit outside the tabular env; everything else in the
  // wrapper is preserved verbatim (centering, size commands, vspace)
  let caption = null;
  let label = null;
  const splitMeta = (chunk, pos) => {
    let out = chunk;
    const lm = /\\label\{([^{}]*)\}/.exec(out);
    if (lm) {
      label = lm[1];
      out = out.slice(0, lm.index) + out.slice(lm.index + lm[0].length);
    }
    const cm = /\\caption(\[[^\]]*\])?\{/.exec(out);
    if (cm) {
      const g = readGroup(out, cm.index + cm[0].length - 1);
      if (g) {
        caption = {text: g.body, short: cm[1] || null, pos};
        out = out.slice(0, cm.index) + out.slice(g.end);
      }
    }
    return out;
  };
  const preChunk = splitMeta(beforeTab, 'above');
  const postChunk = splitMeta(afterTab, 'below');
  if (wrap) {
    wrap.pre = preChunk.trim();
    wrap.post = postChunk.trim();
  } else if (preChunk.trim() || postChunk.trim()) {
    return null; // stray text around a bare tabular → source editor
  }
  return {wrap, tabEnv, widthArg, colspec, rows, rules, caption, label,
    advanced};
}

// `eol` joins the lines the way the block's file writes its breaks
// (register #25)
function serializeTableRich(m, eol = '\n') {
  const L = [];
  const pushMeta = () => {
    if (m.caption) L.push('\\caption' + (m.caption.short || '') +
      '{' + m.caption.text + '}');
    if (m.label) L.push('\\label{' + m.label + '}');
  };
  if (m.wrap) L.push('\\begin{' + m.wrap.env + '}' + m.wrap.pos);
  if (m.wrap && m.wrap.pre) L.push(m.wrap.pre);
  if (m.caption && m.caption.pos === 'above') pushMeta();
  L.push('\\begin{' + m.tabEnv + '}' +
    (m.widthArg ? '{' + m.widthArg + '}' : '') + '{' + m.colspec + '}');
  const rulesAt = before => (m.rules || [])
    .filter(r => r.before === before)
    .map(r => '\\' + r.kind + (r.arg || ''));
  const head = rulesAt(0);
  if (head.length) L.push(head.join(' '));
  m.rows.forEach((row, i) => {
    const cells = row.cells.map(c => c.mc
      ? `\\multicolumn{${c.mc.n}}{${c.mc.spec}}{${c.text}}`
      : c.text);
    L.push(cells.join(' & ') + ' \\\\' + (row.spacing || ''));
    const rl = rulesAt(i + 1);
    if (rl.length) L.push(rl.join(' '));
  });
  L.push('\\end{' + m.tabEnv + '}');
  if (m.caption && m.caption.pos === 'below') pushMeta();
  if (m.wrap && m.wrap.post) L.push(m.wrap.post);
  if (m.wrap) L.push('\\end{' + m.wrap.env + '}');
  return L.join(eol);
}

function parseTabular(src) {
  const bm = /\\begin\{(tabular\*?)\}/.exec(src);
  if (!bm) return null;
  const envEnd = src.lastIndexOf('\\end{' + bm[1] + '}');
  if (envEnd < 0) return null;
  const pre = src.slice(0, bm.index);
  const post = src.slice(envEnd + bm[1].length + 7);
  if (pre.trim() || post.trim()) return null; // caption/wrapper text → source editor

  let i = bm.index + bm[0].length;
  while (i < src.length && src[i] === ' ') i++;
  if (src[i] === '[') {
    const j = src.indexOf(']', i);
    if (j < 0) return null;
    i = j + 1;
    while (i < src.length && src[i] === ' ') i++;
  }
  if (src[i] !== '{') return null;
  let depth = 0, j = i;
  for (; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) break; }
  }
  if (depth) return null;
  const colspec = src.slice(i + 1, j);
  const body = src.slice(j + 1, envEnd);
  if (/\\(multicolumn|multirow|hline|cline|cmidrule|vline|cellcolor|toprule|midrule|bottomrule)/.test(body)) return null;
  const rows = body.split(/\\\\/).map(r => r.trim()).filter(Boolean);
  if (!rows.length) return null;
  return {colspec, grid: rows.map(r => r.split('&').map(c => c.trim())), env: bm[1]};
}

// lenient parse for wrapped/rule-heavy tables (table env + tabularx +
// booktabs rules): finds the tabular anywhere, strips rules, renders cells.
// Used for display only — grid editing still requires the strict parse.
function parseTabularLenient(src) {
  const bm = /\\begin\{(tabularx?|longtable)\*?\}/.exec(src);
  if (!bm) return null;
  let i = bm.index + bm[0].length;
  while (i < src.length && src[i] === ' ') i++;
  if (src[i] === '[') {
    const j = src.indexOf(']', i);
    if (j < 0) return null;
    i = j + 1;
    while (i < src.length && src[i] === ' ') i++;
  }
  if (src[i] !== '{') return null;
  const readGroupAt = (pos) => {
    let d = 0, k = pos;
    for (; k < src.length; k++) {
      if (src[k] === '\\') { k++; continue; }
      if (src[k] === '{') d++;
      else if (src[k] === '}') { d--; if (!d) return k + 1; }
    }
    return -1;
  };
  // tabularx / tabular* take a width argument BEFORE the column spec
  let end = readGroupAt(i);
  if (end < 0) return null;
  if (/^(tabularx|tabular\*)$/.test(bm[1])) {
    i = end;
    while (i < src.length && src[i] === ' ') i++;
    if (src[i] === '[') {
      const j = src.indexOf(']', i);
      if (j < 0) return null;
      i = j + 1;
      while (i < src.length && src[i] === ' ') i++;
    }
    if (src[i] !== '{') return null;
    end = readGroupAt(i);
    if (end < 0) return null;
  }
  const envEnd = src.indexOf('\\end{' + bm[1] + '}', end);
  if (envEnd < 0) return null;
  let body = src.slice(end, envEnd);
  body = body.replace(/\\(toprule|midrule|bottomrule|hline)\b/g, '')
             .replace(/\\cline\{[^}]*\}/g, '')
             .replace(/\\cmidrule(\([^)]*\))?(\[[^]]*\])?(\{[^}]*\})+/g, '');
  const rows = body.split(/\\\\/).map(r => r.trim()).filter(Boolean);
  if (!rows.length) return null;
  const grid = rows.map(r => r.split('&').map(c => {
    let cell = c.trim();
    const mc = /^\\multicolumn\{[^}]*\}\{[^}]*\}\{([\s\S]*)\}$/.exec(cell);
    if (mc) cell = mc[1].trim();
    return cell;
  }));
  let caption = '';
  const cm = /\\caption\{/.exec(src);
  if (cm) {
    const g = readGroup(src, cm.index + cm[0].length - 1);
    if (g) caption = g.body;
  }
  return {grid, caption, labels: mathLabels(src)};
}

function renderTableHTML(grid, marks, src, git) {
  // locate each cell's text sequentially in the block source so proof
  // squiggles (and the flash) work inside table cells too
  let cm = null;
  if (marks && marks.length && src) {
    const texts = grid.flat();
    const per = [];
    let cursor = 0;
    for (const t of texts) {
      let off = t ? src.indexOf(t, cursor) : -1;
      if (off < 0) off = t ? src.indexOf(t) : -1;
      if (off >= 0) cursor = off + t.length;
      per.push([off >= 0 ? shiftMarks(marks, off, t.length) : [],
            off >= 0 ? shiftGit(git, off, t.length) : null]);
    }
    cm = per;
  }
  let k = 0;
  const rows = grid.map(r =>
    `<tr>${r.map(c => { const pair = cm ? cm[k++] : [null, null];
      return `<td>${renderInline(c, pair[0], pair[1])}</td>`; }).join('')}</tr>`).join('');
  return `<table class="rtab">${rows}</table>`;
}

// rich model → HTML: multicolumn spans, booktabs rules (incl. partial
// \cmidrule ranges), wrapper caption above/below, label chip
function renderRichTableHTML(m, b) {
  const marks = proofMarksFor(b);
  const git = gitMarksFor(b);
  // locate each cell's text in the block source so proof squiggles and
  // git word-diffs work inside cells (same approach as renderTableHTML)
  const texts = [];
  for (const row of m.rows) for (const c of row.cells) texts.push(c.text);
  const per = [];
  if (marks.length && b.source) {
    let cursor = 0;
    for (const t of texts) {
      let off = t ? b.source.indexOf(t, cursor) : -1;
      if (off < 0) off = t ? b.source.indexOf(t) : -1;
      if (off >= 0) cursor = off + t.length;
      per.push([off >= 0 ? shiftMarks(marks, off, t.length) : [],
        off >= 0 ? shiftGit(git, off, t.length) : null]);
    }
  }
  // logical column count (multicolumn cells span several)
  const ncolsOf = row => row.cells.reduce(
    (a, c) => a + (c.mc && c.mc.n > 1 ? c.mc.n : 1), 0);
  const NC = Math.max(1, ...m.rows.map(ncolsOf));
  const rulesAt = before => (m.rules || [])
    .filter(r => r.before === before);
  // \cmidrule(lr){2-5} → trim spec + 1-based logical column range
  const cmSpan = arg => {
    const mm = /\{(\d+)-(\d+)\}\s*$/.exec(arg || '');
    if (!mm) return null;
    const trim = /\(([^()]*)\)/.exec(arg || '');
    return {a: +mm[1], b: +mm[2], trim: trim ? trim[1] : ''};
  };
  // one display row per boundary; partial rules get their column range,
  // gaps between partial rules become borderless spacers
  const ruleRowsHtml = before => {
    const rs = rulesAt(before);
    if (!rs.length) return '';
    let html = '<tr class="rtrule">';
    let cursor = 1; // 1-based logical column the next segment starts at
    for (const r of rs) {
      const sp = (r.kind === 'cline' || r.kind === 'cmidrule')
        ? cmSpan(r.arg) : null;
      if (sp && sp.a >= 1 && sp.b <= NC && sp.b >= sp.a) {
        if (sp.a > cursor)
          html += `<td colspan="${sp.a - cursor}" class="rrulegap"></td>`;
        const cls = 'rcmidrule' + (sp.trim.includes('l') ? ' triml' : '') +
          (sp.trim.includes('r') ? ' trimr' : '');
        html += `<td colspan="${sp.b - sp.a + 1}" class="${cls}"></td>`;
        cursor = sp.b + 1;
      } else {
        html += `<td colspan="${NC}" class="rrule rr-${esc(r.kind)}"></td>`;
        cursor = NC + 1;
      }
    }
    return html + '</tr>';
  };
  let k = 0;
  // ALL rule rows must be INSIDE the <table> element — stray <tr> before
  // or after it gets foster-parented/dropped by the HTML parser
  let html = '<table class="rtab">';
  html += ruleRowsHtml(0); // toprule
  m.rows.forEach((row, ri) => {
    html += '<tr>';
    row.cells.forEach(c => {
      const pair = per.length ? per[k] : [null, null];
      k++;
      const span = c.mc && c.mc.n > 1 ? ` colspan="${c.mc.n}"` : '';
      html += `<td${span}>${renderInline(c.text, pair[0], pair[1])}</td>`;
    });
    html += '</tr>';
    html += ruleRowsHtml(ri + 1); // rules bound below this row
  });
  html += '</table>';
  return html;
}

function richTableMetaHtml(m, b) {
  // caption (with citet/cite chips resolving) + label chip — shared by
  // the table render and the grid editor preview
  const parts = [];
  if (m.caption) {
    const cOff = b.source.indexOf(m.caption.text);
    const cMarks = cOff >= 0
      ? shiftMarks(proofMarksFor(b), cOff, m.caption.text.length) : [];
    const cGit = cOff >= 0
      ? shiftGit(gitMarksFor(b), cOff, m.caption.text.length) : null;
    parts.push(`<figcaption class="figcap">${renderInline(m.caption.text, cMarks, cGit)}</figcaption>`);
  }
  if (m.label) parts.push(
    `<div class="mathlabels"><span class="refchip" data-label="${esc(m.label)}" ` +
    `title="click to jump to this table">label:${esc(m.label)}</span></div>`);
  return parts.join('');
}

function figureParts(src) {
  const ig = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/.exec(src);
  let caption = '';
  const cm = /\\caption\{/.exec(src);
  if (cm) {
    const g = readGroup(src, cm.index + cm[0].length - 1);
    if (g) caption = g.body;
  }
  return {path: ig ? ig[1].trim() : null, caption};
}

// the \caption{...} group of a block source as a spliceable span —
// {body, pre, post} so an edited caption body can be stitched back
// without touching the rest of the figure/table (\label, graphics…).
// post INCLUDES the group's closing brace (g.end is past it)
function captionSpan(src) {
  const cm = /\\caption(?:\[[^\]]*\])?\{/.exec(src);
  if (!cm) return null;
  const g = readGroup(src, cm.index + cm[0].length - 1);
  if (!g) return null;
  return {body: g.body, pre: src.slice(0, g.bodyStart),
    post: src.slice(g.end - 1)};
}

// ---- figure media: resolve \includegraphics paths before fetching ----
// raster args load directly (single request); extensionless / pdf / eps
// args resolve via the server first, so the file itself downloads once

const RASTER_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

function figureResolvedHtml(path, rel, key) {
  const src = `/files/${state.project}/${encodeURI(rel)}`;
  const figkey = ` data-figkey="${esc(key)}"`;
  if (/\.pdf$/i.test(rel)) {
    return `<embed class="figimg figpdf"${figkey} type="application/pdf" src="${src}" ` +
      `title="${esc(path)} → ${esc(rel)}">`;
  }
  if (/\.eps$/i.test(rel)) {
    return `<div class="figerr">${esc(path)} → ${esc(rel)} — EPS renders in ` +
      `the compiled PDF but has no browser preview.</div>`;
  }
  return `<img class="figimg"${figkey} src="${src}" data-orig="${esc(path)}" alt="figure">`;
}

function figureMediaHtml(path, key) {
  const cached = state.graphicCache.get(path);
  if (state.graphicCache.has(path)) {
    return cached ? figureResolvedHtml(path, cached, key)
      : `<div class="figerr">${esc(path)} — no matching graphics file found.</div>`;
  }
  // raster args are their own best guess: load directly; the error
  // fallback below resolves if the literal path turns out wrong
  if (RASTER_RE.test(path)) {
    return `<img class="figimg" data-figkey="${esc(key)}" ` +
      `src="/files/${state.project}/${encodeURI(path)}" ` +
      `data-orig="${esc(path)}" alt="figure">`;
  }
  // resolve BEFORE touching the file — a doomed <img> attempt would fetch
  // it twice (once as a failed image, once for the real embed)
  resolveGraphic(path).then(rel => {
    document.querySelectorAll(
      `.figimg.figpend[data-figpath="${CSS.escape(path)}"]`).forEach(ph => {
      ph.outerHTML = rel ? figureResolvedHtml(path, rel, ph.dataset.figkeyPending)
        : `<div class="figerr">${esc(path)} — no matching graphics file found.</div>`;
    });
  });
  return `<div class="figimg figpend" data-figpath="${esc(path)}" ` +
    `data-figkey-pending="${esc(key)}">resolving…</div>`;
}

function resolveGraphic(path) {
  if (state.graphicCache.has(path)) {
    return Promise.resolve(state.graphicCache.get(path));
  }
  if (state.graphicPending.has(path)) return state.graphicPending.get(path);
  const p = papi('/graphic?path=' + encodeURIComponent(path))
    .then(r => {
      const rel = r.path;
      if (/\.(pdf|eps)$/i.test(rel)) {
        // pdf/eps has no lightweight browser preview — when a png with the
        // same name exists, resolve to THAT for display. The pdf/eps stays
        // untouched for the LaTeX build, which keeps using the original
        // argument. Decided here so the cache never holds the pdf value:
        // a re-render in the twin-lookup window must not render the embed.
        return papi('/graphic?path=' +
            encodeURIComponent(rel.replace(/\.(pdf|eps)$/i, '.png')))
          .then(r2 => (r2.path && !/\.(pdf|eps)$/i.test(r2.path)) ? r2.path : rel)
          .catch(() => rel);
      }
      return rel;
    })
    .then(rel => {
      state.graphicCache.set(path, rel);
      state.graphicPending.delete(path);
      return rel;
    })
    .catch(() => {
      state.graphicCache.set(path, null);
      state.graphicPending.delete(path);
      return null;
    });
  state.graphicPending.set(path, p);
  return p;
}

// figure media nodes survive re-renders: an <embed> that is moved (not
// recreated) keeps its loaded document — pdf.js never reloads. Keyed by
// block id + includegraphics path, so a genuinely changed figure (path
// edited) still remounts with the new source
function harvestFigureMedia(root) {
  // a graphics change invalidated the cache: remount every figure so the
  // browser revalidates the (possibly changed) files instead of moving
  // stale nodes across
  if (state.dropLiveFigures) {
    state.dropLiveFigures = false;
    return new Map();
  }
  const map = new Map();
  root.querySelectorAll('[data-figkey]').forEach(n => map.set(n.dataset.figkey, n));
  return map;
}

function transplantFigureMedia(newRoot, live) {
  newRoot.querySelectorAll('[data-figkey]').forEach(n => {
    const old = live.get(n.dataset.figkey);
    if (old) n.replaceWith(old);
  });
}

function stripCommentDecorations(s) {
  // drop lines that hold nothing but % and - = . decorations (dotted/dashed
  // rules); the remaining lines keep their text, decoration runs stripped
  const lines = s.split('\n')
    .filter(line => line.replace(/[%\-=. \t]/g, '').length > 0);
  return lines.join('\n')
    .replace(/[-=.]{3,}/g, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function listItems(src) {
  // strip the outer \begin{env}[..] and \end{env}, then split top-level \item
  let s = src.replace(/^\s*\\begin\{[A-Za-z]+\*?\}(?:\[[^\]]*\])?/, '');
  const endIdx = s.lastIndexOf('\\end{');
  if (endIdx >= 0) s = s.slice(0, endIdx);
  const items = [];
  let depth = 0, cur = '', i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const bm = /^\\begin\{([A-Za-z]+\*?)\}/.exec(rest);
    if (bm) { depth++; cur += bm[0]; i += bm[0].length; continue; }
    const em = /^\\end\{([A-Za-z]+\*?)\}/.exec(rest);
    if (em && depth > 0) { depth--; cur += em[0]; i += em[0].length; continue; }
    if (depth === 0 && /^\\item\b/.test(rest)) {
      items.push(cur); cur = '';
      i += 5;
      continue;
    }
    cur += s[i]; i++;
  }
  items.push(cur);
  return items.map(x => x.replace(/^[\s{*]+/, '')).filter(x => x.trim().length);
}

// rebuild a list block's source with new item texts — preserves the env
// name, options and anything between \begin{env} and the first \item; the
// breaks between the items are written in `eol` (register #25)
function rebuildListSource(src, items, eol = '\n') {
  const bm = /\s*\\begin\{([A-Za-z]+\*?)\}(?:\[[^\]]*\])?/.exec(src);
  if (!bm) return null;
  const endIdx = src.lastIndexOf('\\end{');
  if (endIdx < 0) return null;
  const pre = src.slice(0, bm[0].length);
  const post = src.slice(endIdx);
  return pre + items.map(t => '\\item ' + t.replace(/^\s+/, '')).join(eol)
    + eol + post;
}

// ---- list quick edit: single click makes the items editable in place
// (render view, bullets stay); Enter adds a bullet, deleting an empty
// item's text plus one more backspace removes the bullet; double-click
// or ✎ upgrades to the full editor

let listQuickRef = null;

function listQuickItems() {
  return [...listQuickRef.ul.querySelectorAll('li[contenteditable]')]
    .map(li => li.textContent.replace(/\s+/g, ' ').trim());
}

function commitListQuick() {
  const q = listQuickRef;
  if (!q) return;
  // collect the texts BEFORE clearing the ref — listQuickItems reads it
  let items = listQuickItems().filter(t => t.length);
  if (!items.length) items = [''];
  listQuickRef = null;
  const src = rebuildListSource(q.src, items, blockEol(q.block));
  if (src === null || src === q.src) { rerenderBlock(q.block); return; }
  ppost(`/block/${q.id}/save`, {source: src}).then(res => {
    applyDoc(res.doc);
    toast('List saved');
    refreshGitSoon();
  }).catch(e => {
    handleOpError(e, q.block);
    rerenderBlock(q.block);
  });
}

function cancelListQuick() {
  const q = listQuickRef;
  if (!q) return;
  listQuickRef = null;
  rerenderBlock(q.block);
}

function openListQuickEdit(b, ev) {
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    if (state.edit) closeEditor();
    commitDirtyRawFiles();
    if (state.inlineEdit) commitInlineEdit();
    if (tableQuickRef) commitTableQuick();
    if (listQuickRef) commitListQuick();
    clearBlockSelection();
    const node = document.querySelector(`.block[data-id="${b2.id}"]`);
    const ul = node && node.querySelector('ul.rtext, ol.rtext');
    const env = ul && /\\begin\{(itemize|enumerate|description)\}/
      .exec(b2.source);
    if (!ul || !env) return;
    const items = listItems(b2.source);
    if (!items.length) return;
    // the lis become plain-text editors of their item source (the bullet
    // markers stay rendered); Enter adds, Backspace removes
    const lis = [...ul.children].filter(n => n.tagName === 'LI');
    lis.forEach((li, i) => {
      li.textContent = items[i] !== undefined ? items[i] : '';
      li.contentEditable = 'true';
      li.spellcheck = false;
      li.addEventListener('keydown', e => listQuickKeydown(e, li));
    });
    ul.classList.add('list-edit');
    listQuickRef = {id: b2.id, block: b2, ul, src: b2.source,
      env: env[1]};
    // focus the clicked item (caret at the click point)
    let li = ev && ev.target.closest && ev.target.closest('li');
    if (!li || !ul.contains(li)) li = lis[0];
    li.focus();
    if (ev && document.caretRangeFromPoint) {
      try {
        const r = document.caretRangeFromPoint(ev.clientX, ev.clientY);
        if (r && li.contains(r.startContainer)) {
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
        }
      } catch (e) { /* caret at start */ }
    }
    node.querySelector('.bcontent').append(el('div', 'qtabhint',
      'Enter: new item · Backspace on an empty item removes it · ' +
      'Esc cancels · Ctrl+Enter saves'));
  });
}

function listQuickKeydown(e, li) {
  const q = listQuickRef;
  if (!q) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.stopPropagation();
    commitListQuick();
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancelListQuick();
    return;
  }
  if (e.key === 'Enter') {
    // new bullet after this one; text after the caret moves into it and
    // the item keeps only what is LEFT of the caret. The selection range
    // is collapsed for a bare caret — deleting THAT removes nothing, so
    // an explicit caret→end range does the split
    e.preventDefault();
    e.stopPropagation();
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    if (!li.contains(r.endContainer) && r.endContainer !== li) return;
    const restRange = document.createRange();
    restRange.selectNodeContents(li);
    restRange.setStart(r.endContainer, r.endOffset);
    const rest = restRange.toString();
    restRange.deleteContents();   // li now ends at the caret
    const lis = [...q.ul.querySelectorAll('li[contenteditable]')];
    const idx = lis.indexOf(li);
    const newLi = document.createElement('li');
    newLi.contentEditable = 'true';
    newLi.spellcheck = false;
    newLi.textContent = rest;
    newLi.addEventListener('keydown', e => listQuickKeydown(e, newLi));
    if (idx + 1 < lis.length)
      lis[idx + 1].before(newLi);
    else
      q.ul.append(newLi);
    newLi.focus();
    return;
  }
  if (e.key === 'Backspace') {
    const sel = getSelection();
    const atStart = !sel.rangeCount ||
      (sel.isCollapsed && sel.getRangeAt(0).startOffset === 0 &&
       !sel.getRangeAt(0).toString());
    const lis = [...q.ul.querySelectorAll('li[contenteditable]')];
    const idx = lis.indexOf(li);
    if (!atStart) return;      // normal text deletion inside the item
    if (li.textContent.trim() === '') {
      // empty item + one more backspace: the bullet goes away
      e.preventDefault();
      e.stopPropagation();
      if (lis.length <= 1) return;   // never empty the whole list here
      const prev = lis[idx - 1] || lis[idx + 1];
      li.remove();
      if (prev) prev.focus();
    } else if (idx > 0) {
      // backspace at the start of a non-empty item merges it upward
      e.preventDefault();
      e.stopPropagation();
      const prev = lis[idx - 1];
      const p = prev.textContent.replace(/\s+$/, '');
      prev.textContent = p + (p ? ' ' : '') + li.textContent;
      li.remove();
      // caret at the join point
      const sel2 = getSelection();
      const r = document.createRange();
      r.selectNodeContents(prev);
      r.collapse(false);
      sel2.removeAllRanges();
      sel2.addRange(r);
      prev.focus();
    }
  }
}

const EDITABLE = new Set(['paragraph', 'section', 'math', 'list', 'table',
  'figure', 'env', 'comment']);

// a comment whose display text is only % (after stripping -/= rules)
function isBlankComment(b) {
  return b.type === 'comment' &&
    stripCommentDecorations(b.source).replace(/%/g, '').trim() === '';
}

/* ------------------------------------------------------------------ */
/* block content renderers                                             */
/* ------------------------------------------------------------------ */

// a removed-since-HEAD block rendered as a red ghost placeholder row
function ghostEl(g) {
  const node = el('div', 'block git-ghost');
  node.dataset.ghost = g.gid;
  node.append(el('span', 'ghostbadge', 'removed'));
  const content = el('div', 'bcontent ghostcontent');
  const full = g.text.replace(/\\s+/g, ' ').trim();
  content.innerHTML = `<span class="git-del" data-full="${esc(full).replace(/"/g, '&quot;')}">${esc(full.length > 400 ? full.slice(0, 400) + '…' : full)}</span>`;
  node.append(content);
  return node;
}

function blockById(id) {
  return state.doc.blocks.find(b => b.id === id) || null;
}

function renderBlockContent(b) {
  switch (b.type) {
    case 'preamble': {
      const first = (b.source.match(/\\documentclass[^\n]*/) || [''])[0];
      return `<div><div>${esc(first)}</div>` +
        `<div style="color:#999;font-size:.85em">${b.source.split('\n').length} lines of document settings — edit via raw mode (sidebar)</div></div>`;
    }
    case 'enddoc':
      return esc(b.source.trim());
    case 'comment':
      // decorative -/= rules in comments are stripped for display only;
      // comments that end up empty (lone % separator lines) are not shown
      if (isBlankComment(b)) return '';
      return esc(stripCommentDecorations(b.source));
    case 'section': {
      const lv = Math.min((b.meta && b.meta.level) || 2, 4);
      const num = state.secNums ? state.secNums.get(b.id) : null;
      // titles may contain math: \section{Index ($\Omega_R$)}
      const collapsed = state.collapsed && state.collapsed.has(b.id);
      const chev = `<button class="collapsebtn" title="${collapsed ? 'Expand' : 'Collapse'} section">${collapsed ? '▸' : '▾'}</button>`;
      const title = (b.meta && b.meta.title) || '';
      // marks live in block-source coordinates; the title starts after '{'
      const titleMarks = shiftMarks(proofMarksFor(b), b.source.indexOf('{') + 1, title.length);
      const titleGit = shiftGit(gitMarksFor(b), b.source.indexOf('{') + 1, title.length);
      return `<h${lv} class="blk">${chev}${num ? num + ' ' : ''}${renderInline(title, titleMarks, titleGit)}</h${lv}>`;
    }
    case 'paragraph':
      return `<div class="rtext">${renderInline(b.source, proofMarksFor(b), gitMarksFor(b))}</div>`;
    case 'math': {
      const labels = mathLabels(b.source);
      return `<div class="disp-math">${katexSpan(displayTex(b), true)}` +
        (labels.length ? `<div class="mathlabels">${labelChips(labels)}</div>` : '') +
        `</div>`;
    }
    case 'list': {
      const isOrd = b.meta && b.meta.env === 'enumerate';
      const marks = proofMarksFor(b);
      let cursor = 0; // items appear in order — track each item's source offset
      const items = listItems(b.source).map(it => {
        let off = b.source.indexOf(it, cursor);
        if (off < 0) off = b.source.indexOf(it);
        if (off >= 0) cursor = off + it.length;
        const gm = off >= 0 ? shiftGit(gitMarksFor(b), off, it.length) : null; return `<li>${renderInline(it, off >= 0 ? shiftMarks(marks, off, it.length) : [], gm)}</li>`;
      });
      const tag = isOrd ? 'ol' : 'ul';
      return `<${tag} class="rtext">${items.join('')}</${tag}>`;
    }
    case 'table': {
      // rich model first: spans, booktabs rules, cmidrule ranges, wrapper
      // caption/label — falls back to the simple/lenient paths for exotic
      // tables the rich parser rejects
      const M = parseTableRich(b.source);
      if (M) {
        const meta = richTableMetaHtml(M, b);
        const cap = M.caption && M.caption.pos === 'above' ? meta : '';
        const capBelow = (!M.caption || M.caption.pos !== 'above') ? meta : '';
        return `<div class="tabwrap">` + cap + renderRichTableHTML(M, b) +
          capBelow + `</div>`;
      }
      const t = parseTabular(b.source);
      if (t) return renderTableHTML(t.grid, proofMarksFor(b), b.source, gitMarksFor(b));
      const L = parseTabularLenient(b.source);
      if (L) {
        const cOff = L.caption ? b.source.indexOf(L.caption) : -1;
        const cMarks = cOff >= 0 ? shiftMarks(proofMarksFor(b), cOff, L.caption.length) : [];
        const cGit = cOff >= 0 ? shiftGit(gitMarksFor(b), cOff, L.caption.length) : null;
        return `<div class="tabwrap">` +
          renderTableHTML(L.grid, proofMarksFor(b), b.source, gitMarksFor(b)) +
          (L.caption ? `<figcaption class="figcap">${renderInline(L.caption, cMarks, cGit)}</figcaption>` : '') +
          (L.labels.length ? `<div class="mathlabels">${labelChips(L.labels)}</div>` : '') +
          `<div class="editnote">preview — edit as source for exact layout</div></div>`;
      }
      return `<div class="envcard">${esc(b.source)}</div>`;
    }
    case 'figure': {
      const {path, caption} = figureParts(b.source);
      if (!path) return `<div class="figerr">${esc(b.source)}</div>`;
      const img = figureMediaHtml(path, b.id + '\u0000' + path);
      const cOff = caption ? b.source.indexOf(caption) : -1;
      const cMarks = cOff >= 0 ? shiftMarks(proofMarksFor(b), cOff, caption.length) : [];
      const cGit = cOff >= 0 ? shiftGit(gitMarksFor(b), cOff, caption.length) : null;
      // the figure's \label as a clickable chip — the global refchip
      // handler jumps to it (labelBlock finds the block by its label)
      const lm = /\\label\{([^{}]*)\}/.exec(b.source);
      const lbl = lm ? lm[1].trim() : null;
      return `<figure class="blkfig">${img}` +
        (caption ? `<figcaption class="figcap">${renderInline(caption, cMarks, cGit)}</figcaption>` : '') +
        (lbl ? `<div class="mathlabels"><span class="refchip" data-label="${esc(lbl)}" title="click to jump to this figure">label:${esc(lbl)}</span></div>` : '') +
        `</figure>`;
    }
    default:
      return renderEnv(b);
  }
}

// environments whose body is ordinary typeset text: rendered like a
// paragraph, in the environment's own alignment. Every other environment —
// code listings, drawings, unknown names — keeps the raw-source card:
// unknown markup is shown, never guessed
const TEXT_ENVS = new Set([
  'center', 'flushleft', 'flushright',
  'quote', 'quotation', 'verse', 'abstract',
  'minipage', 'titlepage', 'sloppypar',
  'adjustwidth', 'adjustwidth*', 'multicols', 'multicols*',
  'leftbar', 'framed', 'oframed', 'shaded', 'shaded*', 'snugshade', 'snugshade*',
  // theorem-like bodies (amsthm and friends use these names by convention)
  'theorem', 'lemma', 'corollary', 'proposition', 'definition', 'example',
  'proof', 'remark', 'note', 'claim', 'fact', 'observation', 'assumption',
  'hypothesis', 'problem', 'solution', 'exercise', 'conjecture', 'notation',
  'summary', 'acknowledgement', 'acknowledgements',
]);
const ENV_ALIGN = {center: 'center', flushright: 'right'};
const QUOTE_ENVS = new Set(['quote', 'quotation', 'verse', 'abstract']);

// the body of an environment block: after \begin{name} (a begin line that
// holds nothing but arguments is dropped — \begin{minipage}[t]{0.5\linewidth})
// and before \end{name}. null when the source does not have that shape
function envBody(src, name) {
  const nm = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bm = new RegExp('^\\s*\\\\begin\\{' + nm + '\\}').exec(src);
  const em = new RegExp('\\\\end\\{' + nm + '\\}[ \\t\\r]*$').exec(src);
  if (!bm || !em) return null;
  let start = bm[0].length;
  const eol = src.indexOf('\n', start);
  if (eol >= 0 && /^[ \t]*(?:\[[^\]\n]*\]|\{[^{}\n]*\})*[ \t]*(?:%[^\n]*)?$/.test(src.slice(start, eol))) {
    start = eol + 1;
  }
  let end = em.index;
  // the line break(s) before \end are separators, not text (CRLF too)
  while (end > start && (src[end - 1] === '\n' || src[end - 1] === '\r')) end--;
  return {text: src.slice(start, end), start};
}

function renderEnv(b) {
  // the name comes from the source, so the source editor's live preview
  // follows a renamed environment before the block is saved
  const bm = /^\s*\\begin\{([A-Za-z]+\*?)\}/.exec(b.source);
  const name = bm ? bm[1] : ((b.meta && b.meta.name) || '?');
  const body = TEXT_ENVS.has(name) ? envBody(b.source, name) : null;
  if (!body) {
    return `<div class="envcard">environment: <b>${esc(name)}</b>\n${esc(b.source)}</div>`;
  }
  const cls = 'rtext envtext' +
    (ENV_ALIGN[name] ? ' env-' + ENV_ALIGN[name] : '') +
    (QUOTE_ENVS.has(name) ? ' env-quote' : '');
  const len = body.text.length;
  return `<div class="${cls}"><div class="envlabel">${esc(name)}</div>` +
    renderInline(body.text, shiftMarks(proofMarksFor(b), body.start, len),
      shiftGit(gitMarksFor(b), body.start, len)) + '</div>';
}

// image fallback: try common extensions before giving up
document.addEventListener('error', ev => {
  const img = ev.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.orig) return;
  if (!img.dataset.tried) img.dataset.tried = '0';
  const tries = ['', '.png', '.jpg', '.jpeg'];
  const n = +img.dataset.tried;
  if (n < tries.length) {
    img.dataset.tried = String(n + 1);
    img.src = `/files/${state.project}/` + encodeURI(img.dataset.orig + tries[n]);
  } else {
    img.replaceWith(el('div', 'figerr', '⚠ image not found: ' + esc(img.dataset.orig)));
  }
}, true);

/* ------------------------------------------------------------------ */
/* document rendering                                                  */
/* ------------------------------------------------------------------ */

function renderAll() {
  computeSectionNumbers();
  renderSidebar();
  renderContent();
  renderGit();
  renderProof();
}

// document-order section numbering (section → 1, subsection → 1.1, …)
function computeSectionNumbers() {
  state.secNums = new Map();
  if (!state.doc) return;
  const counters = [0, 0, 0, 0]; // chapter, section, subsection, subsubsection
  for (const b of state.doc.blocks) {
    if (b.type !== 'section') continue;
    const lv = Math.min((b.meta && b.meta.level) || 2, 4);
    counters[lv - 1]++;
    for (let i = lv; i < 4; i++) counters[i] = 0;
    state.secNums.set(b.id, counters.slice(1, lv).join('.'));
  }
}

function renderSidebar() {
  // projects as a list, most recently used first; compile/remove per row
  const pl = $('#projlist');
  pl.innerHTML = '';
  for (const p of state.projects) {
    const row = el('div', 'pitem' + (p.id === state.project ? ' current' : ''));
    row.title = p.main;
    const name = el('span', 'pname', esc(p.name));
    name.onclick = () => switchProject(p.id);
    const tools = el('span', 'ptools');
    const pdfBtn = el('button', 'ptoolbtn', 'PDF');
    pdfBtn.title = 'Compile this project and view the PDF';
    pdfBtn.onclick = ev => { ev.stopPropagation(); compileProject(p.id); };
    const delBtn = el('button', 'ptoolbtn danger', '✕');
    delBtn.title = 'Remove this project';
    delBtn.onclick = ev => { ev.stopPropagation(); removeProject(p.id); };
    tools.append(pdfBtn, delBtn);
    row.append(name, tools);
    pl.append(row);
  }

  const fl = $('#filelist');
  fl.innerHTML = '';
  const ol = $('#outline');
  ol.innerHTML = '';
  if (!state.doc) return;
  for (const f of state.doc.files) {
    const btn = el('button', 'fitem' + (f.path === state.doc.main ? ' main' : ''));
    btn.dataset.file = f.path;
    btn.innerHTML = `<span class="fpath">${esc(f.path)}</span><span class="fraw">raw ✎</span>`;
    btn.querySelector('.fraw').onclick = ev => {
      ev.stopPropagation();
      openRaw(f.path);
    };
    btn.onclick = () => {
      const first = state.doc.blocks.find(b => b.file === f.path);
      if (first) scrollToBlock(first.id);
    };
    fl.append(btn);
  }
  // collapsible outline: build the section tree, hide entries whose
  // ancestors are folded
  if (!state.outlineCollapsed) state.outlineCollapsed = new Set();
  const secs = state.doc.blocks.filter(b => b.type === 'section');
  const entries = [];
  const stack = [];
  for (const b of secs) {
    const lv = (b.meta && b.meta.level) || 2;
    while (stack.length && stack[stack.length - 1].lv >= lv) stack.pop();
    entries.push({b, lv, parent: stack.length ? stack[stack.length - 1].id : null});
    stack.push({id: b.id, lv});
  }
  const byId = new Map(entries.map(e => [e.b.id, e]));
  const hasKids = new Set(entries.filter(e => e.parent).map(e => e.parent));
  const hiddenByFold = new Set();
  for (const e of entries) {
    let p = e.parent;
    while (p) {
      if (state.outlineCollapsed.has(p)) hiddenByFold.add(e.b.id);
      p = (byId.get(p) || {}).parent || null;
    }
  }
  for (const e of entries) {
    if (hiddenByFold.has(e.b.id)) continue;
    const item = el('button', 'oitem');
    item.style.setProperty('--indent', (e.lv - 1));
    item.dataset.block = e.b.id;
    const num = state.secNums.get(e.b.id);
    const collapsed = state.outlineCollapsed.has(e.b.id);
    const chev = hasKids.has(e.b.id)
      ? `<span class="ochev" data-oc="${e.b.id}" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '▸' : '▾'}</span>`
      : '<span class="ochev noleaf"></span>';
    item.innerHTML = chev + (num ? num + '&nbsp;&nbsp;' : '') +
      renderInline(e.b.meta.title || '(untitled)');
    if (e.b.type === 'section') {
      item.draggable = true;
      item.title = 'Drag to move the whole section';
      item.addEventListener('dragstart', ev => {
        _outlineDrag = e.b;
        ev.dataTransfer.setData('text/plain', e.b.id);
        ev.dataTransfer.effectAllowed = 'move';
        item.classList.add('dragging');
      });
      item.addEventListener('dragend', () => {
        _outlineDrag = null;
        item.classList.remove('dragging');
        document.querySelectorAll('#outline .oitem')
          .forEach(o => o.classList.remove('drop-before', 'drop-after'));
      });
      item.addEventListener('dragover', ev => {
        const d = _outlineDrag;
        // legal targets: same file, same or higher level (the move op
        // swaps a section chunk past same-or-higher-level headings)
        if (!d || d.id === e.b.id || d.file !== e.b.file) return;
        if (((e.b.meta || {}).level || 2) > ((d.meta || {}).level || 2)) return;
        ev.preventDefault();
        ev.dataTransfer.dropEffect = 'move';
        document.querySelectorAll('#outline .oitem')
          .forEach(o => o.classList.remove('drop-before', 'drop-after'));
        const r2 = item.getBoundingClientRect();
        item.classList.add(
          (ev.clientY - r2.top) < r2.height / 2 ? 'drop-before' : 'drop-after');
      });
      item.addEventListener('drop', ev => {
        ev.preventDefault();
        const d = _outlineDrag;
        document.querySelectorAll('#outline .oitem')
          .forEach(o => o.classList.remove('drop-before', 'drop-after'));
        if (!d || d.id === e.b.id) return;
        if (d.file !== e.b.file) {
          toast("Sections can't move between files", true);
          return;
        }
        if (((e.b.meta || {}).level || 2) > ((d.meta || {}).level || 2)) return;
        const r2 = item.getBoundingClientRect();
        const before = (ev.clientY - r2.top) < r2.height / 2;
        const mv = outlineMoveParams(d, e.b, before);
        if (!mv) return; // already at that spot
        ppost(`/block/${d.id}/move`, mv).then(res => {
          applyDoc(res.doc);
          toast('Section moved');
        }).catch(err => toast('Move failed: ' + err.message, err));
      });
    }
    item.onclick = ev => {
      const chevEl = ev.target.closest('.ochev');
      if (chevEl && !chevEl.classList.contains('noleaf')) {
        state.outlineCollapsed.has(e.b.id)
          ? state.outlineCollapsed.delete(e.b.id)
          : state.outlineCollapsed.add(e.b.id);
        renderSidebar();
        return;
      }
      scrollToBlock(e.b.id);
    };
    ol.append(item);
  }
  updateOutlineCurrent();
  applyOutlineGitMarks();
}

let _outlineDrag = null; // outline item currently being dragged (block obj)

// translate "drop section x before/after section z" into the move op's
// direction + positions: the op swaps a section chunk past same-or-higher
// level headings, so k such headings up/down define the landing spot
function outlineMoveParams(x, z, before) {
  const secs = state.doc.blocks.filter(b2 => b2.type === 'section' &&
    b2.file === x.file);
  const L = (x.meta || {}).level || 2;
  const rel = t2 => ((t2.meta || {}).level || 2) <= L;
  const ix = secs.indexOf(x), iz = secs.indexOf(z);
  if (ix < 0 || iz < 0) return null;
  const above = secs.slice(0, ix).filter(rel);
  const below = secs.slice(ix + 1).filter(rel);
  if (iz < ix) {
    // up-move lands before the p-th nearest relevant heading above —
    // count from z (inclusive) up to x
    const p = above.length - above.indexOf(z);
    if (!before) return p === 1 ? null : {direction: 'up', positions: p - 1};
    return {direction: 'up', positions: p};
  }
  const m = below.indexOf(z);     // z is the (m+1)-th relevant heading below
  if (before) return m === 0 ? null : {direction: 'down', positions: m};
  return {direction: 'down', positions: m + 1};
}

// highlight the outline entry for the section currently on screen
function updateOutlineCurrent() {
  if (!state.doc) return;
  let currentId = null;
  for (const b of state.doc.blocks) {
    if (b.type !== 'section') continue;
    const node = document.querySelector(`.block[data-id="${b.id}"]`);
    // hidden blocks (collapsed, blank comment separators) sit at 0/0 and
    // would always "pass" — skip them or they pin the indicator
    if (!node || !node.offsetHeight) continue;
    if (node.getBoundingClientRect().top <= 140) currentId = b.id;
  }
  document.querySelectorAll('#outline .oitem').forEach(it =>
    it.classList.toggle('current', it.dataset.block === currentId));
  // highlight the raw file the visible content belongs to
  let currentFile = null;
  for (const b of state.doc.blocks) {
    const node = document.querySelector(`.block[data-id="${b.id}"]`);
    if (!node || !node.offsetHeight) continue;
    if (node.getBoundingClientRect().top <= 140) currentFile = b.file;
  }
  document.querySelectorAll('#filelist .fitem').forEach(it =>
    it.classList.toggle('current', it.dataset.file === currentFile));
}

function scrollToBlock(id) {
  const node = $(`.block[data-id="${id}"]`);
  if (node) node.scrollIntoView({behavior: 'smooth', block: 'start'});
}

/* ------------------------------------------------------------------ */
/* collapsible sections                                                */
/* ------------------------------------------------------------------ */

// ids of blocks hidden because they sit inside a collapsed section
function computeCollapsedIds(blocks) {
  const hidden = new Set();
  let hideLevel = null, rootId = null;
  for (const b of blocks) {
    if (b.type === 'section') {
      const lv = (b.meta && b.meta.level) || 2;
      if (hideLevel !== null && lv <= hideLevel) { hideLevel = null; rootId = null; }
      if (hideLevel === null && state.collapsed.has(b.id)) { hideLevel = lv; rootId = b.id; }
    }
    if (hideLevel !== null && b.id !== rootId) hidden.add(b.id);
  }
  return hidden;
}

function toggleCollapse(b) {
  state.collapsed.has(b.id) ? state.collapsed.delete(b.id) : state.collapsed.add(b.id);
  const content = $('#content');
  const node = document.querySelector(`.block[data-id="${b.id}"]`);
  const prevTop = node ? node.getBoundingClientRect().top : null;
  renderContent();
  const fresh = document.querySelector(`.block[data-id="${b.id}"]`);
  if (fresh && prevTop !== null) {
    content.scrollTop += fresh.getBoundingClientRect().top - prevTop;
  }
}

function renderContent() {
  closeOrphanAutocomplete(); // rebuilt editors leave no blur behind
  const c = $('#content');
  // figure <embed>s are moved into the new DOM, not recreated — moving
  // keeps the loaded document, so pdf.js never reloads on a re-render
  const oldDoc = c.querySelector('.doc');
  const liveFigures = oldDoc ? harvestFigureMedia(oldDoc) : null;
  // everything that must survive the rebuild is captured BEFORE the wipe.
  // Once the old nodes are out of the document the segments are gone, and
  // a removed focused element is no longer the active element — captured
  // below it, these keeps always came back empty (TESTING.md #14)
  // in sbs mode the tracked raw files' texts and caret move across the
  // re-render (the segments themselves are rebuilt)
  const rawKeep = state.sbs ? harvestRawKeep() : null;
  // a focused raw segment is an open editor too: its caret (and an open
  // completion popup) come back in the rebuilt segment — tracked or not;
  // nothing is tracked before the first keystroke. A background re-render
  // landing there used to drop the focus, and with it every keystroke
  // typed next
  const rawFocus = state.sbs ? rawFocusKeep() : null;
  // an open inline editor must survive this re-render: capture its node
  // and caret offset, reattach below (keeps the editor open across git
  // refreshes and other re-renders — no more silent editor ejection)
  let inlineKeepNode = null, inlineKeepCaret = null;
  if (state.inlineEdit) {
    const ref = state.inlineEdit;
    const s = getSelection();
    if (s.rangeCount && ref.ec.contains(s.anchorNode)) {
      const w2 = document.createTreeWalker(ref.ec, NodeFilter.SHOW_TEXT);
      let t2 = 0, found = false;
      while (w2.nextNode()) {
        const tn2 = w2.currentNode;
        if (tn2 === s.anchorNode) { inlineKeepCaret = t2 + s.anchorOffset; found = true; break; }
        t2 += tn2.nodeValue.length;
      }
      if (found) inlineKeepNode = ref.ec;
    }
  }
  c.innerHTML = '';
  if (!state.doc) {
    c.append(el('div', 'emptystate',
      '<h2>No project open</h2><p>Click ＋ in the sidebar to open a main .tex file from disk.</p>'));
    return;
  }
  // diff-only mode: render just the blocks that differ from git HEAD
  const diffMode = state.gitShowDiff && state.git && state.git.repo;
  let blocks = state.doc.blocks;
  if (diffMode) blocks = blocks.filter(b => state.gitChanged.has(b.id));
  if (diffMode) {
    const bar = el('div', 'diffbar');
    bar.append(el('span', '', state.gitChanged.size
      ? `Diff view — ${state.gitChanged.size} changed block${state.gitChanged.size === 1 ? '' : 's'}`
      : 'Diff view — nothing differs from HEAD'));
    const exit = el('button', 'edbtn', 'Exit');
    exit.title = 'Back to the full document';
    exit.onclick = toggleDiffOnly;
    bar.append(el('span', 'spacer'), exit);
    c.append(bar);
    if (!blocks.length) {
      c.append(el('div', 'emptystate',
        '<h2>No changes</h2><p>Nothing differs from the last commit.</p>'));
      return;
    }
  }
  const hiddenIds = computeCollapsedIds(blocks);
  // side-by-side: the sheet doubles in width — two document columns
  const docEl = el('div', 'doc' + (state.sbs ? ' sbs' : ''));
  // git ghost rows: blocks removed since HEAD (only with highlighting on)
  const ghosts = (state.gitHl && state.git && state.git.repo
    && state.gitDiff && state.gitDiff.ghosts) ? state.gitDiff.ghosts : [];
  const pending = ghosts.slice();
  const flushGhosts = (beforeId) => {
    const out = [];
    for (let g = pending.length - 1; g >= 0; g--) {
      if (pending[g].before_id === beforeId) {
        out.unshift(ghostEl(pending.splice(g, 1)[0]));
      }
    }
    return out;
  };
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const h = hiddenIds.has(b.id);
    if (state.sbs) {
      // one grid row per block: rendered left, raw right — the browser
      // aligns the cells, so the raw text can never drift or overlap
      const firstOfFile = i === 0 || blocks[i - 1].file !== b.file;
      const lastOfFile = i + 1 >= blocks.length ||
        blocks[i + 1].file !== b.file;
      const row = el('div', 'sbsrow' +
        (h || isBlankComment(b) ? ' b-collapsed' : ''));
      // left cell: the block plus a hover add-block bar above it
      const left = el('div', 'sbsl');
      left.append(insertLine(b, h || isBlankComment(b)), blockEl(b),
        insertFiller(b, h || isBlankComment(b)));
      // an open inline editor for THIS block moves back into place
      if (inlineKeepNode && state.inlineEdit && state.inlineEdit.id === b.id) {
        const freshBc = left.querySelector('.bcontent');
        if (freshBc) freshBc.replaceWith(inlineKeepNode);
      }
      row.append(left, rawSeg(b, firstOfFile, lastOfFile));
      docEl.append(row);
      if (state.sbs) continue;
    } else {
      docEl.append(blockEl(b, h));
    }
    if (EDITABLE.has(b.type)) {
      // the insert line sits between two blocks: visible only if both are;
      // never between a heading and the \label{} that names it
      const next = i + 1 < blocks.length ? blocks[i + 1] : null;
      const headingLabel = b.type === 'section' && next &&
        next.source.trimStart().startsWith('\\label{');
      const nextH = i + 1 < blocks.length ? hiddenIds.has(blocks[i + 1].id) : h;
      if (!headingLabel && !state.sbs) docEl.append(insertLine(b, h || nextH));
    }
  }
  for (const ge of (flushGhosts(null) || [])) docEl.append(ge);
  if (pending.length) pending.forEach(g => docEl.append(ghostEl(g))); // anchors hidden
  if (liveFigures && liveFigures.size) transplantFigureMedia(docEl, liveFigures);
  c.append(docEl);
  // the keeps go back once the new tree is in the document: a segment or
  // an editor that is not in the document yet can take neither the caret
  // nor the focus
  if (state.sbs && rawKeep && rawKeep.length) restoreRawKeep(rawKeep);
  // an open inline editor was moved back into place — restore its caret
  if (inlineKeepNode && state.inlineEdit && state.inlineEdit.ec === inlineKeepNode) {
    const w2 = document.createTreeWalker(inlineKeepNode, NodeFilter.SHOW_TEXT);
    let t2 = 0, n2 = null;
    while (w2.nextNode()) {
      const tn2 = w2.currentNode;
      if (inlineKeepCaret <= t2 + tn2.nodeValue.length) { n2 = tn2; break; }
      t2 += tn2.nodeValue.length;
    }
    if (n2) {
      const r2 = document.createRange();
      r2.setStart(n2, Math.max(0, inlineKeepCaret - t2));
      r2.collapse(true);
      const s2 = getSelection();
      s2.removeAllRanges();
      s2.addRange(r2);
      inlineKeepNode.focus();
    }
  }
  rawFocusRestore(rawFocus);
}

function insertLine(b, hidden = false) {
  const line = el('div', 'insertline' + (hidden ? ' b-collapsed' : ''));
  line.title = 'Insert block here…';
  line.onclick = ev => {
    ev.stopPropagation();
    // with a block selection, clicking the bar MOVES the selection here —
    // the bar follows block b, so the landing spot is after b
    if (state.selBlocks.length &&
        !state.selBlocks.includes(b.id)) {
      moveSelectedBlocks(b.id, false);
      return;
    }
    showInsertMenu(b, ev);
  };
  line.append(el('span', 'insertbtn', '+'));
  return line;
}

// side-by-side only: fills the leftover space BELOW a rendered block
// (the raw column often runs taller) so the whole gap is a click target
// for adding a block — same semantics as the bar: insert/move after b
function insertFiller(b, hidden = false) {
  const fill = el('div', 'sbsfill' + (hidden ? ' b-collapsed' : ''));
  fill.title = 'Click to add a block here…';
  fill.append(el('span', 'insertbtn', '+'));
  // a mousedown that just dismissed an inline editor must not also open
  // the insert menu on the same click
  let downHadEditor = false;
  fill.addEventListener('mousedown', () => {
    downHadEditor = !!state.inlineEdit;
  });
  fill.onclick = ev => {
    ev.stopPropagation();
    if (downHadEditor) { downHadEditor = false; return; }
    if (state.selBlocks.length && !state.selBlocks.includes(b.id)) {
      moveSelectedBlocks(b.id, false);   // the filler sits BELOW b
      return;
    }
    showInsertMenu(b, ev);
  };
  return fill;
}

/* ------------------------------------------------------------------ */
/* line endings                                                         */
/* ------------------------------------------------------------------ */

// Every break the app makes takes a convention — '\r\n' or '\n': that of
// the edited text, else of its file, else of its document, else LF. Written
// as a bare '\n' it left mixed line endings behind in every CRLF file
// (TESTING.md #25). A CRLF block ends in a lone \r — the \n that completes
// that break sits in the separator after it — so a lone \r is nobody's
// convention.

// '' when the text has no break, only lone \r, or a tie
function eolOf(text) {
  let crlf = 0, lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\n') continue;
    if (text[i - 1] === '\r') crlf++; else lf++;
  }
  return crlf > lf ? '\r\n' : lf > crlf ? '\n' : '';
}

// every break of a text (CRLF, a lone \r or LF) in one convention
function toEol(text, eol) {
  return text.replace(/\r\n|\r|\n/g, eol);
}

// a file as the model carries it: what precedes its first block, every
// block's source and the separator the server sent. The estimate
// sepAfterBlock falls back to is LF whatever the file has: never counted.
function fileText(path) {
  const doc = state.doc;
  if (!doc) return '';
  const f = doc.files && doc.files.find(x => x.path === path);
  return ((f && f.lead) || '') + doc.blocks
    .filter(b => b.file === path)
    .map(b => b.source + (b.sep !== undefined ? b.sep : '')).join('');
}

function fileEol(path) {
  const doc = state.doc;
  if (!doc) return '\n';
  const own = eolOf(fileText(path));
  if (own) return own;
  const all = (doc.files || []).map(f => fileText(f.path)).join('');
  return eolOf(all) || '\n';
}

// the break a new line gets in a block
function blockEol(b) {
  return eolOf(b.source) || fileEol(b.file);
}

// A <textarea> hands its value back with every break as LF. Give an edited
// text its breaks back: lines the original still has keep their own ending,
// every other break takes `eol` — an untouched CRLF text comes back byte for
// byte, new lines follow the file, and a mixed original keeps its stray
// endings wherever nothing was typed. Above EOL_ALIGN_MAX line pairs the
// alignment is skipped and every break takes `eol`.
const EOL_ALIGN_MAX = 4e6;

function withOriginalEol(text, original, eol) {
  const next = toEol(text, '\n').split('\n');
  const old = [];
  let start = 0;
  for (let i = 0; i < original.length; i++) {
    if (original[i] !== '\n') continue;
    const cut = original[i - 1] === '\r' ? i - 1 : i;
    old.push({t: original.slice(start, cut), e: original.slice(cut, i + 1)});
    start = i + 1;
  }
  if (start < original.length) {
    const tail = original.slice(start);
    const cr = tail.endsWith('\r');
    old.push({t: cr ? tail.slice(0, -1) : tail, e: cr ? '\r' : ''});
  }
  const ends = new Array(next.length).fill(eol);
  const m = old.length, n = next.length;
  if (m && n > 1 && m * n <= EOL_ALIGN_MAX) {
    // longest common subsequence of the line texts
    const L = new Uint16Array((m + 1) * (n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        L[i * (n + 1) + j] = old[i].t === next[j]
          ? L[(i + 1) * (n + 1) + j + 1] + 1
          : Math.max(L[(i + 1) * (n + 1) + j], L[i * (n + 1) + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (old[i].t === next[j]) { ends[j] = old[i].e || eol; i++; j++; }
      else if (L[(i + 1) * (n + 1) + j] >= L[i * (n + 1) + j + 1]) i++;
      else j++;
    }
  }
  let out = next[0];
  for (let k = 1; k < n; k++) out += ends[k - 1] + next[k];
  return out;
}

// What a <textarea> shows for a block, and what it hands back. The element
// turns every break into LF by itself; a CRLF block additionally ends in a
// lone \r, which it would show as an empty last line and give back as a
// real one — taken off before, put back after.
function blockToTa(source) {
  return toEol(source.endsWith('\r') ? source.slice(0, -1) : source, '\n');
}

// `src` is what an editor built for a block whose source was `original`:
// textareas, the equation and table editors all build it with LF breaks.
// A source handed back verbatim (the untouched math editor returns the
// block's own) passes through untouched — the alignment would turn the
// block-final lone \r into a phantom line
function taToBlock(src, original, eol) {
  if (src === original) return original;
  const cr = original.endsWith('\r') ? '\r' : '';
  return withOriginalEol(src, cr ? original.slice(0, -1) : original, eol) + cr;
}

/* ------------------------------------------------------------------ */
/* side-by-side raw column: one grid row per block — the browser aligns */
/* both cells, so segments can never overlap or drift. Segments are    */
/* borderless and flow continuously (one visual file), each editable   */
/* as flat text; commit saves the WHOLE file.                          */
/* ------------------------------------------------------------------ */

// the text between one block's end and the next block's start in the
// same file (the rest of the file after the last block) — part of the
// segment text so the column reads like the continuous file. The server
// sends it: with it the model rebuilds the file byte for byte, which the
// spans alone cannot — not which line endings the gaps carry, not what
// follows the last block. The estimate below only serves documents that
// come without it (register #21)
function sepAfterBlock(b) {
  if (b.sep !== undefined) return b.sep;
  const NL = String.fromCharCode(10);
  if (!state.doc) return NL + NL;
  const blocks = state.doc.blocks;
  const i = blocks.findIndex(x => x.id === b.id);
  const next = blocks[i + 1];
  if (!next || next.file !== b.file || next.start === undefined) return '';
  const gap = Math.max(0, next.start - b.end);
  return gap ? NL.repeat(gap) : '';
}

// what precedes the first block of a file — the first segment starts with
// it, so the column holds the whole file
function fileLead(path) {
  const f = state.doc && state.doc.files && state.doc.files.find(x => x.path === path);
  return (f && f.lead) || '';
}

// one editable segment per block: its source + trailing separator
function rawSeg(b, firstOfFile, lastOfFile) {
  const seg = el('div', 'sbsfileseg');
  seg.dataset.file = b.file;
  seg.dataset.blockId = b.id;
  if (firstOfFile) seg.dataset.first = '1';
  if (lastOfFile) seg.dataset.last = '1';
  seg.contentEditable = 'true';
  seg.spellcheck = false;
  // raw view: runs of blank lines collapse to ONE blank line — display
  // only. The real source is kept on the segment: focusing (mousedown)
  // expands it back, so edits always happen on the actual file text and
  // saves keep the original blank-line layout intact
  seg._realSrc = (firstOfFile ? fileLead(b.file) : '') +
    b.source + sepAfterBlock(b);
  // (\r?\n) captured, run of 2+ of the SAME ending collapsed to one pair
  seg._dispSrc = seg._realSrc.replace(/(\r?\n)(?:\1){2,}/g, '$1$1');
  seg._expanded = false;
  seg.textContent = seg._dispSrc;
  // with a block selection, ctrl+clicking a raw segment moves the whole
  // selection to just after this block (plain clicks keep editing)
  seg.addEventListener('click', ev => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    if (state.selBlocks.length && !state.selBlocks.includes(b.id)) {
      ev.preventDefault();
      moveSelectedBlocks(b.id, false);
    }
  });
  wireRawSeg(seg);
  return seg;
}

function segsOfFile(path) {
  return [...document.querySelectorAll(`.sbsfileseg[data-file="${CSS.escape(path)}"]`)];
}

function rawFileText(path) {
  // collapsed segments display a shortened copy — their REAL text lives
  // in _realSrc and is what must be saved
  return segsOfFile(path).map(s =>
    s._expanded ? s.textContent
      : (s._realSrc !== undefined ? s._realSrc : s.textContent)).join('');
}

// the pristine file content as last saved (from the doc model)
function rawFileOriginal(path) {
  if (!state.doc) return '';
  return fileLead(path) + state.doc.blocks
    .filter(b => b.file === path)
    .map(b => b.source + sepAfterBlock(b))
    .join('');
}

function wireRawSeg(seg) {
  attachRawAC(seg);
  // bumped on every input: the mousedown handler puts the caret on the
  // clicked line in the next frame, which must not happen once typing
  // started (see there)
  seg._edits = 0;
  // a collapsed segment expands to its REAL source on mousedown — before
  // the browser places the caret, so edits always happen on the actual
  // file text. The caret lands on the clicked line (collapsed blank
  // lines shift the layout, compensated below)
  seg.addEventListener('mousedown', ev => {
    if (seg._expanded) return;
    const dispLines = seg._dispSrc.split('\n');
    const realLines = seg._realSrc.split('\n');
    const rect = seg.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(seg).lineHeight) || 21;
    const k = Math.max(0, Math.min(dispLines.length - 1,
      Math.floor((ev.clientY - rect.top) / lh)));
    // collapsed runs dropped whole blank lines: count the ones above the
    // clicked display line to find the matching REAL line
    let dropped = 0, prevEmpty = false;
    for (let d = 0; d <= Math.min(k, dispLines.length - 1); d++) {
      const empty = dispLines[d].trim() === '';
      if (empty && prevEmpty) dropped++;
      prevEmpty = empty;
    }
    const realLine = Math.min(k + dropped, realLines.length - 1);
    let off = 0;
    for (let r = 0; r < realLine; r++) off += realLines[r].length + 1;
    seg.textContent = seg._realSrc;
    seg._expanded = true;
    const edits = seg._edits;
    requestAnimationFrame(() => {
      // the frame can land after a keystroke (a slow machine, a long
      // task): moving the caret then split what was typed — the first
      // character stayed where the click was, the rest went to the line
      // start. A re-render in between already rebuilt the segment
      // (register #14)
      if (seg._edits !== edits || !seg.isConnected) return;
      const tn = seg.firstChild;
      if (tn && tn.nodeType === 3) {
        const sel = getSelection();
        const rng = document.createRange();
        rng.setStart(tn, Math.min(off, tn.length));
        rng.collapse(true);
        sel.removeAllRanges();
        sel.addRange(rng);
      }
    });
  });
  seg.addEventListener('blur', () => {
    // an untouched segment collapses back once focus leaves; a segment
    // in a dirty file stays expanded until the file is committed or
    // reverted (its textContent is the real, possibly edited text)
    if (state.sbsFiles.has(seg.dataset.file)) return;
    if (seg._realSrc !== undefined) {
      seg.textContent = seg._dispSrc;
      seg._expanded = false;
    }
  });
  seg.addEventListener('input', () => {
    seg._edits++;
    flattenSegDom(seg);
    // start tracking this file's edits (original = last saved content)
    if (!state.sbsFiles.has(seg.dataset.file)) {
      state.sbsFiles.set(seg.dataset.file,
        {original: rawFileOriginal(seg.dataset.file)});
    }
    // live preview of this block on the rendered side
    const bid = seg.dataset.blockId;
    const b = state.doc && state.doc.blocks.find(x => x.id === bid);
    const bel = document.querySelector(`.block[data-id="${bid}"]`);
    if (b && bel && !bel.querySelector('.inline-ce') &&
        !bel.querySelector('.editor')) {
      const bc = bel.querySelector('.bcontent');
      if (bc) bc.innerHTML = renderBlockContent({...b, source: seg.textContent});
    }
  });
  seg.addEventListener('keydown', e => {
    const popOpen = !!document.querySelector('.acpopup');
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      // a dirty raw buffer is what Escape has always cancelled here.
      // With the buffer unmodified, an open inline editor on the
      // rendered side is the actual editing in progress — end that
      // instead (single-click editing keeps it open much more often)
      if (state.sbsFiles.has(seg.dataset.file) &&
          rawFileText(seg.dataset.file) !==
          state.sbsFiles.get(seg.dataset.file).original) {
        cancelRawFile(seg.dataset.file);
      } else if (state.inlineEdit) {
        cancelInlineEdit();
      } else {
        cancelRawFile(seg.dataset.file);
      }
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      commitRawFile(seg.dataset.file);
    } else if (e.key === 'Enter' && !popOpen) {
      // flat text: a break is a literal character in a text node, never a
      // <div> — in the segment's own convention, so a CRLF file stays CRLF
      e.preventDefault();
      const s = getSelection();
      if (!s.rangeCount) return;
      const r = s.getRangeAt(0);
      r.deleteContents();
      r.insertNode(document.createTextNode(rawSegEol(seg)));
      s.collapseToEnd();
      seg.dispatchEvent(new Event('input', {bubbles: true}));
    }
  });
  seg.addEventListener('paste', e => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    // the editing command turns the breaks of a multi-line paste into
    // <div>s, which the segment's textContent drops: the lines came back
    // joined. Such text goes in as one text node, its breaks in the
    // segment's convention (as Enter does)
    if (!/[\r\n]/.test(text)) {
      document.execCommand('insertText', false, text);
      return;
    }
    const s = getSelection();
    if (!s.rangeCount) return;
    const r = s.getRangeAt(0);
    r.deleteContents();
    r.insertNode(document.createTextNode(toEol(text, rawSegEol(seg))));
    s.collapseToEnd();
    seg.dispatchEvent(new Event('input', {bubbles: true}));
  });
}

// A drop, dictation or an editing command can leave block elements (<div>,
// <p>) or <br>s in the segment; their boundaries are line breaks, and the
// segment's textContent drops every one of them — the lines came back
// joined on disk (register #29). The first input event flattens the
// segment to plain text: the boundaries become breaks in the segment's
// convention, the lines keep their bytes.
function flattenSegDom(seg) {
  if (!seg.querySelector('div, p, br')) return;    // plain text: nothing to do
  const eol = rawSegEol(seg);
  // one line's text: a <br> inside is a break, except in an otherwise
  // empty line, where the browser puts one to keep the line renderable
  const lineText = lineEl => [...lineEl.childNodes].map(n => {
    if (n.nodeType === 3) return n.nodeValue;
    if (n.nodeType !== 1) return '';
    if (n.tagName === 'BR') return lineEl.textContent ? eol : '';
    if (n.tagName === 'DIV' || n.tagName === 'P') {
      const inner = lineText(n);
      return inner ? eol + inner : '';
    }
    return lineText(n);
  }).join('');
  let out = '';
  for (const n of seg.childNodes) {
    if (n.nodeType === 3) { out += n.nodeValue; continue; }
    if (n.nodeType !== 1) continue;
    if (n.tagName === 'BR') {
      if (out) out += eol;          // a bare <br> between lines
      continue;
    }
    if (n.tagName === 'DIV' || n.tagName === 'P') {
      if (out) out += eol;            // every block starts its own line —
      out += lineText(n);             // an empty one is a blank line
      continue;
    }
    out += lineText(n);             // inline markup: its text
  }
  seg.textContent = out;
}

// the convention a raw segment writes breaks in: its own (the real source,
// never the collapsed display), else its block's file's
function rawSegEol(seg) {
  const b = state.doc && state.doc.blocks.find(x => x.id === seg.dataset.blockId);
  return eolOf(seg._realSrc !== undefined ? seg._realSrc : seg.textContent) ||
    (b ? fileEol(b.file) : '\n');
}

function commitRawFile(path) {
  return enqueueOp(async () => {
    const ref = state.sbsFiles.get(path);
    if (!ref) return;
    const text = rawFileText(path);
    state.sbsFiles.delete(path);
    if (text === ref.original) return;
    try {
      const res = await papi(`/file`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path, source: text}),
      });
      applyDoc(res.doc);
      toast('File saved');
    } catch (e) {
      toast('Save failed: ' + e.message, e);
      rerenderContentPreservingScroll();
    }
  });
}

function cancelRawFile(path) {
  if (!state.sbsFiles.has(path)) return;
  state.sbsFiles.delete(path);
  rerenderContentPreservingScroll();
}

// commit every edited file — toggling sbs off, opening another editor,
// clicking outside the raw column
function commitDirtyRawFiles(exceptPath) {
  for (const path of [...state.sbsFiles.keys()]) {
    if (path === exceptPath) continue;
    if (rawFileText(path) !== state.sbsFiles.get(path).original) {
      commitRawFile(path);
    } else {
      state.sbsFiles.delete(path);
    }
  }
}

// the toolbar command: rewrite every file in its own line-ending
// convention (the server aligns; a consistent file is not touched)
async function alignEol() {
  if (state.edit) closeEditor();
  if (state.inlineEdit) commitInlineEdit();
  commitDirtyRawFiles();      // the rewrite must not clobber an unsaved buffer
  try {
    const res = await ppost('/align-line-endings');
    applyDoc(res.doc);
    const changed = res.changed || [];
    if (changed.length) {
      toast('Line endings aligned: ' + changed.map(c =>
        `${c.path} now ${c.eol === '\r\n' ? 'CRLF' : 'LF'}`).join(', '));
      refreshGitSoon();       // the files changed on disk — new git marks
    } else {
      toast('Every file already uses consistent line endings.');
    }
  } catch (e) {
    toast('Aligning the line endings failed: ' + e.message, e);
  }
}

// keep-alive across re-renders: capture each tracked file's per-segment
// texts and the caret, restore them into the rebuilt segments
function harvestRawKeep() {
  const keep = [];
  for (const [path, ref] of state.sbsFiles) {
    const segs = segsOfFile(path);
    if (!segs.length) continue;
    // the expanded flag travels with the texts: a restored segment that
    // shows its real (edited) text must not be "expanded" again by the
    // next mousedown — that overwrote the text with the block's original
    // source (register #14)
    const texts = segs.map(s => s.textContent);
    const expanded = segs.map(s => !!s._expanded);
    let caret = null;
    const s = getSelection();
    if (s.rangeCount && segs.some(sg => sg.contains(s.anchorNode))) {
      const seg = segs.find(sg => sg.contains(s.anchorNode));
      caret = {ix: segs.indexOf(seg),
               off: bcTextOffset(seg, s.anchorNode, s.anchorOffset)};
    }
    keep.push({path, original: ref.original, texts, expanded, caret});
  }
  return keep;
}

function restoreRawKeep(keep) {
  for (const k of keep) {
    const segs = segsOfFile(k.path);
    if (!segs.length) continue;
    state.sbsFiles.set(k.path, {original: k.original});
    segs.forEach((sg, ix) => {
      if (k.texts[ix] === undefined) return;
      sg.textContent = k.texts[ix];
      sg._expanded = !!(k.expanded && k.expanded[ix]);
    });
    if (k.caret && segs[k.caret.ix]) {
      const seg = segs[k.caret.ix];
      cePlaceTextOffset({ec: seg}, k.caret.off);
      seg.focus();
    }
  }
}

// what a re-render must put back for the focused raw segment: its block,
// caret offset and expanded state, and whether its completion popup is
// open (that popup is closed right here — the rebuilt one shows it again)
function rawFocusKeep() {
  const a = document.activeElement;
  if (!a || !a.classList || !a.classList.contains('sbsfileseg')) return null;
  const s = getSelection();
  let off = null;
  if (s.rangeCount && a.contains(s.anchorNode)) {
    off = bcTextOffset(a, s.anchorNode, s.anchorOffset);
  }
  let acOpen = false;
  for (const seg of _acPops.values()) if (seg === a) acOpen = true;
  if (acOpen && a._acClose) a._acClose();
  return {blockId: a.dataset.blockId, off, expanded: !!a._expanded, acOpen};
}

function rawFocusRestore(k) {
  if (!k) return;
  const seg = document.querySelector(
    `.sbsfileseg[data-block-id="${CSS.escape(k.blockId)}"]`);
  if (!seg) return;                 // the block is gone — nothing to keep
  if (k.expanded && !seg._expanded) {
    seg.textContent = seg._realSrc;
    seg._expanded = true;
  }
  if (k.off !== null) cePlaceTextOffset({ec: seg}, k.off);
  seg.focus();
  if (k.acOpen && seg._acUpdate) seg._acUpdate();
}

/* ---- raw-side autocomplete (cite keys, ref targets, commands) over
   a plain-text contenteditable segment ---- */

function prefixContext(prefix) {
  let kind = null, typed = '';
  const brace = prefix.lastIndexOf('{');
  if (brace >= 0) {
    const cmd = prefix.slice(0, brace);
    const partial = prefix.slice(brace + 1);
    if (!/[{}]/.test(partial)) {
      const t2 = partial.slice(partial.lastIndexOf(',') + 1).trimStart();
      if (AC_CITE_RE.test(cmd)) { kind = 'cite'; typed = t2; }
      else if (AC_REF_RE.test(cmd)) { kind = 'ref'; typed = t2; }
      else if (/\\includegraphics\*?(?:\[[^\]]*\])?$/.test(cmd)) {
        kind = 'graphic'; typed = t2;
      }
    }
  }
  if (kind === null) {
    const m = /\\([a-zA-Z]*)$/.exec(prefix);
    if (m && !(m.index > 0 && prefix[m.index - 1] === '\\')) {
      kind = 'cmd'; typed = m[1].toLowerCase();
    }
  }
  return kind ? {kind, typed} : null;
}

function attachRawAC(seg) {
  let pop = null, items = [], sel = 0;

  const close = () => {
    if (pop) { pop.remove(); _acPops.delete(pop); pop = null; }
  };

  const render = () => {
    pop.innerHTML = '';
    items.forEach((it, ix) => {
      const row = el('button', 'acitem' + (ix === sel ? ' sel' : ''));
      row.type = 'button';
      row.innerHTML = `<span class="actitle">${esc(it.title)}</span>` +
        (it.sub ? `<span class="acsub">${esc(it.sub)}</span>` : '');
      row.onmousedown = ev => { ev.preventDefault(); choose(ix); };
      pop.append(row);
    });
  };

  const choose = ix => {
    const it = items[ix];
    if (!it) { close(); return; }
    const s = getSelection();
    if (!s.rangeCount || !seg.contains(s.anchorNode)) { close(); return; }
    const off = bcTextOffset(seg, s.anchorNode, s.anchorOffset);
    const text = seg.textContent;
    const ctx = prefixContext(text.slice(0, off));
    if (!ctx) { close(); return; }
    let start;
    if (ctx.kind === 'cmd') {
      const m = /\\([a-zA-Z]*)$/.exec(text.slice(0, off));
      start = off - (m ? m[0].length : 0);
    } else {
      const pb = text.slice(0, off);
      const brace = pb.lastIndexOf('{');
      const partial = pb.slice(brace + 1);
      start = brace + 1 + partial.lastIndexOf(',') + 1;
    }
    // command templates carry a '|' caret marker (\section{|}) — strip
    // it and put the caret at that spot so typing continues inside the
    // braces; cite/ref keys close their own brace when still open. A
    // template's breaks go in as the segment writes them (register #25)
    const insert = toEol(it.insert, rawSegEol(seg));
    const marker = insert.indexOf('|');
    let ins = marker >= 0
      ? insert.slice(0, marker) + insert.slice(marker + 1)
      : insert;
    if (ctx.kind !== 'cmd' && !text.slice(off).includes('}')) ins += '}';
    seg.textContent = text.slice(0, start) + ins + text.slice(off);
    const caretAt = start + (marker >= 0 ? marker : ins.length);
    cePlaceTextOffset({ec: seg}, caretAt);
    close();
    seg.dispatchEvent(new Event('input', {bubbles: true}));
    seg.focus();
  };

  const update = () => {
    const s = getSelection();
    if (!s.rangeCount || !seg.contains(s.anchorNode) || !s.isCollapsed) {
      close(); return;
    }
    const off = bcTextOffset(seg, s.anchorNode, s.anchorOffset);
    const ctx = prefixContext(seg.textContent.slice(0, off));
    items = ctx ? acSuggestions(ctx.kind, ctx.typed) : [];
    if (!items.length ||
        (items.length === 1 &&
         items[0].insert.toLowerCase() === ctx.typed.toLowerCase())) {
      close(); return;
    }
    sel = 0;
    if (!pop) {
      pop = el('div', 'acpopup');
      document.body.append(pop);
      _acPops.set(pop, seg);
    }
    render();
    const cr = s.getRangeAt(0).getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(cr.left + window.scrollX,
      window.innerWidth - 320)) + 'px';
    pop.style.top = (cr.bottom + window.scrollY + 4) + 'px';
  };

  seg.addEventListener('input', update);
  seg.addEventListener('keyup', update);
  seg.addEventListener('click', update);
  document.addEventListener('selectionchange', () => {
    if (!pop) return;
    const s2 = getSelection();
    if (!s2.rangeCount || !seg.contains(s2.anchorNode)) close();
  });
  seg.addEventListener('keydown', e => {
    if (!pop) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) return; // save wins
      e.preventDefault();
      e.stopImmediatePropagation();
      choose(sel);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
  }, true);
  seg.addEventListener('blur', () => setTimeout(close, 150));
  // every re-render rebuilds the segment: renderContent closes the popup
  // of a focused segment before the rebuild and asks the new segment to
  // show it again — an orphaned popup used to vanish until the next
  // keystroke (register #14)
  seg._acClose = close;
  seg._acUpdate = update;
}

function srcToText(s) {
  // how a source slice appears as DOM text (esc + space transforms). A
  // \r\n pair displays as ONE space — like \n — so the display can map
  // back onto the slice as atomic units, and so a span's text (built
  // through the HTML parser, which turns \r into \n) compares equal to
  // its own slice: untouched spans of a CRLF file read back as unedited
  // and keep their exact bytes (register #18)
  return esc(s.replace(/\r\n?/g, '\n'))
    .replace(/\n/g, ' ').replace(/~/g, ' ');
}

// split the source into display groups: plain runs (text == source), dash
// runs and atomic runs (commands/math — rendered, non-editable). A dash run
// renders as ONE character for two or three hyphens, which breaks the
// plain runs' text == source rule the read-back relies on — so it gets a
// span of its own (still plain text to the caret): edits in the runs next
// to it cannot touch it, and it reads back as hyphens (register #17)
function ceDisplayGroups(src) {
  const toks = [];
  _renderRec = toks;
  _ceMode = true;
  try {
    renderInline(src);
  } finally {
    _renderRec = null;
    _ceMode = false;
  }
  const groups = [];
  let g = null;
  const flush = () => { if (g) { groups.push(g); g = null; } };
  for (const t of toks) {
    const slice = src.slice(t.s0, t.s1);
    if (/^-{2,3}$/.test(slice)) {
      // the whitespace before the dash travels with it: a plain span must
      // not end in a space — typing right before such a space makes the
      // browser replace it with a non-breaking space, which would be saved
      let s0 = t.s0, html = t.html;
      const lead = g ? /[\s~]+$/.exec(src.slice(g.s0, g.s1)) : null;
      if (lead) {
        const leadHtml = lead[0].replace(/\r\n?|\n|~/g, ' ');
        s0 -= lead[0].length;
        html = leadHtml + html;
        g.s1 = s0;
        // the html shrinks by the lead's DISPLAY length (\r\n renders as
        // one space), not by its source length
        g.html = g.html.slice(0, -leadHtml.length);
        if (g.s0 === g.s1) g = null;
      }
      flush();
      groups.push({kind: 'plain', s0, s1: t.s1, html, dash: true});
    } else if (!/[\\$]/.test(slice)) {
      if (g && g.kind === 'plain') { g.s1 = t.s1; g.html += t.html; }
      else { flush(); g = {kind: 'plain', s0: t.s0, s1: t.s1, html: t.html}; }
    } else {
      flush();
      groups.push({kind: 'atomic', s0: t.s0, s1: t.s1, html: t.html});
    }
  }
  flush();
  return groups;
}

function ceRender(ref) {
  const groups = ceDisplayGroups(ref.source);
  ref.ec.innerHTML = '';
  ref.spans = [];
  for (const g of groups) {
    const sp = el('span', 'tok tok-' + g.kind);
    sp.dataset.s0 = g.s0;
    sp.dataset.s1 = g.s1;
    sp.dataset.src = ref.source.slice(g.s0, g.s1);
    if (ref.active && g.kind === 'atomic' &&
        g.s0 === ref.active.s0 && g.s1 === ref.active.s1) {
      // the active command shows its raw source as editable text
      sp.className = 'tok tok-raw';
      sp.contentEditable = 'true';
      sp.textContent = sp.dataset.src;
      sp.dataset.kind = 'raw';
    } else if (g.kind === 'atomic') {
      sp.contentEditable = 'false';
      sp.dataset.kind = 'atomic';
      sp.innerHTML = g.html;
    } else {
      sp.dataset.kind = 'plain';
      sp.innerHTML = g.html;
      if (g.dash) sp.dataset.dash = '1';
    }
    ref.ec.append(sp);
  }
}

function ceSpans(ref) {
  return [...ref.ec.querySelectorAll('[data-s0]')];
}

// how the slice of a dash span looks as DOM text: spaces for its newlines
// and ties, one typographic character per hyphen run
function dashSpanText(s) {
  return srcToText(s).replace(/---/g, '—').replace(/--/g, '–');
}

// A line break typed in the inline editor. This editor runs with
// white-space: normal, where the browser treats a raw \n or \r\n in a text
// node as collapsible whitespace: typed at after an Enter, the next
// character turned the break into a no-break space (an LF file) or left a
// stray \r behind (a CRLF file). The break is carried by a character the
// editing commands leave alone, shown like every other break of this
// editor (collapsed), and written into the source as the block's
// convention when the editor is read back (TESTING.md #25).
const CE_BREAK = '\u2028';

const endsWithBreak = s => /[\r\n\u2028]$/.test(s);

// read-back for a plain/dash span the user edited: the slice's display
// maps back onto the slice as atomic units (\r\n is one display space, a
// dash run one typographic char), and the typed text is diffed against
// what the span showed before — equal display chars emit their source
// bytes, insertions emit the typed text, deleted display chars drop their
// source units. Line endings and ties therefore survive an edit in their
// span (register #18), a deleted break removes the whole pair, and a
// break typed right where a break's display space sits collapses into the
// source's own unit instead of doubling it.
function ceUnmapText(slice, text, disp) {
  if (!text) return '';               // the span's content was wiped
  // mapL[d] = [source start, source run] of the slice's display char d
  const mapL = [];
  for (let k = 0; k < slice.length; ) {
    let run = 1;
    if (slice[k] === '\r' && slice[k + 1] === '\n') run = 2;
    else if (slice[k] === '-' && slice[k + 1] === '-') {
      run = slice[k + 2] === '-' ? 3 : 2;
    }
    mapL.push([k, run]);
    k += run;
  }
  // greedy common prefix/suffix: the edit itself is small, so the diff
  // runs only on the middle; beyond a sane middle size fall back to the
  // typed text verbatim (what the read-back did before the mapping)
  let p = 0;
  const lim = Math.min(text.length, disp.length);
  while (p < lim && text[p] === disp[p]) p++;
  let s = 0;
  while (s < lim - p &&
         text[text.length - 1 - s] === disp[disp.length - 1 - s]) s++;
  const eMid = disp.slice(p, disp.length - s);
  const tMid = text.slice(p, text.length - s);
  if (eMid.length * tMid.length > 250000) return text;
  const m = eMid.length, n = tMid.length;
  const lc = new Uint32Array((m + 1) * (n + 1));
  for (let a = m - 1; a >= 0; a--) {
    for (let b = n - 1; b >= 0; b--) {
      lc[a * (n + 1) + b] = eMid[a] === tMid[b]
        ? lc[(a + 1) * (n + 1) + b + 1] + 1
        : Math.max(lc[(a + 1) * (n + 1) + b], lc[a * (n + 1) + b + 1]);
    }
  }
  const ops = [];
  for (let a = 0, b = 0; a < m || b < n; ) {
    if (a < m && b < n && eMid[a] === tMid[b]) { ops.push(['eq', a++]); b++; }
    else if (b >= n || (a < m &&
              lc[(a + 1) * (n + 1) + b] >= lc[a * (n + 1) + b + 1])) {
      ops.push(['del', a++]);
    } else ops.push(['ins', b++]);
  }
  const preSrc = p ? mapL[p - 1][0] + mapL[p - 1][1] : 0;
  const sufD = disp.length - s;
  let sufSrc = sufD < mapL.length ? mapL[sufD][0] : slice.length;
  let out = slice.slice(0, preSrc);
  let pending = '';
  for (const op of ops) {
    if (op[0] === 'ins') { pending += tMid[op[1]]; continue; }
    if (op[0] === 'del') continue;
    const [st, run] = mapL[p + op[1]];
    if (endsWithBreak(pending) &&
        (slice[st] === '\r' || slice[st] === '\n')) {
      // a break typed right where a break's display space sits would
      // double it — the typed break replaces the source's own unit
      continue;
    }
    out += pending + slice.slice(st, st + run);
    pending = '';
  }
  if (endsWithBreak(pending) && sufSrc < slice.length &&
      (slice[sufSrc] === '\r' || slice[sufSrc] === '\n')) {
    sufSrc += slice[sufSrc] === '\r' && slice[sufSrc + 1] === '\n' ? 2 : 1;
  }
  out += pending + slice.slice(sufSrc);
  return out;
}

// rebuild the source from the edited DOM: atomic spans carry their exact
// slice; raw spans are the literal source text; an untouched plain span
// compares equal to its source's display form and reads back as that
// exact slice, an edited one maps its text back onto the slice
// (ceUnmapText — line endings, ties and dashes survive the edit). The walk
// must follow the ce's child nodes IN ORDER and take bare text nodes
// literally: after select-all + type the browser REPLACES the spans with
// one plain text node, and a spans-only read returned '' — the typed text
// was silently dropped and an empty source committed.
function ceSourceFromDom(ref) {
  // a typed break travels in the DOM as CE_BREAK — the browser rewrites a
  // raw one at the next keystroke (register #25). Whatever node holds it,
  // a bare text node, a raw span (text typed after a backslash) or an
  // edited plain one, the source gets the block's convention
  const eol = ref.block ? blockEol(ref.block) : '\n';
  const typed = text => text.split(CE_BREAK).join(eol);
  let src = '';
  const walk = node => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { src += typed(n.nodeValue); continue; }
      if (n.nodeType !== 1) continue;
      if (n.dataset && n.dataset.s0 !== undefined) {
        const text = n.textContent;
        if (n.dataset.kind === 'atomic') { src += n.dataset.src; continue; }
        if (n.dataset.kind === 'raw') { src += typed(text); continue; }
        const slice = n.dataset.src;
        const unedited = n.dataset.dash ? dashSpanText(slice) : srcToText(slice);
        src += text === unedited ? slice : typed(ceUnmapText(slice, text, unedited));
        continue;  // a span owns its text — never descend into it
      }
      walk(n);     // wrapper elements without their own source slice
    }
  };
  walk(ref.ec);
  return src;
}

function ceCaretSource(ref) {
  const sel = getSelection();
  if (!sel.rangeCount || !ref.ec.contains(sel.anchorNode)) return null;
  const node = sel.anchorNode, off = sel.anchorOffset;
  if (node === ref.ec || node.parentElement === ref.ec) {
    // caret between/around spans
    const kids = [...ref.ec.children];
    if (!kids.length) return 0;
    if (off === 0) return +kids[0].dataset.s0;
    if (off >= kids.length) return +kids[kids.length - 1].dataset.s1;
    return +kids[off - 1].dataset.s1;
  }
  const sp = node.parentElement && node.parentElement.closest('[data-s0]');
  if (!sp) return null;
  const s0 = +sp.dataset.s0;
  if (node.nodeType === 1) {
    const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
    let t = 0, seen = 0;
    while (w.nextNode()) {
      if (seen >= off) return s0 + t;
      seen++;
      t += w.currentNode.nodeValue.length;
    }
    return s0 + t;
  }
  const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
  let t = 0;
  while (w.nextNode()) {
    const tn = w.currentNode;
    if (tn === node) return s0 + t + off;
    t += tn.nodeValue.length;
  }
  return s0;
}

function cePlaceCaret(ref, srcOff) {
  const spans = ceSpans(ref);
  const sel = getSelection();
  for (const sp of spans) {
    const s0 = +sp.dataset.s0, s1 = +sp.dataset.s1;
    if (srcOff < s0 || srcOff > s1) continue;
    const r = document.createRange();
    if (sp.dataset.kind === 'atomic') {
      if (srcOff - s0 <= s1 - srcOff) r.setStartBefore(sp);
      else r.setEndAfter(sp);
      r.collapse(true);
    } else {
      const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
      let t = s0, placed = false;
      while (w.nextNode()) {
        const tn = w.currentNode;
        if (srcOff <= t + tn.nodeValue.length) {
          r.setStart(tn, Math.max(0, srcOff - t));
          r.collapse(true);
          placed = true;
          break;
        }
        t += tn.nodeValue.length;
      }
      if (!placed) { r.selectNodeContents(sp); r.collapse(false); }
    }
    sel.removeAllRanges();
    sel.addRange(r);
    return;
  }
  const r = document.createRange();
  r.selectNodeContents(ref.ec);
  r.collapse(false);
  sel.removeAllRanges();
  sel.addRange(r);
}

function openInlineEdit(b, ev, sourceOverride, caretOff) {
  // queued: a dirty raw file commits (and rebuilds) FIRST — this editor
  // then opens on the settled DOM and stays open
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    reallyOpenInlineEdit(b2, ev, sourceOverride, caretOff);
  });
}

// caption of a figure/table: edit the caption text in place (render
// view) — the image and the rest of the block stay untouched
function openCaptionEdit(b, ev, capEl) {
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    const span = captionSpan(b2.source);
    if (!span) return;
    reallyOpenInlineEdit(b2, ev, span.body, null,
      {el: capEl, pre: span.pre, post: span.post});
  });
}

// splice span for the TITLE of a sectioning command
// (\section[short]{Title} etc.) — like captionSpan for headings
function titleSpan(src) {
  const m = /^(\\(?:chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?)\{/.exec(src);
  if (!m) return null;
  const g = readGroup(src, m.index + m[0].length - 1);
  if (!g) return null;
  return {body: g.body, pre: src.slice(0, g.bodyStart),
    post: src.slice(g.end - 1)};
}

// heading title: edit the title text in place (render view) on a single
// click; double-click or the ✎ button opens the full block editor
function openTitleEdit(b, ev) {
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    const span = titleSpan(b2.source);
    if (!span) return;
    const node = document.querySelector(`.block[data-id="${b2.id}"]`);
    const hEl = node && node.querySelector('.bcontent h1, .bcontent h2, ' +
      '.bcontent h3, .bcontent h4, .bcontent h5');
    if (!hEl) return;
    reallyOpenInlineEdit(b2, ev, span.body, null,
      {el: hEl, pre: span.pre, post: span.post, title: true});
  });
}

// ---- table quick edit: single click makes the cell values editable in
// place (render view); double-click or ✎ upgrades to the full editor

let tableQuickRef = null;

function commitTableQuick() {
  const q = tableQuickRef;
  if (!q) return;
  tableQuickRef = null;
  // the table goes back in the block's line endings, ending in the lone \r
  // its last line had (a CRLF block's); compared with what it was built as
  // when it opened (LF, no trailing break)
  const src = serializeTableRich(q.model, blockEol(q.block)) +
    (q.block.source.endsWith('\r') ? '\r' : '');
  if (toEol(src, '\n').replace(/\n$/, '') === q.original) {
    rerenderBlock(q.block); return;
  }
  ppost(`/block/${q.id}/save`, {source: src}).then(res => {
    applyDoc(res.doc);
    toast('Table saved');
    refreshGitSoon();
  }).catch(e => {
    handleOpError(e, q.block);
    rerenderBlock(q.block);
  });
}

function cancelTableQuick() {
  const q = tableQuickRef;
  if (!q) return;
  tableQuickRef = null;
  rerenderBlock(q.block);
}

function openTableQuickEdit(b, ev) {
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    if (state.edit) closeEditor();
    commitDirtyRawFiles();
    if (state.inlineEdit) commitInlineEdit();
    if (tableQuickRef) commitTableQuick();
    if (listQuickRef) commitListQuick();
    clearBlockSelection();
    const model = parseTableRich(b2.source);
    if (!model) return;
    const node = document.querySelector(`.block[data-id="${b2.id}"]`);
    const tabEl = node && node.querySelector('.rtab, .envcard');
    if (!tabEl) return;
    const root = el('div', 'qtab');
    const tbl = el('table', 'rtab qtab-grid');
    const inputs = [];
    model.rows.forEach(row => {
      const tr = el('tr');
      row.cells.forEach(cell => {
        const td = el('td');
        if (cell.mc && cell.mc.n > 1) td.colSpan = cell.mc.n;
        const ta = el('textarea');
        ta.value = cell.text;
        ta.rows = 1;
        ta._cell = cell;
        ta.addEventListener('input', () => {
          cell.text = ta.value;
          ta.style.height = 'auto';
          ta.style.height = ta.scrollHeight + 'px';
        });
        ta.addEventListener('keydown', e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            commitTableQuick();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelTableQuick();
          }
        });
        inputs.push(ta);
        td.append(ta);
        tr.append(td);
      });
      tbl.append(tr);
    });
    root.append(tbl);
    root.append(el('div', 'qtabhint',
      'Esc cancels · Ctrl+Enter saves · double-click opens the full editor'));
    tabEl.replaceWith(root);
    tableQuickRef = {id: b2.id, block: b2, model, root,
      original: serializeTableRich(model)};
    requestAnimationFrame(() => inputs.forEach(t => {
      t.style.height = 'auto';
      t.style.height = t.scrollHeight + 'px';
    }));
    if (ev) inputs[0]?.focus();
  });
}

function reallyOpenInlineEdit(b, ev, sourceOverride, caretOff, capEdit) {
  if (tableQuickRef) commitTableQuick();
  if (listQuickRef) commitListQuick();
  if (state.edit) closeEditor();
  commitDirtyRawFiles();
  if (state.inlineEdit) commitInlineEdit();
  clearBlockSelection();
  const node = $(`.block[data-id="${b.id}"]`);
  // caption edit: only the figcaption element becomes the editor — the
  // image and the rest of the figure stay visible
  const bc = capEdit ? capEdit.el
    : (node && node.querySelector('.bcontent'));
  if (!bc) return;
  // the clicked text offset inside the rendered content maps 1:1 onto
  // the editor's text (same rendering, same characters)
  let textOff = null;
  if (ev && document.caretRangeFromPoint) {
    try {
      const r = document.caretRangeFromPoint(ev.clientX, ev.clientY);
      if (r && bc.contains(r.startContainer)) {
        textOff = bcTextOffset(bc, r.startContainer, r.startOffset);
      }
    } catch (e) { /* click outside the text — caret at the start */ }
  }
  node.classList.add('editing');
  const ec = el('div', 'inline-ce');
  ec.contentEditable = 'true';
  ec.spellcheck = false;
  if (capEdit) {
    // keep the replaced element's text formatting — the generic inline
    // editor styles would turn a centered .88em caption or a bold
    // heading into plain body text
    const cs = getComputedStyle(capEdit.el);
    for (const prop of ['fontSize', 'fontWeight', 'fontStyle',
        'textAlign', 'color', 'marginBottom'])
      ec.style[prop] = cs[prop];
  }
  // a CRLF block ends in a lone \r — the \n that completes the break sits
  // in the separator after it. It is not part of what the editor shows: as
  // a trailing space it sat in the caret's way and the read-back lost it.
  // commitInlineEdit puts it back (register #25)
  const full = sourceOverride !== undefined ? sourceOverride : b.source;
  const shown = capEdit || !full.endsWith('\r') ? full : full.slice(0, -1);
  state.inlineEdit = {id: b.id, block: b, ec, source: shown,
                      original: capEdit ? sourceOverride : b.source,
                      capEdit: capEdit || null, active: null, lastOff: null};
  ceRender(state.inlineEdit);
  bc.replaceWith(ec);
  if (textOff !== null) {
    // find the rendered span covering the click: plain spans are 1:1 with
    // the source, atomic spans (commands/math) open raw with the caret
    // directly in their first argument
    let t = 0, hit = null, hitKind = null, hitOff = 0;
    for (const sp of ceSpans(state.inlineEdit)) {
      const len = sp.textContent.length;
      if (textOff >= t && textOff <= t + len) {
        hit = sp; hitKind = sp.dataset.kind; hitOff = textOff - t;
        break;
      }
      t += len;
    }
    if (hit && hitKind === 'atomic') {
      const s0 = +hit.dataset.s0, s1 = +hit.dataset.s1;
      state.inlineEdit.active = {s0, s1};
      ceRender(state.inlineEdit);
      cePlaceCaret(state.inlineEdit,
        s0 + commandEntryOffset(state.inlineEdit.source.slice(s0, s1)));
    } else if (hit && hitKind === 'plain') {
      cePlaceCaret(state.inlineEdit, +hit.dataset.s0 + hitOff);
    } else {
      cePlaceTextOffset(state.inlineEdit, textOff);
    }
  }
  ec.focus();
  // re-open from applyDoc's editor preservation: restore the caret the
  // edit had when the document refreshed under it. Must happen INSIDE
  // the queued open — state.inlineEdit is null until reallyOpenInlineEdit
  // runs, so placing it at the call site would throw and silently skip
  if (caretOff !== undefined && caretOff !== null) {
    cePlaceCaret(state.inlineEdit, caretOff);
  }
  ec.addEventListener('input', () => {
    const ref = state.inlineEdit;
    if (!ref || ref.ec !== ec) return;
    const caretSrc = ceCaretSource(ref);
    const src = ceSourceFromDom(ref);
    if (src !== ref.source) {
      ref.source = src;
    }
    // Rebuild the DOM only on TRANSITIONS — never per keystroke: a
    // contenteditable torn down under the caret mid-typing loses the
    // caret and the in-flight character (especially in Firefox)
    let rebuild = false;
    const raw = ec.querySelector('.tok-raw');
    if (raw) {
      // the raw fragment deactivates when the caret leaves it or a space
      // follows its closing brace (the command renders)
      const s0 = +raw.dataset.s0;
      const end = s0 + raw.textContent.length;
      const left = caretSrc === null ? '' : ref.source.slice(s0, caretSrc);
      if (caretSrc === null || caretSrc < s0 || caretSrc > end ||
          left.endsWith('} ')) {
        ref.active = null;
        rebuild = true;
      }
    } else if (caretSrc !== null &&
               activateRawUnderCaret(ref, caretSrc)) {
      // typing parsed into a command under the caret: it flipped to raw,
      // rebuild and restore the caret so typing continues inside it
      rebuild = true;
    }
    if (rebuild) {
      ceRender(ref);
      if (caretSrc !== null) cePlaceCaret(ref, caretSrc);
    }
  });
  // attached AFTER the inline input handler: its update must see the
  // DOM state the inline handler just settled (ceRender + caret), not
  // the pre-keystroke nodes it is about to replace
  const ac = attachAutocompleteCE(ec);
  ec.addEventListener('keydown', e => {
    // while the autocomplete popup is open it owns these keys (accept,
    // navigate, close) — the inline Enter-newline must not fire into the
    // freshly completed command
    if (ac.isOpen() &&
        ['Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'Escape'].includes(e.key)) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        // save wins even with the popup open
      } else {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Tab') ac.chooseSelected();
        else if (e.key === 'Escape') ac.closePopup();
        else ac.navigate(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelInlineEdit();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      commitInlineEdit();
    } else if (e.key === 'Enter') {
      // Enter while the caret is inside a command fragment renders the
      // command instead of inserting a newline into its source
      const rawEl = ec.querySelector('.tok-raw');
      if (rawEl) {
        e.preventDefault();
        const off = ceCaretSource(state.inlineEdit);
        state.inlineEdit.active = null;
        ceRender(state.inlineEdit);
        cePlaceCaret(state.inlineEdit, Math.max(off,
          +rawEl.dataset.s0 + rawEl.textContent.length));
        return;
      }
      // keep the content one flat text flow; the break follows the block's
      // own line-ending convention — else its file's, so that a one-line
      // block of a CRLF file stays CRLF too (register #18, #25). It goes in
      // as CE_BREAK: see there for why not as the break itself
      e.preventDefault();
      const sel = getSelection();
      if (!sel.rangeCount) return;
      const r = sel.getRangeAt(0);
      r.deleteContents();
      r.insertNode(document.createTextNode(CE_BREAK));
      sel.collapseToEnd();
      ec.dispatchEvent(new Event('input', {bubbles: true}));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // an arrow pushing out of the raw fragment renders the command and
      // steps the caret just before/after it
      const rawEl = ec.querySelector('.tok-raw');
      if (!rawEl) return;
      const s0 = +rawEl.dataset.s0, s1 = +rawEl.dataset.s1;
      const off = ceCaretSource(state.inlineEdit);
      if ((e.key === 'ArrowLeft' && off === s0) ||
          (e.key === 'ArrowRight' && off === s1)) {
        e.preventDefault();
        state.inlineEdit.active = null;
        ceRender(state.inlineEdit);
        const outOff = e.key === 'ArrowLeft' ? s0 : s1;
        state.inlineEdit.lastOff = outOff; // suppress instant re-activation
        cePlaceCaret(state.inlineEdit, outOff);
      }
    }
  });
  // single-clicking a rendered command (ref/cite chips, backslash
  // commands, math) opens its raw source with the caret in the first
  // argument
  ec.addEventListener('click', e => {
    const atom = e.target.closest && e.target.closest('.tok-atomic');
    if (!atom || !state.inlineEdit) return;
    const s0 = +atom.dataset.s0, s1 = +atom.dataset.s1;
    state.inlineEdit.active = {s0, s1};
    ceRender(state.inlineEdit);
    cePlaceCaret(state.inlineEdit, s0 +
      commandEntryOffset(state.inlineEdit.source.slice(s0, s1)));
  });
  ec.addEventListener('dblclick', e => {
    const atom = e.target.closest && e.target.closest('.tok-atomic');
    if (!atom || !state.inlineEdit) return;
    e.stopPropagation();
    const s0 = +atom.dataset.s0, s1 = +atom.dataset.s1;
    state.inlineEdit.active = {s0, s1};
    ceRender(state.inlineEdit);
    cePlaceCaret(state.inlineEdit, s0 +
      commandEntryOffset(state.inlineEdit.source.slice(s0, s1)));
  });
  ec.addEventListener('paste', e => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    // this editor shows a line break as a space, so a pasted one is a
    // space. Handed to the editing command as it was, the breaks became
    // <div>s and the read-back dropped them: the last word of a line came
    // back glued to the first word of the next
    document.execCommand('insertText', false,
      text.replace(/[ \t]*(?:\r\n|[\r\n\u2028\u2029])+[ \t]*/g, ' '));
  });
}

function commitInlineEdit() {
  return enqueueOp(async () => {
    const ref = state.inlineEdit;
    if (!ref) return;
    state.inlineEdit = null;
    closeOrphanAutocomplete();
    // the lone \r a CRLF block ends in is not part of the edited text
    // (reallyOpenInlineEdit): it is the block's last character again
    const tailCr = ref.capEdit ? '' : ref.original.endsWith('\r') ? '\r' : '';
    const src = reflowLongLines(ref.source, 120, blockEol(ref.block)) + tailCr;
    if (ref.capEdit) {
      // caption-only edit: splice the caption body back into the block
      // source — \label, graphics and the rest stay untouched
      if (src === ref.original) {
        rerenderBlock(ref.block);
        flushPendingDiffRerender();
        return;
      }
      try {
        const res = await ppost(`/block/${ref.id}/save`,
          {source: ref.capEdit.pre + src + ref.capEdit.post});
        applyDoc(res.doc);
        toast('Caption saved');
        checkBlocks([ref.id]);
        refreshGitSoon();
      } catch (e) {
        handleOpError(e, ref.block);
        rerenderBlock(ref.block);
      }
      return;
    }
    if (src === ref.original) {
      rerenderBlock(ref.block);
      flushPendingDiffRerender();
      return;
    }
    try {
      const res = await ppost(`/block/${ref.id}/save`, {source: src});
      applyDoc(res.doc);
      // applyDoc re-rendered the whole document with the current proof/
      // bib/git state — any re-render deferred while we were editing is
      // already covered by it
      state._pendingDiffRerender = false;
      toast('Saved');
      checkBlocks([ref.id]);
      refreshGitSoon();
    } catch (e) {
      handleOpError(e, ref.block);
      rerenderBlock(ref.block);
      flushPendingDiffRerender();
    }
  });
}

function cancelInlineEdit() {
  const ref = state.inlineEdit;
  if (!ref) return;
  state.inlineEdit = null;
  rerenderBlock(ref.block);
  flushPendingDiffRerender();
}

// text offset of a (node, offset) point within bc's rendered text
function bcTextOffset(bc, node, off) {
  const filter = {
    acceptNode(n2) {
      const p = n2.parentElement;
      return (p && p.closest('.katex-mathml')) || !n2.nodeValue.length
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    }
  };
  const w = document.createTreeWalker(bc, NodeFilter.SHOW_TEXT, filter);
  let t = 0;
  while (w.nextNode()) {
    const n2 = w.currentNode;
    if (n2 === node) return t + off;
    if (node.compareDocumentPosition(n2) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return t; // n2 sits after the clicked point
    }
    t += n2.nodeValue.length;
  }
  return t;
}

// place the caret at a rendered-text offset inside the editor (atomic
// spans are included in the count; the browser clamps inside them and
// the adjacency logic takes over)
function cePlaceTextOffset(ref, textOff) {
  const filter = {
    acceptNode(n2) {
      const p = n2.parentElement;
      return (p && p.closest('.katex-mathml')) || !n2.nodeValue.length
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    }
  };
  const w = document.createTreeWalker(ref.ec, NodeFilter.SHOW_TEXT, filter);
  let t = 0;
  const sel = getSelection();
  while (w.nextNode()) {
    const tn = w.currentNode;
    if (textOff <= t + tn.nodeValue.length) {
      const r = document.createRange();
      r.setStart(tn, Math.max(0, textOff - t));
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
    t += tn.nodeValue.length;
  }
  const r = document.createRange();
  r.selectNodeContents(ref.ec);
  r.collapse(false);
  sel.removeAllRanges();
  sel.addRange(r);
}

// caret offset within a command token that lands in its first argument:
// \cmd{arg} → after the '{' (skipping [opt] args), $math$ → inside the
// delimiter, argument-less commands → end of the name
function commandEntryOffset(s) {
  if (s[0] === '$') return Math.min(1, s.length);
  if (s.startsWith('\\(')) return Math.min(2, s.length);
  const m = /^\\([a-zA-Z]+\*?)/.exec(s);
  if (!m) return 0;
  let i = m[0].length;
  while (i < s.length && s[i] === '[') {
    const e = s.indexOf(']', i);
    if (e < 0) return i;
    i = e + 1;
  }
  if (s[i] === '{') return i + 1;
  if (s[i] === ' ') return i + 1;
  return i;
}

// when the caret comes to rest on a rendered command (arrows, or a
// single click that lands at its boundary), open its raw source with
// the caret in the first argument
function tryActivateCommandAt(ref, off) {
  const sp = ceSpans(ref).find(s2 => s2.dataset.kind === 'atomic' &&
    (off === +s2.dataset.s0 || off === +s2.dataset.s1));
  if (!sp) return false;
  const s0 = +sp.dataset.s0, s1 = +sp.dataset.s1;
  ref.active = {s0, s1};
  ceRender(ref);
  cePlaceCaret(ref, s0 + commandEntryOffset(ref.source.slice(s0, s1)));
  return true;
}

// typing text that just parsed into a command under the caret flips that
// span to its raw form — the '' stays visible while the command grows
function activateRawUnderCaret(ref, caretSrc) {
  if (caretSrc === null || ref.ec.querySelector('.tok-raw')) return false;
  const g = ceDisplayGroups(ref.source).find(g2 =>
    caretSrc >= g2.s0 && caretSrc <= g2.s1);
  if (!g || g.kind !== 'atomic') return false;
  ref.active = {s0: g.s0, s1: g.s1};
  return true;
}

// autocomplete for the inline contenteditable editor: same items and
// popup as the textarea variant, driven by the caret inside the active
// raw fragment (or a plain span the user is typing a command into)
// autocomplete context for the inline contenteditable: what kind of
// completion the caret qualifies for, and the exact insertion range
// (text node, start offset, caret offset) it lives in — re-derived from
// the LIVE dom on every use, so rebuilds never leave stale references
function ceAcContext(ec) {
  const s = getSelection();
  if (!s.rangeCount) return null;
  const r0 = s.getRangeAt(0);
  let node = r0.startContainer, off = r0.startOffset;
  if (!ec.contains(node)) return null;
  if (node.nodeType !== 3) {
    // element-anchored selection (caret at a node boundary after a
    // delete): resolve to the adjacent text position
    const kids = node.childNodes;
    if (off > 0 && kids[off - 1] &&
        kids[off - 1].nodeType === 3) {
      node = kids[off - 1];
      off = node.nodeValue.length;
    } else if (kids[off] && kids[off].nodeType === 3) {
      node = kids[off];
      off = 0;
    } else {
      const w0 = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let last = null;
      while (w0.nextNode()) last = w0.currentNode;
      if (!last) return null;
      node = last;
      off = node.nodeValue.length;
    }
    if (!ec.contains(node)) return null;
  }
  const span = node.parentElement && node.parentElement.closest('[data-s0]');
  if (!span || !ec.contains(span)) return null;
  const w = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  let prefix = '', inNode = false;
  while (w.nextNode()) {
    const tn = w.currentNode;
    if (tn === node) {
      prefix += tn.nodeValue.slice(0, off);
      inNode = true;
      break;
    }
    prefix += tn.nodeValue;
  }
  if (!inNode) return null;
  let kind = null, typed = '', start = 0;
  const brace = prefix.lastIndexOf('{');
  if (brace >= 0) {
    const cmd = prefix.slice(0, brace);
    const partial = prefix.slice(brace + 1);
    if (!/[{}]/.test(partial)) {
      const typed2 = partial.slice(partial.lastIndexOf(',') + 1).trimStart();
      const argStart = brace + 1 + partial.lastIndexOf(',') + 1;
      if (AC_CITE_RE.test(cmd)) { kind = 'cite'; typed = typed2; start = argStart; }
      else if (AC_REF_RE.test(cmd)) { kind = 'ref'; typed = typed2; start = argStart; }
      else if (/\\includegraphics\*?(?:\[[^\]]*\])?$/.test(cmd)) {
        kind = 'graphic'; typed = typed2; start = argStart;
      }
    }
  }
  if (kind === null) {
    const m = /\\([a-zA-Z]*)$/.exec(prefix);
    if (m && !(m.index > 0 && prefix[m.index - 1] === '\\')) {
      kind = 'cmd'; typed = m[1].toLowerCase();
      start = prefix.length - m[0].length;
    }
  }
  if (kind === null) return null;
  return {kind, node, start, offset: off, typed};
}

function attachAutocompleteCE(ec) {
  let pop = null, items = [], sel = 0, ctx = null;

  const close = () => {
    if (pop) { pop.remove(); _acPops.delete(pop); pop = null; ctx = null; }
  };

  const render = () => {
    pop.innerHTML = '';
    items.forEach((it, ix) => {
      const row = el('button', 'acitem' + (ix === sel ? ' sel' : ''));
      row.type = 'button';
      row.innerHTML = `<span class="actitle">${esc(it.title)}</span>` +
        (it.sub ? `<span class="acsub">${esc(it.sub)}</span>` : '');
      row.onmousedown = ev => { ev.preventDefault(); choose(ix); };
      pop.append(row);
    });
  };

  const choose = ix => {
    const it = items[ix];
    if (!it) { close(); return; }
    // re-derive the insertion point from the LIVE dom: the stored ctx.node
    // goes stale whenever ceRender rebuilds the editor's spans
    const cur = ceAcContext(ec);
    if (!cur) { close(); return; }
    const done = caretOff => {
      const s = getSelection();
      s.removeAllRanges();
      const r2 = document.createRange();
      r2.setStart(cur.node, caretOff);
      r2.collapse(true);
      s.addRange(r2);
      // acceptance always closes the popup — including the one the input
      // dispatch below may recreate for the exact match
      ec.dispatchEvent(new Event('input', {bubbles: true}));
      // close only THIS instance's popup — a DOM-wide sweep would detach
      // other editors' popup nodes while their closures still hold them
      close();
      pop = null;
      ec.focus();
    };
    // command templates carry a '|' caret marker (\section{|}) — strip it
    // and remember where the caret belongs; cite/ref keys get a closing
    // brace appended only when the command's brace is still open. A
    // template's breaks go in as typed ones (CE_BREAK): the read-back
    // writes them as the block does (register #25)
    const insert = toEol(it.insert, '\n').split('\n').join(CE_BREAK);
    const marker = insert.indexOf('|');
    let ins = marker >= 0
      ? insert.slice(0, marker) + insert.slice(marker + 1)
      : insert;
    const restRaw = cur.node.nodeValue.slice(cur.offset);
    if (cur.kind !== 'cmd' && !restRaw.includes('}')) ins += '}';
    const caretAt = cur.start + (marker >= 0 ? marker : ins.length);
    // the key is already complete right after the caret (typed in, or
    // accepted a moment ago): settle the caret after it — no duplication
    const rest = restRaw.toLowerCase();
    if (rest.startsWith(ins.toLowerCase()) ||
        (rest + '}').startsWith(ins.toLowerCase() + '}')) {
      done(cur.offset + ins.length);
      return;
    }
    // mutate the text node directly — insertNode would split it and the
    // original node (holding the caret anchor) would be left empty
    cur.node.nodeValue = cur.node.nodeValue.slice(0, cur.start) + ins +
      cur.node.nodeValue.slice(cur.offset);
    done(Math.min(caretAt, cur.start + ins.length));
  };

  const update = () => {
    ctx = ceAcContext(ec);
    if (!ctx) { close(); return; }
    items = acSuggestions(ctx.kind, ctx.typed);
    if (!items.length) { close(); return; }
    // fully typed: the completion is done — keep the list from hovering
    // over the exact match it just completed
    if (items.length === 1 &&
        items[0].insert.toLowerCase() === ctx.typed.toLowerCase()) {
      close();
      return;
    }
    sel = 0;
    if (!pop) {
      pop = el('div', 'acpopup');
      document.body.append(pop);
      _acPops.set(pop, ec);
      window.__acCreations = (window.__acCreations || 0) + 1;
    }
    render();
    const s2 = getSelection();
    if (!s2.rangeCount) { close(); return; }
    const cr = s2.getRangeAt(0).getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(cr.left + window.scrollX,
      window.innerWidth - 320)) + 'px';
    pop.style.top = (cr.bottom + window.scrollY + 4) + 'px';
  };

  ec.addEventListener('input', update);
  // the popup dies with the caret: leaving the editor (or losing focus)
  // closes it — no stale overlays over non-editing blocks
  document.addEventListener('selectionchange', () => {
    if (!pop) return;
    const s2 = getSelection();
    if (!s2.rangeCount || !ec.contains(s2.anchorNode)) close();
  });
  ec.addEventListener('blur', () => setTimeout(close, 120));
  return {
    update,
    isOpen: () => !!pop,
    closePopup: close,
    chooseSelected: () => choose(sel),
    navigate: d => { sel = (sel + d + items.length) % items.length; render(); },
  };
}

/* ---- multi-selection of blocks (click / ctrl+click / shift+click)
   and moving the selection packed together ---------------------------- */

function selBlockIds() {
  return [...state.selBlocks];
}

function clearBlockSelection() {
  state.selBlocks = [];
  state.selAnchor = null;
  document.querySelectorAll('.block.sel-block, .block.sel-anchor')
    .forEach(n => n.classList.remove('sel-block', 'sel-anchor'));
}

function applySelectionClasses() {
  document.querySelectorAll('.block').forEach(n =>
    n.classList.toggle('sel-block', state.selBlocks.includes(n.dataset.id)));
  document.querySelectorAll('.block.sel-anchor')
    .forEach(n => n.classList.remove('sel-anchor'));
  if (state.selAnchor) {
    const n = document.querySelector(`.block[data-id="${state.selAnchor}"]`);
    if (n) n.classList.add('sel-anchor');
  }
}

function selectBlock(b, mode) {
  // mode: 'set' | 'toggle' | 'range'
  if (mode === 'toggle') {
    if (state.selBlocks.includes(b.id)) {
      state.selBlocks = state.selBlocks.filter(id => id !== b.id);
    } else {
      state.selBlocks.push(b.id);
    }
    state.selAnchor = b.id;
  } else if (mode === 'range' && state.selBlocks.length &&
             state.selAnchor) {
    const ids = state.doc.blocks
      .filter(x => x.file === b.file)
      .map(x => x.id);
    const a = ids.indexOf(state.selAnchor);
    const c = ids.indexOf(b.id);
    if (a < 0 || c < 0) { state.selBlocks = [b.id]; }
    else {
      const range = ids.slice(Math.min(a, c), Math.max(a, c) + 1);
      // range selection replaces the selection with the full span
      state.selBlocks = range;
    }
  } else {
    state.selBlocks = [b.id];
    state.selAnchor = b.id;
  }
  applySelectionClasses();
}

function moveSelectedBlocks(targetId, before) {
  const bids = selBlockIds();
  if (!bids.length) return;
  if (bids.includes(targetId)) return;
  enqueueOp(async () => {
    try {
      const res = await ppost('/block/move-blocks', {blocks: bids,
        after: targetId, before});
      applyDoc(res.doc);
      // re-apply the selection on the moved blocks (ids are stable);
      // applyDoc reset it as part of the rebuild
      state.selBlocks = bids;
      state.selAnchor = null;
      applySelectionClasses();
      toast(bids.length === 1 ? 'Block moved'
        : `Moved ${bids.length} blocks`);
    } catch (e) { toast('Move failed: ' + e.message, e); }
  });
}

function blockEl(b, hidden = false) {
  const node = el('div', 'block b-' + b.type + (hidden ? ' b-collapsed' : ''));
  node.dataset.id = b.id;
  if (state.diskHl && state.diskKeys &&
      state.diskKeys.has(blockKey(b))) node.classList.add('disk-change');
  if (state.gitHl && state.gitChanged.has(b.id)) node.classList.add('git-change');
  // staged blocks get their own left border (blue) — visually apart from
  // changed-but-unstaged ones (green)
  const bdd = state.gitDiff && state.gitDiff.diffs[b.id];
  if (bdd && bdd.staged) node.classList.add('git-staged');
  if (isBlankComment(b)) node.classList.add('b-hidden');
  node.append(el('div', 'bcontent', renderBlockContent(b)));
  node.append(buildTools(b));
  const stageBtns = stageBlockButton(b);
  if (stageBtns) {
    stageBtns.classList.add('stage-in-block');
    node.append(stageBtns);
  }
  // grab handle on the left edge — mousedown starts a pointer-tracked drag
  const grip = el('div', 'grip', '⠿');
  grip.title = 'Drag to move this block';
  startBlockDrag(grip, node, b);
  node.append(grip);
  if (b.type === 'section') {
    // align the grip to the heading line, not the block's margin box
    requestAnimationFrame(() => {
      const heading = node.querySelector('.blk');
      if (!heading || !grip.isConnected) return;
      const hr = heading.getBoundingClientRect();
      const nr = node.getBoundingClientRect();
      grip.style.top = (hr.top - nr.top + hr.height / 2) + 'px';
    });
  }
  if (b.type === 'section') {
    // chevron toggles collapsing of everything in this section
    node.addEventListener('click', ev => {
      if (ev.target.closest('.collapsebtn')) {
        ev.stopPropagation();
        toggleCollapse(b);
      }
    });
  }
  let downXY = null;
  node.addEventListener('mousedown', ev => {
    downXY = [ev.clientX, ev.clientY];
  });
  node.addEventListener('click', ev => {
    // a plain click selects the block; ctrl+click toggles single additional
    // blocks, shift+click selects the range from the anchor. A drag (text
    // marking) is not a click-selection: the pointer must not have moved.
    if (ev.target.closest('.editor') || ev.target.closest('.inline-ce') ||
        ev.target.closest('.btools') || ev.target.closest('.grip') ||
        ev.target.closest('a') || ev.target.closest('.stage-block-wrap') ||
        ev.target.closest('.sbsfileseg') ||
        ev.target.closest('.insertline')) return;
    if (downXY && Math.hypot(ev.clientX - downXY[0],
                             ev.clientY - downXY[1]) > 4) return;
    downXY = null;
    ev.preventDefault();
    const mode = ev.shiftKey ? 'range'
      : (ev.ctrlKey || ev.metaKey) ? 'toggle' : 'set';
    selectBlock(b, mode);
  });
  if (EDITABLE.has(b.type)) {
    // double-click edits; in side-by-side mode rendered prose blocks also
    // edit on a SINGLE plain click — but a drag (text marking) must still
    // select the rendered text, so the pointer must not have moved between
    // press and release. Tables open their quick cell editor on a single
    // click, section headings their title; both modes. Modifiers keep
    // their other meanings (shift extends the browser selection,
    // ctrl/cmd stay reserved)
    let downXY = null;
    node.addEventListener('mousedown', ev => {
      downXY = (ev.button === 0 &&
        (b.type === 'paragraph' || b.type === 'comment' ||
         b.type === 'table' || b.type === 'section' || b.type === 'list'))
        ? [ev.clientX, ev.clientY] : null;
    });
    node.addEventListener('click', ev => {
      // a click on a figure/table caption edits the CAPTION in render
      // view — works in sbs and single-column, before the prose gate
      const cap = ev.target.closest('.figcap');
      if (cap && (b.type === 'figure' || b.type === 'table') &&
          !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (ev.target.closest('.editor') || ev.target.closest('.inline-ce') ||
            ev.target.closest('.btools') || ev.target.closest('a')) return;
        ev.preventDefault();
        openCaptionEdit(b, ev, cap);
        return;
      }
      // single press on a table: quick in-place cell editing
      if (b.type === 'table' && !ev.ctrlKey && !ev.metaKey &&
          !ev.shiftKey && !ev.altKey) {
        if (ev.target.closest('.editor') || ev.target.closest('.qtab') ||
            ev.target.closest('.btools') || ev.target.closest('.grip') ||
            ev.target.closest('a') || ev.target.closest('.figcap')) return;
        if (!downXY || Math.hypot(ev.clientX - downXY[0],
                                  ev.clientY - downXY[1]) > 4) return;
        downXY = null;
        ev.preventDefault();
        openTableQuickEdit(b, ev);
        return;
      }
      // single press on a list: items editable in place while rendered
      if (b.type === 'list' && !ev.ctrlKey && !ev.metaKey &&
          !ev.shiftKey && !ev.altKey) {
        if (ev.target.closest('.editor') || ev.target.closest('.qtab') ||
            ev.target.closest('.btools') || ev.target.closest('.grip') ||
            ev.target.closest('a') || ev.target.closest('.figcap')) return;
        if (listQuickRef && listQuickRef.id === b.id) return; // caret moves
        if (!downXY || Math.hypot(ev.clientX - downXY[0],
                                  ev.clientY - downXY[1]) > 4) return;
        downXY = null;
        ev.preventDefault();
        openListQuickEdit(b, ev);
        return;
      }
      // single press on a heading: quick in-place title editing
      if (b.type === 'section' && !ev.ctrlKey && !ev.metaKey &&
          !ev.shiftKey && !ev.altKey) {
        if (ev.target.closest('.editor') || ev.target.closest('.inline-ce') ||
            ev.target.closest('.collapsebtn') || ev.target.closest('.btools') ||
            ev.target.closest('.grip') || ev.target.closest('a') ||
            ev.target.closest('.figcap')) return;
        if (!downXY || Math.hypot(ev.clientX - downXY[0],
                                  ev.clientY - downXY[1]) > 4) return;
        downXY = null;
        ev.preventDefault();
        openTitleEdit(b, ev);
        return;
      }
      if (!state.sbs || (b.type !== 'paragraph' && b.type !== 'comment') ||
          ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
      if (ev.target.closest('.editor') || ev.target.closest('.inline-ce') ||
          ev.target.closest('.btools') || ev.target.closest('.grip') ||
          ev.target.closest('a') || ev.target.closest('.stage-block-wrap') ||
          ev.target.closest('.refchip')) return;
      if (!downXY) return;      // the drag started outside this block
      if (Math.hypot(ev.clientX - downXY[0],
                     ev.clientY - downXY[1]) > 4) return;
      downXY = null;
      ev.preventDefault();
      openInlineEdit(b, ev);
    });
    node.addEventListener('dblclick', ev => {
      // single-click editing is active here: a double click UPGRADES to
      // the full editor (quick table cells / heading title first commit)
      if (tableQuickRef && tableQuickRef.id === b.id) {
        commitTableQuick();
        openEditor(b);
        return;
      }
      if (state.inlineEdit && state.inlineEdit.capEdit &&
          state.inlineEdit.capEdit.title && state.inlineEdit.id === b.id) {
        commitInlineEdit();
        openEditor(b);
        return;
      }
      if (listQuickRef && listQuickRef.id === b.id) {
        commitListQuick();
        openEditor(b);
        return;
      }
      if (ev.target.closest('.editor') || ev.target.closest('.inline-ce') ||
          ev.target.closest('.btools') ||
          ev.target.closest('.grip') || ev.target.closest('a')) return;
      // caption edit (non-sbs: the sbs click handler already covers it)
      const cap = ev.target.closest('.figcap');
      if (cap && (b.type === 'figure' || b.type === 'table')) {
        ev.preventDefault();
        openCaptionEdit(b, ev, cap);
        return;
      }
      if (b.type === 'paragraph' || b.type === 'comment') {
        // sbs: the single click above already opened the editor — the
        // second click lands inside the inline editor and hits the
        // guard above; this path stays for non-sbs mode
        if (state.sbs) return;
        openInlineEdit(b, ev);
      } else {
        openEditor(b);
      }
    });
  }
  return node;
}

function buildTools(b) {
  const tools = el('div', 'btools');
  const mk = (label, title, fn, cls = '') => {
    const btn = el('button', cls, label);
    btn.title = title;
    btn.onclick = ev => { ev.stopPropagation(); fn(b); };
    return btn;
  };
  if (EDITABLE.has(b.type)) {
    tools.append(mk('✎', 'Edit block (or double-click)', openEditor));
  }
  tools.append(mk('↑', 'Move block up', bb => moveBlockFn(bb, 'up', 1)));
  tools.append(mk('↓', 'Move block down', bb => moveBlockFn(bb, 'down', 1)));
  if (EDITABLE.has(b.type)) {
    tools.append(mk('🗑', 'Delete block', deleteBlock, 'danger'));
  }
  return tools;
}

/* ------------------------------------------------------------------ */
/* drag & drop reordering — pointer events from the grip, tracked on   */
/* the whole document, so dropping works anywhere without moving right */
/* ------------------------------------------------------------------ */

function clearDropMarks() {
  document.querySelectorAll('.block.drop-before, .block.drop-after')
    .forEach(n => n.classList.remove('drop-before', 'drop-after'));
}

// nearest insertion slot for a pointer y (full window width works)
function findDropSlot(y) {
  const nodes = [...document.querySelectorAll('#content .block')];
  for (const n of nodes) {
    const r = n.getBoundingClientRect();
    if (y < r.top + r.height / 2) return {node: n, after: false};
  }
  const last = nodes[nodes.length - 1];
  return last ? {node: last, after: true} : null;
}

function startBlockDrag(grip, node, b) {
  grip.addEventListener('mousedown', ev => {
    if (ev.button !== 0 || state.dragActive) return;
    ev.preventDefault();
    ev.stopPropagation();
    const grabY = ev.clientY;
    state.dragActive = true;
    node.classList.add('dragging');
    document.body.classList.add('drag-active');

    const move = e => {
      const slot = findDropSlot(e.clientY);
      clearDropMarks();
      if (slot) slot.node.classList.add(slot.after ? 'drop-after' : 'drop-before');
    };
    const up = async e => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('drag-active');
      node.classList.remove('dragging');
      clearDropMarks();
      state.dragActive = false;
      const slot = findDropSlot(e.clientY);
      if (!slot) return;
      const src = blockById(b.id);
      const tgt = blockById(slot.node.dataset.id);
      if (!src || !tgt || src.id === tgt.id) return;
      if (src.file !== tgt.file) {
        toast('Blocks can only be reordered within the same file', true);
        return;
      }
      const same = state.doc.blocks.filter(x => x.file === src.file);
      const si = same.findIndex(x => x.id === src.id);
      const ti = same.findIndex(x => x.id === tgt.id);
      if (si < 0 || ti < 0) return;
      if (src.type === 'section') {
        // a heading drags its whole section: count sibling-section steps to
        // the section that owns the drop slot
        const level = x => x.type === 'section'
          ? ((x.meta && x.meta.level) || 2) : 99;
        const lv = level(src);
        let owner = -1;
        for (let k = ti; k >= 0; k--) {
          if (level(same[k]) <= lv) { owner = k; break; }
        }
        if (owner < 0) return;
        // dropped inside the section's own scope: treat the drag direction
        // (down/up vs. the grab point) as "move one sibling" — a natural
        // drag gesture should never be a silent no-op
        if (owner === si) {
          const d = e.clientY > grabY ? 'down' : 'up';
          const hasSib = same.some((x, k) => k !== si && level(x) <= lv &&
            (d === 'down' ? k > si : k < si));
          if (!hasSib) { toast('No neighboring section to move into'); return; }
          await moveBlockFn(src, d, 1);
          return;
        }
        const dir = ti > si ? 'down' : 'up';
        const sibs = same.map((x, k) => k)
          .filter(k => k !== si && level(same[k]) <= lv &&
            (dir === 'down' ? k > si : k < si));
        const positions = dir === 'down'
          ? sibs.filter(k => k <= owner).length
          : sibs.filter(k => k >= owner).length;
        if (positions < 1) return;
        await moveBlockFn(src, dir, positions);
        return;
      }
      const target = ti + (slot.after ? 1 : 0);
      if (target === si || target === si + 1) return; // dropped onto itself
      const direction = target > si ? 'down' : 'up';
      let positions = Math.abs(target - si);
      if (direction === 'down') positions -= 1;
      if (positions < 1) return;
      await moveBlockFn(src, direction, positions);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

/* ------------------------------------------------------------------ */
/* block operations                                                    */
/* ------------------------------------------------------------------ */

async function moveBlockFn(b, direction, positions) {
  try {
    const res = await ppost(`/block/${b.id}/move`, {direction, positions});
    applyDoc(res.doc);
  } catch (e) {
    if (e.status === 400) toast(e.message, e);
    else handleOpError(e, b);
  }
}

async function deleteBlock(b) {
  if (!confirm('Delete this block from ' + b.file + '?')) return;
  try {
    const res = await ppost(`/block/${b.id}/delete`, {});
    applyDoc(res.doc);
    toast('Block deleted');
  } catch (e) { handleOpError(e, b); }
}

function handleOpError(e, b) {
  if (e.status === 409 || e.status === 404) {
    banner(e.status === 409
      ? 'Conflict: the file changed on disk and this block could not be matched. Reload to see the current version.'
      : 'This block no longer exists — the document changed on disk. Reloading from disk…');
    if (b) markStale(b.id);
    if (e.status === 404) setTimeout(refreshDoc, 400);
    toast('Save failed: document changed on disk', e);
  } else {
    toast('Error: ' + e.message, e);
  }
}

function markStale(id) {
  const node = $(`.block[data-id="${id}"]`);
  if (node) node.classList.add('stale');
}

/* ------------------------------------------------------------------ */
/* editors                                                             */
/* ------------------------------------------------------------------ */

// serialized mutations: raw-file PUTs, block saves and editor opens run
// in order, so one writer's applyDoc rebuild can't land under another's
// feet (open editor mid-dblclick, stale doc overwriting a newer save)
function enqueueOp(fn) {
  const prev = state._opQ || Promise.resolve();
  const run = prev.then(fn, fn);
  state._opQ = run.catch(() => {});
  return run;
}

function rerenderBlock(b) {
  const old = $(`.block[data-id="${b.id}"]`);
  if (!old) return;
  closeOrphanAutocomplete(); // popups keyed to the replaced DOM die with it
  const fresh = blockEl(b);
  const liveFigures = harvestFigureMedia(old);
  if (liveFigures.size) transplantFigureMedia(fresh, liveFigures);
  if (old.classList.contains('stale')) fresh.classList.add('stale');
  old.replaceWith(fresh);
}

// MathLive's virtual keyboard is a separate layer — it stays open after the
// editor element is gone unless dismissed explicitly
function dismissMathKeyboard(rootEl) {
  const mf = rootEl && rootEl.querySelector ? rootEl.querySelector('math-field') : null;
  if (!mf) return;
  try { mf.blur(); } catch (e) { /* noop */ }
  try {
    const vk = window.mathVirtualKeyboard;
    if (vk && vk.visible) vk.hide();
  } catch (e) { /* noop */ }
  const content = $('#content');
  if (content) content.style.paddingBottom = '';
}

function closeEditor() {
  if (!state.edit) return;
  dismissMathKeyboard(state.edit.root.root);
  if (state._escHandler) {
    document.removeEventListener('keydown', state._escHandler, true);
    state._escHandler = null;
  }
  const b = blockById(state.edit.id);
  if (state.edit.hiddenIds) {
    for (const id of state.edit.hiddenIds) {
      const n = $(`.block[data-id="${id}"]`);
      if (n) n.classList.remove('b-hidden');
    }
  }
  state.edit = null;
  if (b) rerenderBlock(b);
  closeOrphanAutocomplete(); // popups die with their editor (no blur event)
  flushPendingDiffRerender();
}

function openEditor(b, freshOpts) {
  enqueueOp(() => {
    const b2 = blockById(b.id) || b;
    reallyOpenEditor(b2, freshOpts);
  });
}

function reallyOpenEditor(b, freshOpts) {
  if (tableQuickRef) commitTableQuick(); // one active editor at a time
  if (listQuickRef) commitListQuick();
  if (state.inlineEdit) commitInlineEdit(); // one active editor at a time
  commitDirtyRawFiles();
  clearBlockSelection();
  if (state.edit) {
    if (state.edit.id === b.id) return;
    closeEditor();
  }
  const node = $(`.block[data-id="${b.id}"]`);
  if (!node) return;

  const kind = b.type === 'math' ? 'math'
    : (b.type === 'table' && parseTableRich(b.source) ? 'grid' : 'source');
  const ed = buildEditor(b, kind, freshOpts);
  node.classList.add('editing');
  node.querySelector('.bcontent').replaceWith(ed.root);
  state.edit = {id: b.id, kind, original: b.source, root: ed, block: b,
    fresh: !!(freshOpts && freshOpts.fresh), ph: freshOpts && freshOpts.ph};
  // Esc always closes the open editor, whatever has focus — unless an
  // autocomplete popup is open, then Esc closes just the popup
  state._escHandler = ev => {
    if (ev.key === 'Escape') {
      if (document.querySelector('.acpopup')) return;
      ev.stopPropagation();
      ev.preventDefault();
      closeEditor();
    }
  };
  document.addEventListener('keydown', state._escHandler, true);
  ed.focus();
}

// ids of the blocks forming the section containing bid (mirrors the
// server's Store._enclosing_section/_section_end) — null when the block
// lives outside any section, so the section-edit button can hide
function enclosingSectionIds(bid) {
  if (!state.doc) return null;
  const blocks = state.doc.blocks;
  const bi = blocks.findIndex(x => x.id === bid);
  if (bi < 0) return null;
  const file = blocks[bi].file;
  let lo = bi, hi = bi;   // this file's blocks are one contiguous run
  while (lo > 0 && blocks[lo - 1].file === file) lo--;
  while (hi + 1 < blocks.length && blocks[hi + 1].file === file) hi++;
  const same = blocks.slice(lo, hi + 1);
  const i = bi - lo;
  const lvl = x => (x.meta && x.meta.level) || 2;
  let k = same[i].type === 'section' ? i : -1;
  if (k < 0) {
    for (let j = i - 1; j >= 0; j--) {
      if (same[j].type === 'section') { k = j; break; }
    }
  }
  if (k < 0) return null;
  let end = k + 1;
  while (end < same.length) {
    const x = same[end];
    if (x.type === 'preamble' || x.type === 'enddoc' ||
        (x.type === 'section' && lvl(x) <= lvl(same[k]))) break;
    end++;
  }
  if (end <= i) return null;  // non-editable barrier between heading and block
  return same.slice(k, end).map(x => x.id);
}

// swap the open single-block editor for one covering the whole enclosing
// section: exact on-disk span from the server, sibling blocks hidden until
// the editor closes (Esc/Cancel restores, Save re-renders everything)
async function expandEditorToSection(b) {
  let sec;
  try {
    sec = await papi(`/block/${b.id}/section`);
  } catch (e) {
    toast(e.message, e);
    return;
  }
  if (!state.edit || state.edit.id !== b.id) return; // closed in the meantime
  const ed = {root: el('div', 'editor'), kind: 'source'};
  const bar = el('div', 'edbar');
  const commitBtn = el('button', 'edbtn primary', '✓ Save section');
  const cancelBtn = el('button', 'edbtn', 'Cancel');
  bar.append(cancelBtn, el('span', 'spacer'), commitBtn);
  bar.append(el('span', 'hint',
    'Editing the whole section · Ctrl+Enter saves · Esc cancels'));
  ed.root.append(bar);

  const commit = async () => {
    // the textarea hands back LF breaks; the section gets its own back
    // wherever nothing was typed (register #25)
    const eol = eolOf(sec.source) || blockEol(b);
    const src = reflowLongLines(taToBlock(ed.getValue(), sec.source, eol),
      120, eol);
    if (src === state.edit.original) { closeEditor(); return; }
    const editRef = state.edit;
    try {
      const res = await ppost(`/block/${editRef.id}/section/save`, {source: src});
      state.edit = null;
      applyDoc(res.doc);
      toast('Section saved');
      refreshGitSoon(); // prompt green/red diff marks for the edit
    } catch (e) {
      handleOpError(e, editRef.block);
    }
  };
  cancelBtn.onclick = () => closeEditor();
  commitBtn.onclick = commit;

  const ta = el('textarea');
  ta.value = blockToTa(sec.source);
  ta.rows = Math.min(Math.max(sec.source.split('\n').length + 1, 6), 40);
  ta.spellcheck = false;
  attachAutoGrow(ta); // grow with the content, capped at 35% of the screen
  attachAutocomplete(ta);
  attachFormatToolbar(ta);
  ed.root.append(ta);
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
  });
  ed.getValue = () => ta.value;
  ed.focus = () => ta.focus();

  // hide the rest of the section until the editor closes
  const hiddenIds = (sec.ids || []).filter(id => id !== b.id);
  for (const id of hiddenIds) {
    const n = $(`.block[data-id="${id}"]`);
    if (n) n.classList.add('b-hidden');
  }

  const node = $(`.block[data-id="${b.id}"]`);
  const oldRoot = node && node.querySelector('.editor');
  if (oldRoot) oldRoot.replaceWith(ed.root);
  else if (node) node.querySelector('.bcontent').replaceWith(ed.root);
  else return;
  state.edit = {id: b.id, kind: 'source', original: sec.source, root: ed,
    block: b, section: true, hiddenIds};
  ed.focus();
}

// textarea auto-size for editors: grow with the content so editing needs
// no inner scrolling, by default up to a fraction of the screen height.
// Only the automatic size is capped — the user can still drag it taller,
// and a manual size sticks until the content overflows again.
function autoGrowTa(ta, capVh = 35) {
  const cap = Math.round(window.innerHeight * capVh / 100);
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, cap) + 'px';
}

function attachAutoGrow(ta, capVh) {
  // editors are built before their root joins the document, where
  // scrollHeight reads 0 — defer the first sizing until connected
  if (ta.isConnected) autoGrowTa(ta, capVh);
  else requestAnimationFrame(() => autoGrowTa(ta, capVh));
  // a manual drag of the resize handle takes over: auto-sizing stands down
  // (a plain click into the text doesn't change the height, so no flag)
  ta.addEventListener('pointerdown', () => {
    const h = ta.style.height;
    const up = () => {
      if (ta.style.height !== h) ta._manualSize = true;
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointerup', up);
  });
  ta.addEventListener('input', () => {
    if (ta._manualSize) return;
    if (ta.scrollHeight > ta.clientHeight + 1) autoGrowTa(ta, capVh);
  });
}

// soften lines longer than 120 chars: wrap at the last space before the
// limit; lines without a space (URLs, long math) are left untouched, and
// nothing is ever joined — comment lines are never broken (a bare \n would
// end the comment). New breaks follow `eol`, or the source's own convention
// when none is given, so a CRLF file stays CRLF (register #18).
function reflowLongLines(src, limit = 120, eol = '') {
  const nl = eol || (src.includes('\r\n') ? '\r\n' : '\n');
  return src.split('\n').map(line => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    if (body.length <= limit || body.trimStart().startsWith('%')) return line;
    let out = '';
    let rest = body;
    while (rest.length > limit) {
      const cut = rest.lastIndexOf(' ', limit);
      if (cut <= 0) break; // no usable space — leave the rest as is
      out += rest.slice(0, cut) + nl;
      rest = rest.slice(cut + 1);
    }
    return out + rest + cr;
  }).join('\n');
}

/* ------------------------------------------------------------------ */
/* autocomplete: citation keys + \ref/\eqref/\label targets            */
/* ------------------------------------------------------------------ */

// anchored to the end only: the command must sit directly before the '{'
const AC_UNITS = [
  ['m', 'metre — length'], ['km', 'kilometre'], ['cm', 'centimetre'], ['mm', 'millimetre'],
  ['kg', 'kilogram — mass'], ['g', 'gram'], ['mg', 'milligram'],
  ['s', 'second — time'], ['ms', 'millisecond'], ['min', 'minute'], ['h', 'hour'], ['d', 'day'],
  ['A', 'ampere — current'], ['K', 'kelvin — temperature'], ['degC', 'degree Celsius'],
  ['mol', 'mole — amount'], ['cd', 'candela'],
  ['m/s', 'velocity'], ['km/h', 'velocity'], ['m/s^2', 'acceleration'],
  ['N', 'newton — force'], ['Pa', 'pascal — pressure'], ['hPa', 'hectopascal'], ['kPa', 'kilopascal'],
  ['J', 'joule — energy'], ['kJ', 'kilojoule'], ['kWh', 'kilowatt hour'], ['eV', 'electronvolt'],
  ['W', 'watt — power'], ['kW', 'kilowatt'], ['MW', 'megawatt'], ['Hz', 'hertz — frequency'],
  ['C', 'coulomb — charge'], ['V', 'volt — voltage'], ['\\Omega', 'ohm — resistance'],
  ['T', 'tesla — flux density'], ['Wb', 'weber'], ['H', 'henry — inductance'],
  ['lm', 'lumen'], ['lx', 'lux'], ['dB', 'decibel'], ['%', 'percent'],
].map(([u, d]) => ({u, d}));

const AC_CITE_RE = /\\(?:cite[a-zA-Z]*|Cite[pt])\*?(?:\[[^\]]*\])*$/;
const AC_REF_RE = /\\(?:ref|eqref|cref|Cref|autoref|pageref|label)\*?$/;

// the most common commands, ordered by usefulness; insert uses '|' as the
// caret marker after insertion
const AC_COMMANDS = [
  {t: 'section', i: '\\section{|}', c: 'structure'},
  {t: 'subsection', i: '\\subsection{|}', c: 'structure'},
  {t: 'subsubsection', i: '\\subsubsection{|}', c: 'structure'},
  {t: 'paragraph', i: '\\paragraph{|}', c: 'structure'},
  {t: 'citep', i: '\\citep{|}', c: 'citation'},
  {t: 'citet', i: '\\citet{|}', c: 'citation'},
  {t: 'cite', i: '\\cite{|}', c: 'citation'},
  {t: 'citealp', i: '\\citealp{|}', c: 'citation'},
  {t: 'citeauthor', i: '\\citeauthor{|}', c: 'citation'},
  {t: 'citeyear', i: '\\citeyear{|}', c: 'citation'},
  {t: 'ref', i: '\\ref{|}', c: 'reference'},
  {t: 'eqref', i: '\\eqref{|}', c: 'reference'},
  {t: 'cref', i: '\\cref{|}', c: 'reference'},
  {t: 'label', i: '\\label{|}', c: 'reference'},
  {t: 'footnote', i: '\\footnote{|}', c: 'text'},
  {t: 'textbf', i: '\\textbf{|}', c: 'text'},
  {t: 'textit', i: '\\textit{|}', c: 'text'},
  {t: 'emph', i: '\\emph{|}', c: 'text'},
  {t: 'underline', i: '\\underline{|}', c: 'text'},
  {t: 'texttt', i: '\\texttt{|}', c: 'text'},
  {t: 'SI', i: '\\SI{|}{}', c: 'units (siunitx)'},
  {t: 'qty', i: '\\qty{|}{}', c: 'units (siunitx)'},
  {t: 'num', i: '\\num{|}', c: 'units (siunitx)'},
  {t: 'si', i: '\\si{|}', c: 'units (siunitx)'},
  {t: 'ang', i: '\\ang{|}', c: 'units (siunitx)'},
  {t: 'caption', i: '\\caption{|}', c: 'floats'},
  {t: 'includegraphics', i: '\\includegraphics[width=0.8\\textwidth]{|}', c: 'floats'},
  {t: 'item', i: '\\item ', c: 'lists'},
  {t: 'begin{itemize}', i: '\\begin{itemize}\n  \\item |\n\\end{itemize}', c: 'environment'},
  {t: 'begin{enumerate}', i: '\\begin{enumerate}\n  \\item |\n\\end{enumerate}', c: 'environment'},
  {t: 'begin{equation}', i: '\\begin{equation}\n  |\n  \\label{eq:}\n\\end{equation}', c: 'environment'},
  {t: 'begin{align}', i: '\\begin{align}\n  | &= \\\\\n  &=\n\\end{align}', c: 'environment'},
  {t: 'begin{figure}', i: '\\begin{figure}\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{|}\n  \\caption{}\n\\end{figure}', c: 'environment'},
  {t: 'begin{table}', i: '\\begin{table}\n  \\caption{|}\n  \\begin{tabular}{ll}\n    a & b \\\\\n  \\end{tabular}\n\\end{table}', c: 'environment'},
  {t: 'usepackage', i: '\\usepackage{|}', c: 'preamble'},
  {t: 'input', i: '\\input{|}', c: 'preamble'},
  {t: 'bibliography', i: '\\bibliography{|}', c: 'preamble'},
];

// what is being typed at the caret? returns {kind, typed} or null
function acContext(ta) {
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  // 1) inside the braces of a cite/ref-type command → key completion
  const brace = before.lastIndexOf('{');
  if (brace >= 0) {
    const partial = before.slice(brace + 1);
    if (!/[{}]/.test(partial)) {
      const cmd = before.slice(0, brace);
      const typed = partial.slice(partial.lastIndexOf(',') + 1).trimStart();
      if (AC_CITE_RE.test(cmd)) return {kind: 'cite', typed};
      if (AC_REF_RE.test(cmd)) return {kind: 'ref', typed};
      // image files inside \includegraphics[..]{ — LaTeX graphics rules
      if (/\\includegraphics\*?(?:\[[^\]]*\])?$/.test(cmd)) {
        return {kind: 'graphic', typed};
      }
      // unit positions: second brace of \SI{val}{ and the brace of \si{val}
      if (/\\SI\{[^{}]*\}$/.test(cmd) || /\\si$/.test(cmd)) {
        return {kind: 'unit', typed};
      }
    }
  }
  // 2) a (partial) command name → command completion; a backslash directly
  //    behind another backslash is an escaped \\ line break, not a command
  const m = /\\([a-zA-Z]*)$/.exec(before);
  if (m && !(m.index > 0 && before[m.index - 1] === '\\')) {
    return {kind: 'cmd', typed: m[1].toLowerCase(), start: m.index};
  }
  return null;
}

/* ---- Word-style floating format toolbar for source editors ----------
   selection in a textarea shows a small popup: B / I / U / color.
   Actions wrap the selection in \textbf{..} \textit{..} \underline{..}
   \textcolor{col}{..}; clicking an active wrapper removes it. -------- */

const FMT_ACTIONS = [
  {label: 'B', title: 'Bold (\\textbf)', cls: 'fmb', pre: '\\textbf{', post: '}'},
  {label: 'I', title: 'Italic (\\textit)', cls: 'fmi', pre: '\\textit{', post: '}'},
  {label: 'U', title: 'Underline (\\underline)', cls: 'fmu',
   pre: '\\underline{', post: '}'},
];
const FMT_COLORS = ['red', 'blue', 'green', 'orange', 'purple', 'teal',
  'brown', 'gray'];

function attachFormatToolbar(ta) {
  let bar = null;

  const hide = () => { if (bar) { bar.remove(); bar = null; } };

  const position = () => {
    if (ta.selectionStart === ta.selectionEnd) { hide(); return; }
    if (!bar) return;
    const cs = getComputedStyle(ta);
    const div = document.createElement('div');
    for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight',
      'padding', 'border', 'letterSpacing', 'boxSizing', 'tabSize',
      'whiteSpace', 'wordWrap', 'width']) div.style[p] = cs[p];
    div.style.position = 'absolute';
    div.style.visibility = 'hidden';
    document.body.append(div);
    div.textContent = ta.value.slice(0, ta.selectionStart);
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    div.append(marker);
    const taRect = ta.getBoundingClientRect();
    const mr = marker.getBoundingClientRect();
    const dr = div.getBoundingClientRect();
    div.remove();
    let left = taRect.left + (mr.left - dr.left) + window.scrollX;
    let top = taRect.top + (mr.top - dr.top) + window.scrollY - 44;
    if (top < window.scrollY + 8) top = taRect.bottom + window.scrollY + 8;
    left = Math.max(8, Math.min(left,
      window.scrollX + document.documentElement.clientWidth - 220));
    bar.style.left = left + 'px';
    bar.style.top = top + 'px';
  };

  const apply = (pre, post, unwrapRe) => {
    const s = ta.selectionStart, e = ta.selectionEnd;
    if (s === e) return;
    const before = ta.value.slice(0, s);
    const sel = ta.value.slice(s, e);
    const after = ta.value.slice(e);
    if (unwrapRe && unwrapRe.test(before) && after.startsWith(post)) {
      // selection already wrapped — remove the wrapper
      ta.value = before.replace(unwrapRe, '') + sel + after.slice(post.length);
      ta.setSelectionRange(s - pre.length, e - post.length);
    } else {
      ta.value = before + pre + sel + post + after;
      ta.setSelectionRange(s + pre.length, s + pre.length + sel.length);
    }
    ta.dispatchEvent(new Event('input', {bubbles: true}));
    position();
  };

  const buildBar = () => {
    bar = el('div', 'fmtbar');
    bar.addEventListener('mousedown', e => e.preventDefault()); // keep selection
    for (const a of FMT_ACTIONS) {
      const btn = el('button', 'fmtbtn ' + a.cls, a.label);
      btn.title = a.title;
      btn.onclick = () => apply(a.pre, a.post,
        new RegExp(a.pre.replace(/([{}])/g, '\\$1') + '$'));
      bar.append(btn);
    }
    const cbtn = el('button', 'fmtbtn fmtcolor', 'A');
    cbtn.title = 'Text color (\\textcolor{color}{…})';
    const pal = el('div', 'fmtpal hidden');
    for (const col of FMT_COLORS) {
      const sw = el('button', 'fmtsw');
      sw.style.background = col;
      sw.title = col;
      sw.onclick = () => {
        apply('\\textcolor{' + col + '}{', '}',
          new RegExp('\\\\textcolor\\{' + col + '\\}\\{$'));
        pal.classList.add('hidden');
      };
      pal.append(sw);
    }
    cbtn.onclick = () => pal.classList.toggle('hidden');
    bar.append(cbtn);
    bar.append(pal);
    return bar;
  };

  const maybeShow = () => {
    if (ta.selectionStart !== ta.selectionEnd) {
      if (!bar) { buildBar(); document.body.append(bar); }
      position();
    } else {
      hide();
    }
  };

  ta.addEventListener('mouseup', maybeShow);
  ta.addEventListener('keyup', maybeShow);
  ta.addEventListener('input', maybeShow);
  ta.addEventListener('blur', () => setTimeout(hide, 150));
  document.addEventListener('scroll', hide, true);
}

// suggestion items for the current context, filtered by the typed text
function acSuggestions(kind, typed) {
  const t = typed.toLowerCase();
  if (kind === 'cmd') {
    return AC_COMMANDS.filter(c => c.t.toLowerCase().startsWith(t))
      .slice(0, 12)
      .map(c => ({insert: c.i, title: '\\' + c.t, sub: c.c}));
  }
  let items = [];
  if (kind === 'unit') {
    return AC_UNITS.filter(u => u.u.toLowerCase().startsWith(t) || u.d.toLowerCase().includes(t))
      .slice(0, 12).map(u => ({insert: u.u, title: u.u, sub: u.d}));
  }
  if (kind === 'cite') {
    if (state.bib && state.bib.available) {
      items = state.bib.entries.map(e => ({
        insert: e.key,
        title: e.key,
        sub: [e.authors, e.year].filter(Boolean).join(', ') +
          (e.plain ? ' — ' + e.plain.slice(0, 90) : ''),
      }));
    } else {
      // no compiled .bbl — offer the keys already cited in the document
      const used = new Set();
      for (const b of state.doc.blocks) {
        const re = /\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{([^{}]+)\}/g;
        let m;
        while ((m = re.exec(b.source))) {
          m[1].split(',').forEach(k => used.add(k.trim()));
        }
      }
      items = [...used].filter(Boolean)
        .map(k => ({insert: k, title: k, sub: 'already cited in document'}));
    }
  } else if (kind === 'graphic') {
    items = (state.graphics || []).map(f => {
      const ix = f.lastIndexOf('/');
      return {insert: f, title: f.slice(ix + 1), sub: ix > 0 ? f.slice(0, ix) : 'project root'};
    });
  } else {
    const typeNames = {math: 'equation', figure: 'figure', table: 'table'};
    const seen = new Set();
    for (const b of state.doc.blocks) {
      const re = /\\label\{([^{}]+)\}/g;
      let m;
      while ((m = re.exec(b.source))) {
        const label = m[1];
        if (seen.has(label)) continue;
        seen.add(label);
        const sub = b.type === 'section'
          ? 'section — ' + ((b.meta && b.meta.title) || '')
          : (typeNames[b.type] || b.type) + ' in ' + b.file;
        items.push({insert: label, title: label, sub});
      }
    }
  }
  return items.filter(i => i.title.toLowerCase().includes(t) ||
      i.insert.toLowerCase().includes(t)).slice(0, 12);
}

// live autocomplete popups → their textareas; a popup whose editor left the
// DOM (re-render without blur) would otherwise linger forever
const _acPops = new Map();

function closeOrphanAutocomplete() {
  for (const [pop, ta] of [..._acPops]) {
    if (!ta.isConnected) {
      pop.remove();
      _acPops.delete(pop);
    }
  }
}

// caret-anchored completion popup for a plain textarea; keyboard: ↑↓ select,
// Enter/Tab insert, Esc close — Esc does not reach other handlers while open
function attachAutocomplete(ta) {
  let pop = null, items = [], sel = 0;

  const close = () => {
    if (pop) { pop.remove(); _acPops.delete(pop); pop = null; }
  };

  const render = () => {
    pop.innerHTML = '';
    items.forEach((it, ix) => {
      const row = el('button', 'acitem' + (ix === sel ? ' sel' : ''));
      row.type = 'button';
      row.innerHTML = `<span class="actitle">${esc(it.title)}</span>` +
        (it.sub ? `<span class="acsub">${esc(it.sub)}</span>` : '');
      row.onmousedown = ev => { ev.preventDefault(); choose(ix); };
      pop.append(row);
    });
  };

  const choose = ix => {
    const it = items[ix];
    if (!it) { close(); return; }
    const pos = ta.selectionStart;
    const c = acContext(ta);
    let start;
    if (c && c.kind === 'cmd') {
      start = c.start; // replace the whole partial command incl. backslash
    } else {
      const before = ta.value.slice(0, pos);
      const brace = before.lastIndexOf('{');
      const partial = before.slice(brace + 1);
      start = brace + 1 + partial.lastIndexOf(',') + 1;
    }
    const marker = it.insert.indexOf('|');
    const text = marker >= 0 ? it.insert.replace('|', '') : it.insert;
    ta.setRangeText(text, start, pos, 'end');
    if (marker >= 0) ta.setSelectionRange(start + marker, start + marker);
    close();
    ta.dispatchEvent(new Event('input', {bubbles: true})); // refresh preview
    ta.focus();
  };

  // caret position via a mirror div with the textarea's exact typography
  const position = () => {
    const cs = getComputedStyle(ta);
    const div = document.createElement('div');
    for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight',
      'padding', 'border', 'letterSpacing', 'boxSizing', 'tabSize']) {
      div.style[p] = cs[p];
    }
    div.style.position = 'absolute';
    div.style.visibility = 'hidden';
    div.style.whiteSpace = 'pre-wrap';
    div.style.wordWrap = 'break-word';
    div.style.width = ta.clientWidth + 'px';
    document.body.append(div);
    div.textContent = ta.value.slice(0, ta.selectionStart);
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    div.append(marker);
    const taRect = ta.getBoundingClientRect();
    const mr = marker.getBoundingClientRect();
    const dr = div.getBoundingClientRect();
    let left = taRect.left + (mr.left - dr.left);
    let top = taRect.top + (mr.top - dr.top) + parseFloat(cs.lineHeight || '20');
    left = Math.min(left, window.innerWidth - 300);
    pop.style.left = (left + window.scrollX) + 'px';
    pop.style.top = (top + window.scrollY) + 'px';
    div.remove();
  };

  const update = () => {
    const c = acContext(ta);
    items = c ? acSuggestions(c.kind, c.typed) : [];
    if (!items.length) { close(); return; }
    sel = 0;
    if (!pop) {
      pop = el('div', 'acpopup');
      document.body.append(pop);
      _acPops.set(pop, ta);
    }
    render();
    position();
  };

  ta.addEventListener('input', update);
  ta.addEventListener('click', update);
  ta.addEventListener('keydown', e => {
    if (!pop) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      sel = (sel + d + items.length) % items.length;
      render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      // Ctrl/Cmd+Enter keeps its meaning (save) even with the popup open
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      choose(sel);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }, true);
  ta.addEventListener('blur', () => setTimeout(close, 150));
}

function buildEditor(b, kind, freshOpts) {
  const ed = {root: el('div', 'editor'), kind};
  const bar = el('div', 'edbar');
  const commitBtn = el('button', 'edbtn primary', '✓ Save');
  const cancelBtn = el('button', 'edbtn', 'Cancel');
  bar.append(cancelBtn, el('span', 'spacer'), commitBtn);
  ed.root.append(bar);

  const commit = async () => {
    // every editor builds its source with LF breaks (a textarea hands back
    // no other); the block gets it back in its own line endings (#25)
    const eol = blockEol(b);
    const src = reflowLongLines(taToBlock(ed.getValue(), b.source, eol), 120, eol);
    if (src === state.edit.original) { closeEditor(); return; }
    const editRef = state.edit;
    if (editRef.kind === 'math') dismissMathKeyboard(editRef.root.root);
    try {
      const res = await ppost(`/block/${editRef.id}/save`, {source: src});
      state.edit = null;
      applyDoc(res.doc);
      toast('Saved');
      checkBlocks([editRef.id]); // background re-check of the edited block
      refreshGitSoon(); // prompt green/red diff marks for the edit
    } catch (e) {
      handleOpError(e, editRef.block);
    }
  };
  const cancel = () => closeEditor();

  commitBtn.onclick = commit;
  cancelBtn.onclick = cancel;

  if (kind === 'source') {
    if (enclosingSectionIds(b.id)) {
      const secBtn = el('button', 'edbtn', 'Edit whole section');
      secBtn.title = 'Edit the full section/subsection containing this block';
      secBtn.onclick = () => expandEditorToSection(b);
      cancelBtn.after(secBtn);
    }
    bar.append(el('span', 'hint', 'Ctrl+Enter saves · Esc cancels'));
    const ta = el('textarea');
    ta.value = blockToTa(b.source);
    if (freshOpts && freshOpts.fresh) {
      // freshly inserted: show the on-disk skeleton as a greyed hint,
      // not as pre-selected text; saving empty keeps the skeleton
      ta.value = '';
      ta.placeholder = (freshOpts.ph || 'LaTeX for this block…') + '\n' + b.source;
    }
    ta.rows = Math.min(Math.max(b.source.split('\n').length + 1, 3), 24);
    ta.spellcheck = false;
    attachAutoGrow(ta); // grow with the content, capped at 35% of the screen
    attachAutocomplete(ta); // cite keys + \ref/\label targets
  attachFormatToolbar(ta); // word-style B/I/U/color popup
    attachFormatToolbar(ta); // word-style B/I/U/color popup
    ed.root.append(ta);
    const prev = el('div', 'edpreview');
    const upd = () => { prev.innerHTML = renderBlockContent({...b, source: ta.value}); };
    ta.addEventListener('input', upd);
    upd();
    ed.root.append(prev);
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
    });
    ed.getValue = () => ((freshOpts && freshOpts.fresh && !ta.value.trim())
      ? b.source : ta.value);
    ed.focus = () => ta.focus();
    return ed;
  }

  if (kind === 'math') return buildMathEditor(b, ed, bar, commit, cancel);
  if (kind === 'grid') return buildGridEditor(b, ed, bar, commit, cancel);
  return ed;
}

/* ---- math editor (MathLive visual, LaTeX source fallback) ---- */

function buildMathEditor(b, ed, bar, commit, cancel) {
  const wrap = (b.meta && b.meta.wrap) || 'dollars';
  const inner = mathBodyForEdit(b);
  const labels = [];
  // only the end is cleaned (where trailing labels lived) — the body's
  // leading indentation stays (register #28)
  const innerNoLabels = inner.replace(/\\label\{([^}]*)\}/g, (_, l) => {
    labels.push(l);
    return '';
  }).replace(/\s+$/, '');

  const hasMathLive = typeof customElements !== 'undefined' &&
    customElements.get('math-field');
  let mode = hasMathLive ? 'visual' : 'source';

  const toggle = el('button', 'edbtn', mode === 'visual' ? 'LaTeX source' : 'Visual editor');
  bar.append(el('span', 'hint', 'Ctrl+Enter saves · Esc cancels'), toggle);

  const visual = el('div');
  const srcWrap = el('div');
  let mf = null;
  let mfInit = null;

  if (hasMathLive) {
    mf = document.createElement('math-field');
    mf.value = innerNoLabels;
    mfInit = mf.value;
    visual.append(mf);
  }

  const ta = el('textarea');
  ta.value = innerNoLabels;
  ta.rows = Math.min(Math.max(innerNoLabels.split('\n').length + 1, 3), 18);
  ta.spellcheck = false;
  attachAutoGrow(ta); // grow with the content, capped at 35% of the screen
  const prev = el('div', 'edpreview');
  srcWrap.append(ta, prev);
  const updSrc = () => { prev.innerHTML = katexSpan(ta.value, true); };
  ta.addEventListener('input', updSrc);

  ed.root.append(visual, srcWrap);
  if (mode === 'source') { updSrc(); }
  else { srcWrap.classList.add('hidden'); }

  toggle.onclick = () => {
    if (mode === 'visual') {
      // untouched: the edit body with its indentation, not what MathLive
      // made of it (register #28)
      ta.value = mf.value === mfInit ? innerNoLabels : mf.value;
      mode = 'source';
      srcWrap.classList.remove('hidden');
      visual.classList.add('hidden');
      toggle.textContent = 'Visual editor';
      updSrc();
      ta.focus();
    } else {
      mf.value = ta.value;
      mfInit = mf.value;          // what the user typed is the baseline now
      mode = 'visual';
      visual.classList.remove('hidden');
      srcWrap.classList.add('hidden');
      toggle.textContent = 'LaTeX source';
    }
  };

  ed.getValue = () => {
    // an untouched visual editor commits the block's own source: what
    // MathLive serializes would rewrite it, the body's indentation gone
    // (register #28)
    if (mode === 'visual' && mf.value === mfInit) return b.source;
    const body = (mode === 'visual' ? mf.value : ta.value)
      .replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    const labelStr = labels.map(l => `\\label{${l}}`).join(' ');
    return mathWrap(wrap, body + (labelStr ? '\n' + labelStr : ''));
  };
  ed.focus = () => (mode === 'visual' && mf) ? mf.focus() : ta.focus();

  if (mf) {
    mf.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
    });
  }

  // catch the keyboard opening shortly after focus — animations and late
  // layout can lag the events, so poll briefly as a safety net
  if (window._syncKeyboardSpace) {
    let polls = 0;
    const t = setInterval(() => {
      if (!document.querySelector('.block.editing math-field') || polls++ > 8) {
        clearInterval(t);
        return;
      }
      window._syncKeyboardSpace();
    }, 100);
  }
  return ed;
}

/* ---- table grid editor ---- */

function buildGridEditor(b, ed, bar, commit, cancel) {
  const model = parseTableRich(b.source); // non-null: openEditor gates the kind
  let sel = {r: 0, c: 0};
  let pane = 'grid';

  // ---- logical column helpers (multicolumn cells span several) ----------
  const rowSpans = row => row.cells.map(c => (c.mc && c.mc.n > 1 ? c.mc.n : 1));
  const logicalCols = row => rowSpans(row).reduce((a, s) => a + s, 0);
  const ncols = () => Math.max(1, ...model.rows.map(logicalCols));
  const cellIndexForCol = (row, c) => {
    let pos = 0;
    const spans = rowSpans(row);
    for (let i = 0; i < spans.length; i++) {
      if (c < pos + spans[i]) return {i, mid: c > pos};
      pos += spans[i];
    }
    return {i: row.cells.length - 1, mid: false};
  };

  // ---- structural operations (all keep the selection sensible) ----------
  const blankCell = () => ({text: '', mc: null});
  const ops = {
    addRow: at => {
      // rules glue to the row they precede: inserting at `at` pushes
      // every boundary at or below the insert point down by one
      model.rules.forEach(rl => { if (rl.before >= at) rl.before++; });
      model.rows.splice(at, 0, {cells: Array(ncols()).fill(null).map(blankCell), spacing: ''});
      sel = {r: at, c: sel.c};
      redraw();
    },
    delRow: r => {
      if (model.rows.length <= 1) return;
      // deleting row r merges its two boundaries: rules that sat below
      // it move up with the row they precede
      model.rules.forEach(rl => {
        if (rl.before === r + 1) rl.before = r;
        else if (rl.before > r + 1) rl.before--;
      });
      model.rows.splice(r, 1);
      // rules bound past the new end clamp onto the last boundary
      model.rules.forEach(rl => { if (rl.before > model.rows.length) rl.before = model.rows.length; });
      sel = {r: Math.min(r, model.rows.length - 1), c: sel.c};
      redraw();
    },
    moveRow: (r, dir) => {
      const t = r + dir;
      if (t < 0 || t >= model.rows.length) return;
      [model.rows[r], model.rows[t]] = [model.rows[t], model.rows[r]];
      // rules attached to the moving boundary travel with the swap
      const rb = bIdx => model.rules.filter(x => x.before === bIdx);
      const lo = Math.min(r, t) + 1, hi = Math.max(r, t) + 1;
      const a = rb(lo), c2 = rb(hi);
      a.forEach(x => x.before = hi); c2.forEach(x => x.before = lo);
      sel = {r: t, c: sel.c};
      redraw();
    },
    addCol: at => {
      model.rows.forEach(row => {
        const {i, mid} = cellIndexForCol(row, at);
        if (mid) {
          if (row.cells[i].mc) row.cells[i].mc.n++;
        } else {
          row.cells.splice(i === -1 ? row.cells.length : i, 0, blankCell());
        }
      });
      sel = {r: sel.r, c: at};
      redraw();
    },
    delCol: c => {
      if (ncols() <= 1) return;
      model.rows.forEach(row => {
        const {i} = cellIndexForCol(row, c);
        const cell = row.cells[i];
        if (cell && cell.mc && cell.mc.n > 1) {
          cell.mc.n--;
          if (cell.mc.n === 1) cell.mc = null;
        } else {
          row.cells.splice(i, 1);
        }
        if (!row.cells.length) row.cells.push(blankCell());
      });
      sel = {r: sel.r, c: Math.min(c, ncols() - 1)};
      redraw();
    },
    moveCol: (c, dir) => {
      const t = c + dir;
      if (t < 0 || t >= ncols()) return;
      model.rows.forEach(row => {
        const a = cellIndexForCol(row, c);
        const bv = cellIndexForCol(row, t);
        if (a.mid || bv.mid) return; // spans crossing — leave advanced rows alone
        const [cell] = row.cells.splice(a.i, 1);
        row.cells.splice(bv.i, 0, cell);
      });
      sel = {r: sel.r, c: t};
      redraw();
    },
  };

  // ---- rules -------------------------------------------------------------
  const rulesAt = bIdx => model.rules.filter(r => r.before === bIdx);
  const defaultKind = bIdx =>
    bIdx === 0 ? 'toprule' : (bIdx === model.rows.length ? 'bottomrule' : 'midrule');
  const setRule = (bIdx, kind) => {
    model.rules = model.rules.filter(r => r.before !== bIdx);
    if (kind) model.rules.push({before: bIdx, kind, arg: ''});
  };
  // cycle the boundary below row r: none -> mid/bottomrule -> hline -> none
  const cycleRuleBelow = r => {
    const bIdx = r + 1;
    const cur = rulesAt(bIdx)[0];
    if (!cur) setRule(bIdx, defaultKind(bIdx));
    else if (cur.kind === 'midrule' || cur.kind === 'bottomrule') setRule(bIdx, 'hline');
    else setRule(bIdx, null);
    redraw();
  };
  // cycle the top rule (boundary above the first row)
  const cycleRuleTop = () => {
    const cur = rulesAt(0)[0];
    if (!cur) setRule(0, 'toprule');
    else if (cur.kind === 'toprule') setRule(0, 'hline');
    else setRule(0, null);
    redraw();
  };
  const ruleBelowLabel = r => {
    const cur = rulesAt(r + 1)[0];
    return cur ? cur.kind : 'none';
  };

  const headerOn = () =>
    rulesAt(0).some(r => r.kind === 'toprule') &&
    rulesAt(1).some(r => r.kind === 'midrule') &&
    rulesAt(model.rows.length).some(r => r.kind === 'bottomrule');
  const toggleHeader = () => {
    const strip = bIdx => {
      model.rules = model.rules.filter(r =>
        !(r.before === bIdx && ['toprule', 'midrule', 'bottomrule'].includes(r.kind)));
    };
    if (headerOn()) {
      [0, 1, model.rows.length].forEach(strip);
    } else {
      [0, 1, model.rows.length].forEach(strip);
      model.rules.push({before: 0, kind: 'toprule', arg: ''});
      model.rules.push({before: 1, kind: 'midrule', arg: ''});
      model.rules.push({before: model.rows.length, kind: 'bottomrule', arg: ''});
    }
    redraw();
  };

  // ---- panes ---------------------------------------------------------
  const gridPane = el('div', 'tgrid');
  const srcPane = el('div', 'tgridsrc hidden');
  let srcTa = null, srcPrev = null;
  ed.root.append(gridPane, srcPane);

  const tools = el('div', 'gtools');
  const mkBtn = (label, title, fn) => {
    const btn = el('button', 'edbtn', label);
    btn.title = title;
    btn.onclick = fn;
    return btn;
  };
  const headerBtn = mkBtn('▤ Header rules', 'Apply the canonical booktabs pattern: toprule above the first row, midrule below it, bottomrule at the end', toggleHeader);
  tools.append(
    headerBtn,
    mkBtn('+ Row', 'Insert a row below the selection', () => ops.addRow(sel.r + 1)),
    mkBtn('+ Col', 'Insert a column at the selection', () => ops.addCol(sel.c)),
    mkBtn('− Row', 'Delete the selected row', () => ops.delRow(sel.r)),
    mkBtn('− Col', 'Delete the selected column', () => ops.delCol(sel.c)),
  );
  if (model.advanced) {
    const adv = el('span', 'gadv', 'advanced constructs preserved');
    adv.title = 'This table contains \\multicolumn/\\multirow/\\cline/\\cmidrule. ' +
      'Cell text and layout are preserved; structural edits act best-effort.';
    tools.append(adv);
  }
  tools.append(el('span', 'hint',
    'Tab/Enter/arrows navigate · Shift+Enter newline · Ctrl+Enter saves'));
  gridPane.append(tools);

  // caption / label row
  const capRow = el('div', 'gcap');
  const capIn = el('input');
  capIn.placeholder = 'Caption';
  const capPos = el('select');
  [['below', 'below'], ['above', 'above']].forEach(([v, l]) => {
    const o = el('option', '', l);
    o.value = v;
    capPos.append(o);
  });
  const lblIn = el('input');
  lblIn.placeholder = 'label';
  capRow.append(el('span', 'gcaplbl', 'Caption'), capIn, capPos,
    el('span', 'gcaplbl', 'Label'), lblIn);
  if (model.caption) { capIn.value = model.caption.text; capPos.value = model.caption.pos; }
  if (model.label) lblIn.value = model.label;
  if (!model.wrap) {
    capIn.disabled = lblIn.disabled = capPos.disabled = true;
    capIn.title = 'captions need a table environment wrapper';
  } else {
    capIn.addEventListener('input', () => {
      if (!capIn.value.trim()) { model.caption = null; updatePreview(); return; }
      if (!model.caption) model.caption = {text: '', short: null, pos: capPos.value};
      model.caption.text = capIn.value;
      updatePreview();
    });
    capPos.addEventListener('change', () => {
      if (model.caption) { model.caption.pos = capPos.value; updatePreview(); }
    });
    lblIn.addEventListener('input', () => {
      model.label = lblIn.value.trim() || null;
      updatePreview();
    });
  }
  gridPane.append(capRow);

  // colspec / width row
  const specRow = el('div', 'gcols');
  const specIn = el('input');
  specIn.value = model.colspec;
  specIn.placeholder = 'l c r X p{3cm} …';
  specRow.append(el('span', 'gcaplbl', 'Columns'), specIn);
  if (model.widthArg !== null) {
    const wIn = el('input');
    wIn.value = model.widthArg;
    wIn.placeholder = '\\linewidth';
    specRow.append(el('span', 'gcaplbl', 'Width'), wIn);
    wIn.addEventListener('input', () => { model.widthArg = wIn.value; updatePreview(); });
  }
  specIn.addEventListener('input', () => { model.colspec = specIn.value; updatePreview(); });
  gridPane.append(specRow);

  // ---- the grid ------------------------------------------------------
  const tbl = el('table', 'gedit');
  gridPane.append(tbl);
  let cellInputs = [];

  const gutterBtn = (label, title, fn) => {
    const btn = el('button', 'tgbtn', label);
    btn.title = title;
    btn.tabIndex = -1;
    btn.onclick = e => { e.preventDefault(); e.stopPropagation(); fn(); };
    return btn;
  };

  const caretAtEdge = (ta, which) => {
    if (which === 'left') return ta.selectionStart === 0 && ta.selectionEnd === 0;
    if (which === 'right') return ta.selectionStart === ta.value.length
      && ta.selectionEnd === ta.value.length;
    if (which === 'up') return ta.value.slice(0, ta.selectionStart).indexOf('\n') < 0;
    return ta.value.slice(ta.selectionEnd).indexOf('\n') < 0; // down
  };
  const focusCell = (r, c, caretEnd = true) => {
    const row = model.rows[r];
    if (!row) return;
    // programmatic focus does not reliably fire the focus listener in
    // every embedded browser — set the selection authoritatively here
    sel = {r, c: Math.min(c, Math.max(0, logicalCols(row) - 1))};
    const {i} = cellIndexForCol(row, Math.min(c, logicalCols(row) - 1));
    const ta = cellInputs.find(x => x._r === r && x._i === i);
    if (!ta) return;
    ta.focus();
    if (caretEnd) ta.setSelectionRange(ta.value.length, ta.value.length);
    highlightSel(r, c);
  };
  const highlightSel = (r, c) => {
    tbl.querySelectorAll('.selcol,.selrow').forEach(x =>
      x.classList.remove('selcol', 'selrow'));
    const tr = tbl.querySelector(`tr[data-r="${r}"]`);
    if (tr) tr.classList.add('selrow');
    const row = model.rows[r];
    if (!row) return;
    const {i} = cellIndexForCol(row, Math.min(c, logicalCols(row) - 1));
    const td = tr && tr.querySelector(`td[data-i="${i}"]`);
    if (td) td.classList.add('selcol');
  };

  const moveSel = (dc, dr) => {
    const maxC = ncols() - 1;
    let {r, c} = sel;
    if (dc) {
      c += dc;
      if (c < 0) { c = maxC; r = Math.max(0, r - 1); }
      else if (c > maxC) { c = 0; r = Math.min(model.rows.length - 1, r + 1); }
    }
    if (dr) r = Math.max(0, Math.min(model.rows.length - 1, r + dr));
    sel = {r, c};
    focusCell(r, c);
  };


  // display-only rule rows inside the grid: full rules span all columns,
  // \cmidrule segments land on their true column ranges (editor edits
  // happen via the gutter buttons — these rows just show what is there)
  function appendGridRules(tbl, before) {
    const rs = (model.rules || []).filter(x => x.before === before);
    if (!rs.length) return;
    const trr = el('tr', 'ggrule');
    trr.append(el('td', 'grow'));
    const td = el('td');
    td.colSpan = ncols();
    const wrap = el('div', 'ggrules');
    let cursor = 1; // 1-based logical column the next segment starts at
    for (const r of rs) {
      const mm = /\{(\d+)-(\d+)\}\s*$/.exec(r.arg || '');
      const partial = (r.kind === 'cline' || r.kind === 'cmidrule') && mm;
      if (partial && +mm[1] > cursor) {
        const gap = el('span', 'ggrule-gap');
        gap.style.width = (+mm[1] - cursor) / ncols() * 100 + '%';
        wrap.append(gap);
      }
      const seg = el('span', 'ggrule-seg ggrule-' + r.kind);
      if (partial) {
        seg.style.width = (+mm[2] - +mm[1] + 1) / ncols() * 100 + '%';
        const trim = /\(([^()]*)\)/.exec(r.arg || '');
        if (trim && trim[1].includes('l')) seg.classList.add('triml');
        if (trim && trim[1].includes('r')) seg.classList.add('trimr');
        cursor = +mm[2] + 1;
      } else {
        seg.style.width = '100%';
        cursor = ncols() + 1;
      }
      wrap.append(seg);
    }
    td.append(wrap);
    trr.append(td);
    tbl.append(trr);
  }

  function redraw() {
    tbl.innerHTML = '';
    cellInputs = [];
    const maxC = ncols();

    // content-based column widths (ch hints; the browser shrinks to fit)
    const colgroup = el('colgroup');
    const gcolW = el('col');
    gcolW.style.width = '112px';
    colgroup.append(gcolW);
    for (let c = 0; c < maxC; c++) {
      let maxLen = 4;
      for (const row of model.rows) {
        const {i} = cellIndexForCol(row, Math.min(c, logicalCols(row) - 1));
        const cell = row.cells[i];
        if (cell) maxLen = Math.max(maxLen, cell.text.length);
      }
      const col = el('col');
      col.style.width = Math.min(46, maxLen + 2) + 'ch';
      colgroup.append(col);
    }

    // column gutter (header row)
    const head = el('tr');
    const corner = el('td', 'gcorner');
    const topRule = rulesAt(0)[0];
    const topBtn = gutterBtn('▬', 'Top rule: ' + (topRule ? topRule.kind : 'none') +
      ' (click cycles toprule / hline / none)', cycleRuleTop);
    if (topRule) topBtn.classList.add('onrule');
    corner.append(topBtn);
    head.append(corner);
    for (let c = 0; c < maxC; c++) {
      const td = el('td', 'gcol');
      td.append(el('span', 'gcollabel', String.fromCharCode(65 + c % 26)));
      const btns = el('span', 'tgbtns');
      btns.append(
        gutterBtn('＋', 'Insert column left', () => ops.addCol(c)),
        gutterBtn('✕', 'Delete column', () => ops.delCol(c)),
        gutterBtn('←', 'Move column left', () => ops.moveCol(c, -1)),
        gutterBtn('→', 'Move column right', () => ops.moveCol(c, 1)),
      );
      td.append(btns);
      head.append(td);
    }
    tbl.append(colgroup, head);
    appendGridRules(tbl, 0); // toprule row

    model.rows.forEach((row, r) => {
      const tr = el('tr');
      tr.dataset.r = r;
      const g = el('td', 'grow');
      g.append(el('span', 'gcollabel', String(r + 1)));
      const btns = el('span', 'tgbtns');
      const ruleBtn = gutterBtn('▬', 'Rule below this row: ' + ruleBelowLabel(r) +
        ' (click cycles rule / hline / none)', () => cycleRuleBelow(r));
      if (rulesAt(r + 1).length) ruleBtn.classList.add('onrule');
      btns.append(
        gutterBtn('＋', 'Insert row below', () => ops.addRow(r + 1)),
        gutterBtn('✕', 'Delete row', () => ops.delRow(r)),
        ruleBtn,
        gutterBtn('↑', 'Move row up', () => ops.moveRow(r, -1)),
        gutterBtn('↓', 'Move row down', () => ops.moveRow(r, 1)),
      );
      g.append(btns);
      tr.append(g);
      row.cells.forEach((cell, i) => {
        const td = el('td');
        td.dataset.i = i;
        if (cell.mc && cell.mc.n > 1) td.colSpan = cell.mc.n;
        const ta = el('textarea');
        ta.value = cell.text;
        ta.rows = 1;
        ta._r = r; ta._i = i;
        ta.addEventListener('focus', () => {
          sel = {r, c: logicalColOf(row, i)};
          highlightSel(r, sel.c);
        });
        ta.addEventListener('input', () => {
          cell.text = ta.value;
          ta.style.height = 'auto';
          ta.style.height = ta.scrollHeight + 'px';
          updatePreview();
        });
        ta.addEventListener('keydown', e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault(); commit(); return;
          }
          if (e.key === 'Tab') { e.preventDefault(); moveSel(e.shiftKey ? -1 : 1, 0); return; }
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); moveSel(0, 1); return; }
          if (e.key === 'ArrowUp' && caretAtEdge(ta, 'up')) { e.preventDefault(); moveSel(0, -1); return; }
          if (e.key === 'ArrowDown' && caretAtEdge(ta, 'down')) { e.preventDefault(); moveSel(0, 1); return; }
          if (e.key === 'ArrowLeft' && caretAtEdge(ta, 'left')) { e.preventDefault(); moveSel(-1, 0); return; }
          if (e.key === 'ArrowRight' && caretAtEdge(ta, 'right')) { e.preventDefault(); moveSel(1, 0); }
        });
        cellInputs.push(ta);
        td.append(ta);
        tr.append(td);
      });
      // pad short rows visually so the grid stays rectangular
      for (let p = logicalCols(row); p < maxC; p++) tr.append(el('td', 'gpad'));
      tbl.append(tr);
      appendGridRules(tbl, r + 1); // rules bound to this boundary
    });

    // measure after layout: the editor root attaches right after
    // buildEditor returns, so scrollHeight is 0 during the first draw
    requestAnimationFrame(() => cellInputs.forEach(t => {
      t.style.height = 'auto';
      t.style.height = t.scrollHeight + 'px';
    }));
    headerBtn.classList.toggle('toggled', headerOn());
    updatePreview();
    focusCell(sel.r, sel.c);
  }

  const logicalColOf = (row, i) => {
    let pos = 0;
    const spans = rowSpans(row);
    for (let k = 0; k < i; k++) pos += spans[k];
    return pos;
  };

  // ---- live preview ---------------------------------------------------
  const preview = el('div', 'edpreview');
  gridPane.append(preview);
  let prevTimer = null;
  function updatePreview() {
    clearTimeout(prevTimer);
    prevTimer = setTimeout(() => {
      const src = serializeTableRich(model);
      const M = parseTableRich(src);
      if (M) {
        preview.innerHTML = '<div class="tabwrap">' +
          renderRichTableHTML(M, b) + '</div>';
      } else {
        const L = parseTabularLenient(src);
        if (L) {
          preview.innerHTML = '<div class="tabwrap">' +
            renderTableHTML(L.grid) +
            (L.caption ? `<figcaption class="figcap">${renderInline(L.caption)}</figcaption>` : '') +
            '</div>';
        } else {
          preview.innerHTML = '<pre class="kerr">' + esc(src) + '</pre>';
        }
      }
    }, 120);
  }

  // ---- source pane (escape hatch) --------------------------------------
  const srcBtn = el('button', 'edbtn', 'LaTeX source');
  srcBtn.title = 'Edit the raw LaTeX of this table';
  bar.insertBefore(srcBtn, bar.firstChild);
  const buildSrcPane = () => {
    srcPane.innerHTML = '';
    srcTa = el('textarea');
    srcTa.spellcheck = false;
    srcTa.value = serializeTableRich(model);
    attachAutocomplete(srcTa);
    attachFormatToolbar(srcTa); // word-style B/I/U/color popup
    srcPrev = el('div', 'edpreview');
    const upd = () => {
      const L = parseTabularLenient(srcTa.value);
      srcPrev.innerHTML = L
        ? '<div class="tabwrap">' + renderTableHTML(L.grid) +
          (L.caption ? `<figcaption class="figcap">${renderInline(L.caption)}</figcaption>` : '') + '</div>'
        : '';
    };
    srcTa.addEventListener('input', upd);
    srcTa.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
    });
    upd();
    srcPane.append(srcTa, srcPrev);
  };
  srcBtn.onclick = () => {
    if (pane === 'grid') {
      buildSrcPane();
      pane = 'src';
      gridPane.classList.add('hidden');
      srcPane.classList.remove('hidden');
      srcBtn.textContent = 'Visual editor';
      srcTa.focus();
    } else {
      const m2 = parseTableRich(srcTa.value);
      if (!m2) {
        toast('Cannot return to the visual editor — the LaTeX no longer fits', true);
        return;
      }
      Object.assign(model, m2);
      pane = 'grid';
      srcPane.classList.add('hidden');
      gridPane.classList.remove('hidden');
      srcBtn.textContent = 'LaTeX source';
      sel = {r: 0, c: 0};
      redraw();
    }
  };

  redraw();

  ed.getValue = () => pane === 'grid' ? serializeTableRich(model) : srcTa.value;
  ed.focus = () => (pane === 'grid' ? focusCell(sel.r, sel.c) : srcTa && srcTa.focus());
  return ed;
}

/* ------------------------------------------------------------------ */
/* insert menu                                                         */
/* ------------------------------------------------------------------ */

const TEMPLATES = [
  ['Raw LaTeX', '% raw LaTeX - replace me'],
  ['Paragraph', 'New paragraph text. Edit me.'],
  ['Display equation', '\\[e^{i\\pi = -1\\]'],
  ['Itemized list', '\\begin{itemize}\n  \\item First point\n  \\item Second point\n\\end{itemize}'],
  ['Table', '\\begin{tabular}{ll}\nAlpha & Beta \\\\\nGamma & Delta\n\\end{tabular}'],
  ['Section', '\\section{New section}'],
  ['Figure', '\\begin{figure}\n  \\centering\n  \\includegraphics{|}\n  \\caption{}\n\\end{figure}'],
];

function showInsertMenu(b, ev) {
  closeInsertMenu();
  const menu = el('div');
  menu.id = 'insertmenu';
  for (const [label, tmpl] of TEMPLATES) {
    const btn = el('button', '', label);
    btn.onclick = async () => {
      closeInsertMenu();
      // '|' marks where the caret should land after insertion (stripped
      // before writing the skeleton to disk)
      const caret = tmpl.indexOf('|');
      // the template's breaks go in as the block's file writes them (#25)
      const src = toEol(caret >= 0 ? tmpl.replace('|', '') : tmpl, blockEol(b));
      try {
        const res = await ppost('/block/insert', {after: b.id, source: src});
        applyDoc(res.doc);
        if (res.new_id) {
          const nb = blockById(res.new_id);
          if (nb) {
            scrollToBlock(nb.id);
            setTimeout(() => {
              scrollToBlock(nb.id);
              // pre-filled templates (Figure) get the skeleton as real
              // text with the caret on the filename and the image list
              // already open; everything else stays placeholder-hinted
              if (caret >= 0) {
                openEditor(nb);
                const ta = $(`.block[data-id="${nb.id}"] .editor textarea`);
                if (ta) {
                  ta.setSelectionRange(caret, caret);
                  ta.dispatchEvent(new Event('input', {bubbles: true}));
                  ta.focus();
                }
              } else {
                openEditor(nb, {fresh: true,
                  ph: 'Write your ' + label.toLowerCase() + ' here…'});
              }
            }, 60);
          }
        }
        toast(label + ' inserted');
      } catch (e) { toast('Insert failed: ' + e.message, e); }
    };
    menu.append(btn);
  }
  document.body.append(menu);
  // pop up right next to the pointer
  const x = ev && ev.clientX ? ev.clientX : window.innerWidth - 200;
  const y = ev && ev.clientY ? ev.clientY : 60;
  menu.style.left = Math.min(x + 8, window.innerWidth - 190) + 'px';
  menu.style.top = Math.min(y + 6, window.innerHeight - 270) + 'px';
  setTimeout(() => document.addEventListener('click', closeInsertMenu, {once: true}), 0);
}

function closeInsertMenu() {
  const m = $('#insertmenu');
  if (m) m.remove();
}

/* ------------------------------------------------------------------ */
/* raw file editor                                                     */
/* ------------------------------------------------------------------ */

async function openRaw(path) {
  let data;
  try { data = await papi('/file?path=' + encodeURIComponent(path)); }
  catch (e) { toast('Cannot open raw: ' + e.message, e); return; }

  const overlay = el('div');
  overlay.id = 'rawoverlay';
  const wrap = el('div', 'rawwrap');
  wrap.append(el('h3', '', 'raw: ' + path));
  const ta = el('textarea');
  ta.value = data.source;
  ta.spellcheck = false;
  attachAutocomplete(ta); // cite keys + \ref/\label targets
  wrap.append(ta);
  const bar = el('div', 'edbar');
  const closeBtn = el('button', 'edbtn', 'Close');
  const saveBtn = el('button', 'edbtn primary', '✓ Save file');
  bar.append(closeBtn, el('span', 'spacer'), saveBtn);
  wrap.append(bar);
  overlay.append(wrap);
  document.body.append(overlay);

  const escClose = ev => { if (ev.key === 'Escape') close(); };
  const close = () => {
    document.removeEventListener('keydown', escClose, true);
    overlay.remove();
  };
  document.addEventListener('keydown', escClose, true);

  closeBtn.onclick = close;
  overlay.addEventListener('click', e => {
    if (e.target === overlay) close();
  });
  saveBtn.onclick = async () => {
    try {
      // the textarea hands back LF breaks; the file gets its own back
      // wherever nothing was typed (register #25)
      const eol = fileEol(path);
      const text = reflowLongLines(withOriginalEol(ta.value, data.source, eol),
        120, eol);
      if (text === data.source) { close(); return; }    // nothing to save
      const res = await papi('/file', {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path, source: text}),
      });
      close();
      applyDoc(res.doc);
      toast('Saved ' + path);
      checkDocument(); // raw edits can touch any block — full re-check
    } catch (e) { toast('Raw save failed: ' + e.message, e); }
  };
  ta.focus();
}

/* ------------------------------------------------------------------ */
/* projects: add from disk (server-side browser), switch, remove       */
/* ------------------------------------------------------------------ */

async function refreshProjects(preferId) {
  state.projects = (await api('/api/projects'))
    .sort((a, b) => b.last_accessed - a.last_accessed); // most recent first
  if (preferId && state.projects.some(p => p.id === preferId)) {
    state.project = preferId;
  } else if (!state.projects.some(p => p.id === state.project)) {
    state.project = state.projects.length ? state.projects[0].id : null;
  }
  if (state.project) { state.restorePos = true; await refreshDoc(); }
  else { state.doc = null; renderAll(); }
}

function switchProject(pid) {
  if (pid === state.project) return;
  if (state.edit) closeEditor();
  state.project = pid;
  // don't let the previous project's change set bleed into the new one
  state.git = null;
  state.gitChanged = new Set();
  state.gitShowDiff = false;
  state.gitDiff = {diffs: {}, ghosts: []};
  // proof issues are document-specific
  state.proof.issues = [];
  state.proof.checked = false;
  state.restorePos = true;
  refreshDoc().then(() => {
    // auto-check only once the new document is in state — otherwise
    // results would be mapped onto the previous project's blocks
    if (state.project === pid) loadProofConfig();
    if (state.project === pid) refreshBib();
  });
}

async function removeProject(pid) {
  const target = pid || state.project;
  if (!target) return;
  const p = state.projects.find(x => x.id === target);
  if (!confirm(`Remove project "${p ? p.name : target}" from the editor?\n(Files on disk are not touched.)`)) return;
  try {
    await api(`/api/project/${target}`, {method: 'DELETE'});
    if (state.project === target) {
      state.project = null;
      state.doc = null;
    }
    await refreshProjects();
    toast('Project removed');
  } catch (e) { toast('Remove failed: ' + e.message, e); }
}

/* ------------------------------------------------------------------ */
/* LaTeX compilation                                                   */
/* ------------------------------------------------------------------ */

async function compileProject(pid) {
  const target = pid || state.project;
  if (!target) return;
  const bar = $('#compiling');
  const pname = (state.projects.find(p => p.id === target) || {}).name || '';
  bar.innerHTML = `<span class="spin"></span> Compiling PDF — <b>${esc(pname)}</b>… ` +
    '<span class="compilinghint">large documents can take a while</span>';
  bar.classList.remove('hidden');
  try {
    const res = await post(`/api/project/${target}/compile`, {});
    if (target === state.project) {
      refreshBib(); // the .bbl just changed — resolve citations with it
    }
    if (state.desktop) {
      // native window: hand the PDF to the system viewer instead of a
      // browser tab (the window must not navigate away)
      post(`/api/project/${target}/pdf-open`, {})
        .catch(e => showCompileLog(e.message));
    } else {
      window.open(res.pdf + '?t=' + Date.now(), '_blank');
    }
    if (res.clean === false && res.log) {
      showCompileLog('The PDF was produced, but LaTeX reported problems:\n\n' + res.log);
    } else {
      toast('PDF compiled');
    }
  } catch (e) {
    showCompileLog(e.message);
  } finally {
    bar.classList.add('hidden');
  }
}

function showCompileLog(msg) {
  const old = $('#compilelog');
  if (old) old.remove();
  const overlay = el('div');
  overlay.id = 'compilelog';
  const wrap = el('div', 'rawwrap');
  wrap.append(el('h3', '', 'Compilation failed'));
  const pre = el('pre', 'compilelogpre', esc(msg));
  wrap.append(pre);
  const bar = el('div', 'edbar');
  const closeBtn = el('button', 'edbtn', 'Close');
  bar.append(el('span', 'spacer'), closeBtn);
  wrap.append(bar);
  overlay.append(wrap);
  document.body.append(overlay);
  const close = () => overlay.remove();
  closeBtn.onclick = close;
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
}

// add project via the built-in disk browser (type/paste a path or navigate)
async function addProject() {
  openBrowseModal();
}

async function addProjectFile(fullPath) {
  try {
    const proj = await post('/api/projects', {path: fullPath});
    await refreshProjects(proj.id);
    toast('Project added: ' + proj.name);
    return true;
  } catch (e) {
    toast('Cannot add project: ' + e.message, e);
    return false;
  }
}

async function openBrowseModal() {
  const modal = $('#browsemodal');
  modal.classList.remove('hidden');
  modal.innerHTML = '';
  const wrap = el('div', 'browsecolumn');
  wrap.append(el('h3', '', 'Add project — pick a main .tex file'));

  // type or paste a path: .tex file → add directly, folder → navigate there
  const pathInput = el('input', 'browsepathinput');
  pathInput.placeholder = 'Type or paste a path (…\\project\\main.tex) and press Enter';
  pathInput.spellcheck = false;
  const tryPath = async () => {
    const p = pathInput.value.trim().replace(/^"(.*)"$/, '$1');
    if (!p) return;
    try {
      const data = await api('/api/browse?path=' + encodeURIComponent(p));
      if (data.file) {
        await addProjectFile(data.file);
        close();
        return;
      }
      await load(data.path);
    } catch (e) {
      toast('Path not found: ' + p, e);
    }
  };
  pathInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); tryPath(); }
  });
  pathInput.addEventListener('paste', () => {
    // let the pasted text land, then auto-navigate/add if it's a valid path
    setTimeout(tryPath, 0);
  });
  const openBtn = el('button', 'edbtn', 'Open');
  openBtn.onclick = tryPath;

  const pathbar = el('div', 'browsepath');
  const list = el('div', 'browselist');
  const bar = el('div', 'edbar');
  const cancelBtn = el('button', 'edbtn', 'Cancel');
  bar.append(el('span', 'spacer'), cancelBtn);
  wrap.append(pathInput, openBtn, pathbar, list, bar);
  modal.append(wrap);

  const escClose = ev => { if (ev.key === 'Escape') close(); };
  const close = () => {
    document.removeEventListener('keydown', escClose, true);
    modal.classList.add('hidden');
    modal.innerHTML = '';
  };
  document.addEventListener('keydown', escClose, true);
  cancelBtn.onclick = close;
  modal.addEventListener('click', e => { if (e.target === modal) close(); });

  const load = async (path) => {
    const data = await api('/api/browse' + (path ? '?path=' + encodeURIComponent(path) : ''));
    state.browsePath = data;
    pathbar.innerHTML = '';
    if (data.roots) {
      pathbar.append(el('span', '', 'Choose a drive:'));
      const roots = el('div', 'browseroots');
      for (const r of data.roots) {
        const b = el('button', 'edbtn', esc(r));
        b.onclick = () => load(r);
        roots.append(b);
      }
      pathbar.append(roots);
      list.innerHTML = '';
      return;
    }
    pathbar.append(el('code', '', esc(data.path)));
    if (data.parent) {
      const up = el('button', 'edbtn', '⬆ up');
      up.onclick = () => load(data.parent);
      pathbar.append(up);
    }
    list.innerHTML = '';
    for (const d of data.dirs) {
      const btn = el('button', 'browseitem dir', '📁 ' + esc(d));
      btn.onclick = () => load(data.path.replace(/[\\/]+$/, '') + '\\' + d);
      list.append(btn);
    }
    if (data.tex_files.length) list.append(el('div', 'sb-head', 'LaTeX files in this folder'));
    for (const f of data.tex_files) {
      const btn = el('button', 'browseitem tex', '📄 ' + esc(f));
      btn.onclick = async () => {
        const full = data.path.replace(/[\\/]+$/, '') + '\\' + f;
        if (await addProjectFile(full)) close();
      };
      list.append(btn);
    }
    if (!data.dirs.length && !data.tex_files.length) {
      list.append(el('div', '', '— empty —'));
    }
  };
  await load(state.browsePath ? state.browsePath.path : '');
}

/* ------------------------------------------------------------------ */
/* git: status panel, block highlighting, diff-only view, commit, push */
/* ------------------------------------------------------------------ */

let gitTimer = null;
function scheduleGitRefresh(delay = 600) {
  clearTimeout(gitTimer);
  gitTimer = setTimeout(refreshGit, delay);
}

// section id → number of changed blocks in its scope (itself + content
// up to the next section of any level) — drives the outline markers
function computeSectionChanges() {
  const counts = new Map();
  if (!state.doc) return counts;
  let cur = null;
  for (const b of state.doc.blocks) {
    if (b.type === 'section') cur = b.id;
    if (cur !== null && state.gitChanged.has(b.id)) {
      counts.set(cur, (counts.get(cur) || 0) + 1);
    }
  }
  return counts;
}

function applyOutlineGitMarks() {
  if (!state.doc) return;
  const counts = computeSectionChanges();
  document.querySelectorAll('#outline .oitem').forEach(item => {
    const c = counts.get(item.dataset.block) || 0;
    item.classList.toggle('git-changed', c > 0);
    let badge = item.querySelector('.ochanges');
    if (c > 0) {
      if (badge) badge.textContent = String(c);
      else item.append(el('span', 'ochanges', String(c)));
    } else if (badge) badge.remove();
  });
}

// toggle the git-change class on the blocks already in the DOM — avoids a
// full content re-render (and scroll jump) whenever only highlighting changes
function applyGitHighlights() {
  document.querySelectorAll('#content .block').forEach(n => {
    n.classList.toggle('git-change', state.gitHl && state.gitChanged.has(n.dataset.id));
    const dd = state.gitDiff && state.gitDiff.diffs[n.dataset.id];
    n.classList.toggle('git-staged', !!(dd && dd.staged));
  });
}

// changed-block ids and word-level diffs — what the blocks render their
// git marks and stage buttons from. `voidOld` drops the previous diffs
// before asking: for an operation that invalidates them whatever the
// next answer says (commit, discard), so a failed answer cannot keep
// them on screen
async function fetchGitChanges(voidOld = false) {
  if (voidOld) state.gitDiff = {diffs: {}, ghosts: []};
  try {
    const ch = await papi('/git/changes');
    state.gitChanged = new Set(ch.ids);
  } catch (e) { /* status panel still works; highlighting stays as-is */ }
  // a failed answer is not "nothing changed" — the last known diffs stay
  // until an answer replaces them (at boot there is nothing to keep: the
  // next refresh brings the first answer)
  try { state.gitDiff = await papi('/git/blockdiffs'); }
  catch (e) { /* highlighting stays as-is */ }
  // per-block staged flags arrive as a top-level map — merge them
  // into the diff entries the stage/unstage buttons read
  const stg = state.gitDiff.staged || {};
  for (const bid of Object.keys(stg))
    if (state.gitDiff.diffs[bid]) state.gitDiff.diffs[bid].staged = stg[bid];
}

async function refreshGit() {
  if (!state.project) {
    state.git = null;
    state.gitChanged = new Set();
    renderGit();
    return;
  }
  try {
    state.git = await papi('/git/status');
    if (state.git.repo) {
      await fetchGitChanges();
    } else {
      state.gitChanged = new Set();
      state.gitDiff = {diffs: {}, ghosts: []};
    }
  } catch (e) {
    return; // git hiccups shouldn't nag on every save
  }
  applyGitHighlights();
  applyOutlineGitMarks();
  // git work in flight: status/changes are refreshed but the panel is not
  // rebuilt (it shows the busy banner) and blocks are not re-rendered
  if (state.gitBusy) return;
  // the panel is wiped and rebuilt from scratch — skip when nothing it
  // shows has changed, or a background refresh (30s ticker, save
  // triggers) replaces its buttons under the pointer and eats clicks
  const sig = JSON.stringify([state.project, state.git, state.gitHl,
    state.gitShowDiff, state.diskHl, state.pushing,
    [...state.gitSel], state.gitMsgDraft]);
  if (sig !== _gitPanelSig) renderGit();
  // inline diff marks and ghosts live in the rendered blocks — re-render
  // when the diff actually changed (not on every status refresh). The
  // blocks are not part of the panel signature, so this runs whatever
  // the panel did above: a block edited in a file that is already listed
  // as changed, a re-edit of an already-changed block and the first good
  // answer after a failed one all leave the panel as it is (register #22)
  applyGitDiffRerender();
}

let _gitSoonTimer = null;
// block edits should show their green/red diff marks promptly, not on the
// next 30s status tick — debounce a git refresh after save bursts
function refreshGitSoon(delay = 900) {
  clearTimeout(_gitSoonTimer);
  _gitSoonTimer = setTimeout(() => {
    if (state.project && state.git && state.git.repo) refreshGit();
  }, delay);
}

// re-render the blocks when the fetched diff actually changed; shared by
// the status refresh and post-commit (HEAD moved → marks must clear)
function applyGitDiffRerender() {
  const sig = state.gitChanged.size + ':' + JSON.stringify(state.gitDiff.diffs);
  if (sig !== state._gitDiffSig) {
    state._gitDiffSig = sig;
    rerenderContentPreservingScroll();
  }
}

function renderContentPreservingScroll() {
  const content = $('#content');
  const firstVisible = [...document.querySelectorAll('.block')]
    .find(n2 => n2.getBoundingClientRect().bottom > 0);
  const anchorId = firstVisible ? firstVisible.dataset.id : null;
  const prevOffset = anchorId
    ? (document.querySelector(`.block[data-id="${anchorId}"]`) || {}).offsetTop : 0;
  renderContent();
  if (anchorId) {
    const n2 = document.querySelector(`.block[data-id="${anchorId}"]`);
    if (n2) content.scrollTop += n2.offsetTop - prevOffset;
  }
}

function acknowledgeDiskChanges() {
  // clear all yellow highlights and stop re-flagging the current set
  state.diskKeys = new Set();
  state.diskAcked = true;
  renderContentPreservingScroll();
}

function toggleGitHl() {
  state.gitHl = !state.gitHl;
  localStorage.setItem('git-hl', state.gitHl ? '1' : '0');
  applyGitHighlights();
  renderGit();
  // the inline green/red marks and ghost rows live in the rendered
  // blocks - a class toggle alone cannot remove them
  rerenderContentPreservingScroll();
}

// per-project slot for the reading position taken when entering the
// diff-only view — restored when leaving it
function diffReturnKey() {
  const p = state.projects.find(x => x.id === state.project);
  return p ? 'diffrpos:' + p.main : null;
}

function saveDiffReturnPos() {
  const k = diffReturnKey();
  if (!k || !state.doc) return;
  const el = [...document.querySelectorAll('#content .block')]
    .find(n => n.getBoundingClientRect().bottom > 0);
  if (!el || !el.dataset.id) return;
  const off = Math.max(0, -el.getBoundingClientRect().top);
  try { localStorage.setItem(k, JSON.stringify({id: el.dataset.id, off})); }
  catch (e) { /* best-effort */ }
}

function restoreDiffReturnPos() {
  const k = diffReturnKey();
  if (!k) return false;
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) {}
  if (!pos || !pos.id) return false;
  const el = document.querySelector(`#content .block[data-id="${pos.id}"]`);
  if (!el) return false;
  $('#content').scrollTop += el.getBoundingClientRect().top + (pos.off || 0);
  return true;
}

function toggleDiffOnly() {
  const entering = !state.gitShowDiff;
  if (entering) saveDiffReturnPos(); // always remember where we came from
  state.gitShowDiff = entering;
  localStorage.setItem('git-show-diff', state.gitShowDiff ? '1' : '0');
  // keep the view anchored when the anchor block survives the re-render
  const content = $('#content');
  const firstVisible = [...document.querySelectorAll('.block')]
    .find(n => n.getBoundingClientRect().bottom > 0);
  const anchorId = firstVisible ? firstVisible.dataset.id : null;
  const prevOffset = anchorId
    ? (document.querySelector(`.block[data-id="${anchorId}"]`) || {}).offsetTop : 0;
  renderContent();
  renderGit();
  if (!entering) {
    // back to the full document — land at the saved pre-diff position
    if (!restoreDiffReturnPos() && anchorId) {
      const n = document.querySelector(`.block[data-id="${anchorId}"]`);
      if (n) content.scrollTop += n.offsetTop - prevOffset;
    }
  } else if (anchorId) {
    const n = document.querySelector(`.block[data-id="${anchorId}"]`);
    if (n) content.scrollTop += n.offsetTop - prevOffset;
  }
}

let _gitPanelSig = null;  // inputs renderGit was last built from

function renderGit() {
  const panel = $('#gitpanel');
  // the commit message draft lives in state (+ sessionStorage), so failed
  // commits, busy renders and even a page reload cannot lose it; only a
  // successful commit clears it
  const prevMsg = panel.querySelector('.gitmsg');
  const keep = prevMsg ? {focused: document.activeElement === prevMsg,
    s: prevMsg.selectionStart, e: prevMsg.selectionEnd} : null;
  // git work in flight: the panel renders normally (controls disabled)
  // and the spinner floats over the whole section — no layout jump
  const showBusyOverlay = () => {
    if (!state.gitBusy) return;
    ($('#gitSection') || panel).append(el('div', 'gitbusy',
      `<span class="spin"></span> Git ${state.gitBusyLabel || 'working'}…`));
  };
  panel.innerHTML = '';
  // drop any busy overlay from a previous render (it lives on the section,
  // outside the panel that innerHTML just cleared)
  const sec0 = $('#gitSection');
  if (sec0) sec0.querySelectorAll('.gitbusy').forEach(n => n.remove());
  $('#gitHead').classList.toggle('hidden', !state.project);
  if (!state.project) return;
  const g = state.git;
  if (!g) {
    panel.append(el('div', 'gitmuted', 'checking…'));
    showBusyOverlay();
    return;
  }
  if (!g.repo) {
    panel.append(el('div', 'gitmuted', 'Not a git repository.'));
    const btn = el('button', 'edbtn gitinit', 'Initialize repository');
    btn.onclick = gitInit;
    panel.append(btn);
    showBusyOverlay();
    return;
  }

  // header: branch + ahead/behind + manual refresh
  const head = el('div', 'githead');
  head.append(el('span', 'gitbranch', '⎇ ' + (g.branch || 'HEAD')));
  if (g.ahead || g.behind) {
    head.append(el('span', 'gitsync',
      (g.ahead ? `↑${g.ahead}` : '') + (g.behind ? `↓${g.behind}` : '')));
  }
  head.append(el('span', 'spacer'));
  const refresh = el('button', 'gbtn', '↻');
  refresh.title = 'Refresh git status';
  refresh.onclick = () => refreshGit();
  head.append(refresh);
  panel.append(head);

  // view toggles
  const views = el('div', 'gitviews');
  const hlBtn = el('button', 'gtoggle' + (state.gitHl ? ' on' : ''), 'Highlight changes');
  hlBtn.onclick = toggleGitHl;
  const diffBtn = el('button', 'gtoggle' + (state.gitShowDiff ? ' on' : ''), 'Only diff');
  diffBtn.onclick = toggleDiffOnly;
  const diskBtn = el('button', 'gtoggle' + (state.diskHl ? ' on' : ''), 'External changes');
  diskBtn.title = 'Yellow highlights for blocks that changed on disk outside the editor';
  diskBtn.onclick = () => {
    state.diskHl = !state.diskHl;
    localStorage.setItem('disk-hl', state.diskHl ? '1' : '0');
    renderContentPreservingScroll();
  };
  views.append(hlBtn, diffBtn, diskBtn);
  panel.append(views);

  if (g.staged.length) panel.append(gitFileGroup('Staged changes', g.staged, 'staged', state.gitBusy));
  if (g.unstaged.length) panel.append(gitFileGroup('Changes', g.unstaged, 'unstaged', state.gitBusy));
  if (g.untracked.length) panel.append(gitFileGroup('Untracked', g.untracked, 'untracked', state.gitBusy));
  if (!g.staged.length && !g.unstaged.length && !g.untracked.length) {
    panel.append(el('div', 'gitmuted', 'Working tree clean ✓'));
  }

  // batch action bar for the file selection (click a row to select)
  appendGitSelBar(panel, g);

  // commit helper (VS Code style): message box + commit/push
  const ta = el('textarea', 'gitmsg');
  ta.placeholder = 'Commit message (Ctrl+Enter to commit on all files)';
  ta.rows = 3;
  ta.value = state.gitMsgDraft;
  ta.addEventListener('input', () => {
    state.gitMsgDraft = ta.value;
    try { sessionStorage.setItem('git-msg', state.gitMsgDraft); } catch (e) {}
  });
  const bar = el('div', 'gitbar');
  const commitBtn = el('button', 'edbtn primary', '✓ Commit');
  const pushBtn = el('button', 'edbtn', '⇅ Push');
  const cpushBtn = el('button', 'edbtn', '✓⇅');
  cpushBtn.title = 'Commit and push';
  if (state.gitBusy) {
    commitBtn.disabled = true;
    pushBtn.disabled = true;
    cpushBtn.disabled = true;
  } else if (state.pushing) {
    pushBtn.disabled = true;
    cpushBtn.disabled = true;
    pushBtn.innerHTML = '<span class="spin"></span> Pushing…';
    pushBtn.title = 'Push in progress';
  } else if (!g.has_remote) {
    pushBtn.disabled = true;
    cpushBtn.disabled = true;
    pushBtn.title = 'No remote configured — add one with:\ngit remote add origin <url>';
    cpushBtn.title = 'No remote configured';
  }
  commitBtn.onclick = () => gitCommit(ta);
  pushBtn.onclick = e => gitPush(e.currentTarget);
  cpushBtn.onclick = () => gitCommit(ta, true);
  // commit-and-push sits on the far right: plain commit, plain push,
  // then the combined action
  bar.append(commitBtn, pushBtn, cpushBtn);
  panel.append(ta, bar);
  ta.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      gitCommit(ta);
    }
  });
  if (keep && keep.focused) {
    ta.focus();
    ta.setSelectionRange(keep.s, keep.e);
  }
  showBusyOverlay();
  // remember what the panel was built from — refreshGit skips the
  // rebuild when nothing in this signature changed
  _gitPanelSig = JSON.stringify([state.project, state.git, state.gitHl,
    state.gitShowDiff, state.diskHl, state.pushing,
    [...state.gitSel], state.gitMsgDraft]);
}

// ---- multi-selection of git files + batch actions ------------------------

function allGitPaths() {
  const g = state.git;
  return g ? [...g.staged, ...g.unstaged, ...g.untracked] : [];
}

function toggleGitSel(p, extend) {
  if (extend && state.gitSelLast && state.gitSelLast !== p) {
    const paths = allGitPaths();
    const a = paths.indexOf(state.gitSelLast), b = paths.indexOf(p);
    if (a >= 0 && b >= 0) {
      for (let k = Math.min(a, b); k <= Math.max(a, b); k++)
        state.gitSel.add(paths[k]);
      renderGit();
      return;
    }
  }
  if (state.gitSel.has(p)) state.gitSel.delete(p);
  else state.gitSel.add(p);
  state.gitSelLast = p;
  renderGit();
}

function appendGitSelBar(panel, g) {
  // drop selections whose file left the status (committed, deleted…)
  const known = new Set(allGitPaths());
  state.gitSel = new Set([...state.gitSel].filter(p => known.has(p)));
  if (!state.gitSel.size) return;
  const inStaged = [...state.gitSel].filter(p => g.staged.includes(p));
  const inWork = [...state.gitSel].filter(p =>
    g.unstaged.includes(p) || g.untracked.includes(p));
  const inUnstaged = [...state.gitSel].filter(p => g.unstaged.includes(p));
  const bar = el('div', 'gitselbar');
  bar.append(el('span', 'gitselcount', `${state.gitSel.size} selected`));
  const mk = (label, tip, paths, fn) => {
    const b = el('button', 'gbtn', label);
    b.title = tip;
    b.disabled = !paths.length || state.gitBusy;
    b.onclick = async () => {
      state.gitSel.clear();   // bar closes immediately; action runs on
      renderGit();            // the captured path list
      await fn(paths);
    };
    bar.append(b);
  };
  mk('＋ Stage', 'Stage the selected files', inWork,
    paths => gitPaths('stage', paths));
  mk('⇤ Unstage', 'Unstage the selected files', inStaged,
    paths => gitPaths('unstage', paths));
  mk('↩ Discard', 'Discard the selected changes (asks for confirmation)',
    inUnstaged, paths => gitDiscard(paths));
  const clear = el('button', 'gbtn', '✕');
  clear.title = 'Clear the selection';
  clear.disabled = state.gitBusy;
  clear.onclick = () => { state.gitSel.clear(); state.gitSelLast = null; renderGit(); };
  bar.append(clear);
  panel.append(bar);
}

function gitFileGroup(title, paths, kind, busy) {
  const wrap = el('div', 'gitgroup');
  const head = el('div', 'gitgrouphead');
  head.append(el('span', '', `${title} (${paths.length})`));
  const hbtns = el('span', 'ghbtns');
  const hbtn = (label, tip, fn) => {
    const b2 = el('button', 'gbtn', label);
    b2.title = tip;
    if (busy) b2.disabled = true;
    b2.onclick = e2 => { e2.stopPropagation(); fn(); };
    hbtns.append(b2);
  };
  if (kind === 'staged') {
    hbtn('⇤', 'Unstage all files', () => gitPaths('unstage', paths.slice()));
  } else if (kind === 'unstaged') {
    hbtn('⧉', 'View the combined diff of all changed files',
      () => openGitDiffAll(false));
    hbtn('✓', 'Acknowledge all external-change highlights', () => acknowledgeDiskChanges());
    hbtn('↩', 'Discard ALL changes (asks for confirmation)',
      () => gitDiscard(paths.slice()));
    hbtn('＋', 'Stage all changed files', () => gitPaths('stage', paths.slice()));
  } else if (kind === 'untracked') {
    hbtn('＋', 'Stage all untracked files', () => gitPaths('stage', paths.slice()));
  }
  head.append(hbtns);
  wrap.append(head);
  // click selects a file for batch actions (the selection bar above the
  // commit box); ctrl+click toggles, shift+click extends a range
  for (const p of paths) {
    const row = el('div', 'gitrow' +
      (state.gitSel.has(p) ? ' gitsel' : ''));
    row.onclick = ev => {
      if (ev.target.closest('button')) return;
      toggleGitSel(p, ev.shiftKey);
    };
    const name = el('span', 'gitpath', esc(p));
    name.title = p;
    row.append(name);
    const mk = (label, tip, fn) => {
      const b = el('button', 'gbtn', label);
      b.title = tip;
      if (busy) b.disabled = true;
      b.onclick = ev => { ev.stopPropagation(); fn(); };
      return b;
    };
    if (kind === 'staged') {
      row.append(mk('⧉', 'View diff', () => openGitDiff(p, true)));
      row.append(mk('−', 'Unstage', () => gitPaths('unstage', [p])));
    } else {
      row.append(mk('⧉', 'View diff', () => openGitDiff(p, false)));
      if (kind === 'unstaged') row.append(mk('↩', 'Discard changes', () => gitDiscard([p])));
      row.append(mk('+', 'Stage', () => gitPaths('stage', [p])));
    }
    wrap.append(row);
  }
  return wrap;
}

// stage/unstage exactly this block's change (index surgery server-side)
async function toggleBlockStage(b) {
  const dd = state.gitDiff && state.gitDiff.diffs[b.id];
  if (!dd) return;
  const route = dd.staged ? '/git/unstage-block' : '/git/stage-block';
  try {
    const res = await ppost(route, {message: b.id});
    dd.staged = res.staged;
    // flip this block's button(s) immediately — the authoritative
    // re-render follows once blockdiffs answers
    document.querySelectorAll(`.block[data-id="${b.id}"] button.stage-block`)
      .forEach(bt => {
        bt.classList.toggle('staged', dd.staged);
        bt.title = dd.staged ? 'Unstage this block\u2019s change'
          : 'Stage this block\u2019s change';
      });
    toast(dd.staged ? 'Block change staged' : 'Block change unstaged');
    // refresh everything the click affects, each part as soon as it
    // arrives: the sidebar groups come from the cheap status call,
    // highlights/button state from changes + blockdiffs — no waiting
    // for the periodic refresh
    papi('/git/status').then(s2 => {
      state.git = s2; renderGit();
    }).catch(() => {});
    papi('/git/changes').then(c2 => {
      state.gitChanged = new Set(c2.ids);
    }).catch(() => {});
    papi('/git/blockdiffs').then(d2 => {
      state.gitDiff = d2;
      const stg = d2.staged || {};
      for (const bid of Object.keys(stg))
        if (d2.diffs[bid]) d2.diffs[bid].staged = stg[bid];
      applyGitHighlights();
      rerenderContentPreservingScroll();
    }).catch(() => {});
  } catch (e) { toast('Block stage failed: ' + e.message, e); }
}

// the per-block stage/unstage button (only for blocks with a diff).
// DISTINCT symbols so the state is readable without hovering: '＋' means
// the change is unstaged (click stages it), '－' means staged (click
// unstages)
function stageBlockButton(b) {
  const dd = state.gitDiff && state.gitDiff.diffs[b.id];
  if (!dd || !state.git || !state.git.repo) return null;
  const wrap = el('span', 'stage-block-wrap');
  const btn = el('button', 'btools-btn stage-block' + (dd.staged ? ' staged' : ''),
    dd.staged ? '－' : '＋');
  btn.title = dd.staged ? 'Unstage this block’s change'
    : 'Stage this block’s change';
  btn.onclick = ev => { ev.stopPropagation(); toggleBlockStage(b); };
  wrap.append(btn);
  // discard: revert this block to its committed content
  const dis = el('button', 'btools-btn stage-block discard-block', '↩');
  dis.title = 'Discard this block’s change (back to the last commit)';
  dis.onclick = ev => { ev.stopPropagation(); discardBlockChange(b); };
  wrap.append(dis);
  return wrap;
}

async function discardBlockChange(b) {
  if (!confirm('Discard this block\u2019s change?\n\nIt reverts to the committed content. This cannot be undone.')) return;
  try {
    const res = await ppost('/git/discard-block', {message: b.id});
    if (res.ok === false) { toast('Nothing to discard'); }
    else {
      applyDoc(res.doc);
      toast('Block change discarded');
    }
    await refreshGit();
  } catch (e) { toast('Discard failed: ' + e.message, e); }
}

// mark git work as in-flight: renderGit disables all controls and shows
// what is running; refGits during the operation skip re-render (renderGit
// would recreate the buttons mid-operation)
function gitBusyStart(label) {
  state.gitBusy++;
  state.gitBusyLabel = label;
  renderGit();
}

function gitBusyEnd() {
  state.gitBusy = Math.max(0, state.gitBusy - 1);
  if (!state.gitBusy) { state.gitBusyLabel = ''; renderGit(); }
}

async function gitPaths(op, paths) {
  gitBusyStart(op + '…');
  try {
    const res = await ppost(`/git/${op}`, {paths});
    state.git = res.status;
    await fetchGitChanges();
    applyGitHighlights();
    applyOutlineGitMarks();
    applyGitDiffRerender(); // the blocks' own stage buttons follow the flags
  } catch (e) { toast(`Git ${op} failed: ` + e.message, e); }
    finally { gitBusyEnd(); }
}

async function gitDiscard(paths) {
  // a project inside a subdirectory of its repo may see foreign files in
  // the status (paths are repo-relative) - never offer those for discard;
  // the server enforces the same filter via its root prefix
  const pfx = (state.git && state.git.prefix) || '';
  if (pfx) paths = paths.filter(x => x.startsWith(pfx));
  const list = paths.slice(0, 8).join('\n') + (paths.length > 8 ? '\n…' : '');
  if (!confirm(`Discard ALL uncommitted changes in ${paths.length} file(s)?\n\n${list}\n\nThis cannot be undone.`)) return;
  gitBusyStart('discard…');
  try {
    const res = await ppost('/git/discard', {paths});
    state.git = res.status;
    await fetchGitChanges(true);
    applyGitHighlights();
    applyOutlineGitMarks();
    refreshDoc(); // the worktree changed underneath us
    toast(paths.length === 1 ? 'Changes discarded' : `Discarded changes in ${paths.length} files`);
  } catch (e) { toast('Discard failed: ' + e.message, e); }
    finally { gitBusyEnd(); }
}

async function gitCommit(ta, andPush = false) {
  const msg = ta.value.trim();
  if (!msg) { toast('Enter a commit message first', true); ta.focus(); return; }
  const g = state.git;
  let paths = null;
  if (g && !g.staged.length) {
    if (!g.unstaged.length && !g.untracked.length) { toast('Nothing to commit'); return; }
    if (!confirm('Nothing is staged — stage all changes and commit?')) return;
    paths = [...g.unstaged, ...g.untracked];
  }
  gitBusyStart('commit…');
  try {
    const res = await ppost('/git/commit', {message: msg, paths});
    state.git = res.status;
    ta.value = '';
    state.gitMsgDraft = ''; // only success clears the draft
    try { sessionStorage.removeItem('git-msg'); } catch (e) {}
    await fetchGitChanges(true);
    applyGitHighlights();
    applyOutlineGitMarks();
    applyGitDiffRerender(); // HEAD moved — green/red marks must clear now
    // committing from the diff-only view: its purpose is served — return
    // to the full document at the saved pre-diff reading position
    if (state.gitShowDiff) toggleDiffOnly();
    // commit+push: the push runs INSIDE the busy window so the spinner
    // covers both operations without an idle flash between them
    if (andPush) await gitPush(null);
    toast('Committed: ' + res.summary);
  } catch (e) { toast('Commit failed: ' + e.message, e); }
    finally { gitBusyEnd(); }
}

async function gitPush(btn) {
  if (!state.project || state.pushing) return;
  state.pushing = true;
  gitBusyStart('push…');
  // busy state on the clicked button; the periodic renderGit rebuilds
  // keep it via state.pushing
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> Pushing…';
    btn.title = 'Push in progress';
  }
  try {
    const res = await ppost('/git/push', {});
    state.git = res.status;
    renderGit();
    toast('Pushed to remote');
  } catch (e) {
    let msg = 'Push failed: ' + e.message;
    if (/no upstream/i.test(e.message) && state.git && state.git.branch) {
      msg += ` — run: git push -u origin ${state.git.branch}`;
    }
    toast(msg, e);
  } finally {
    state.pushing = false;
    gitBusyEnd(); // restores the enabled buttons
  }
}

async function gitInit() {
  gitBusyStart('init…');
  try {
    const res = await ppost('/git/init', {});
    state.git = res.status;
    await fetchGitChanges();
    applyGitHighlights();
    applyOutlineGitMarks();
    toast('Git repository initialized');
  } catch (e) { toast('git init failed: ' + e.message, e); }
    finally { gitBusyEnd(); }
}

// unified diff → colored lines; spans are display:block so backgrounds
// cover the full line width
function renderDiffText(text) {
  if (!text || !text.trim()) return '<span class="d-none">No differences.</span>';
  return text.split('\n').map(line => {
    const t = esc(line) || '&nbsp;';
    if (line.startsWith('@@')) return `<span class="d-hunk">${t}</span>`;
    if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="d-add">${t}</span>`;
    if (line.startsWith('-') && !line.startsWith('---')) return `<span class="d-del">${t}</span>`;
    if (line.startsWith('diff ') || line.startsWith('index ') ||
        line.startsWith('--- ') || line.startsWith('+++ ')) {
      return `<span class="d-meta">${t}</span>`;
    }
    return `<span>${t}</span>`;
  }).join('');
}

async function openGitDiffAll(staged) {
  return openGitDiffModal(staged ? 'All staged changes' : 'All changes',
    `/git/diff-all?staged=${staged ? 1 : 0}`);
}

async function openGitDiff(path, staged = false) {
  return openGitDiffModal((staged ? 'Staged changes — ' : 'Changes — ') + path,
    `/git/diff?path=${encodeURIComponent(path)}&staged=${staged ? 1 : 0}`, path);
}

// commit the COMPLETE current state of one file straight from its diff
// view: all of the file's worktree changes, nothing else
async function commitWholeFile(path) {
  const msg = (state.gitMsgDraft || '').trim();
  if (!msg) {
    toast('Enter a commit message first (Source Control panel)', true);
    return;
  }
  gitBusyStart('commit…');
  try {
    const res = await ppost('/git/commit-file', {path, message: msg});
    state.git = res.status;
    state.gitMsgDraft = '';
    try { sessionStorage.removeItem('git-msg'); } catch (e) {}
    renderGit();
    await fetchGitChanges(true);
    applyGitHighlights();
    applyOutlineGitMarks();
    applyGitDiffRerender(); // HEAD moved — green/red marks must clear now
    toast('Committed file: ' + res.summary);
    const modal = $('#gitmodal');
    modal.classList.add('hidden');
    modal.innerHTML = '';
    if (state.gitShowDiff) toggleDiffOnly();
  } catch (e) { toast('Commit failed: ' + e.message, e); }
    finally { gitBusyEnd(); }
}

async function openGitDiffModal(title, url, path) {
  const modal = $('#gitmodal');
  modal.classList.remove('hidden');
  modal.innerHTML = '';
  const wrap = el('div', 'gitdiffwrap');
  wrap.append(el('h3', '', esc(title)));
  const pre = el('pre', 'gitdiffpre', 'loading…');
  wrap.append(pre);
  const bar = el('div', 'edbar');
  if (path) {
    const cbtn = el('button', 'edbtn primary', '✓ Commit file');
    cbtn.title = 'Commit the complete current state of this file ' +
      '(all its changes, using the message from the Source Control panel)';
    cbtn.onclick = () => commitWholeFile(path);
    bar.append(cbtn);
  }
  const closeBtn = el('button', 'edbtn', 'Close');
  bar.append(el('span', 'spacer'), closeBtn);
  wrap.append(bar);
  modal.append(wrap);

  const escClose = ev => { if (ev.key === 'Escape') close(); };
  const close = () => {
    document.removeEventListener('keydown', escClose, true);
    modal.classList.add('hidden');
    modal.innerHTML = '';
  };
  document.addEventListener('keydown', escClose, true);
  closeBtn.onclick = close;
  modal.addEventListener('click', e => { if (e.target === modal) close(); });

  try {
    const res = await papi(url);
    pre.innerHTML = renderDiffText(res.text);
  } catch (e) {
    pre.textContent = 'Failed to load diff: ' + e.message;
  }
}

/* ------------------------------------------------------------------ */
/* proofreading: panel, squiggles, apply suggestion                    */
/* ------------------------------------------------------------------ */

function proofLang() {
  return localStorage.getItem('proof-lang') || 'en-US';
}

// issue text is snapshotted at check time so a stale issue (block edited
// since) can be detected before any rewrite is attempted
function pruneProofIssues(doc) {
  if (!state.proof.issues.length) return;
  const byId = new Map(doc.blocks.map(b => [b.id, b]));
  state.proof.issues = state.proof.issues.filter(i => {
    const b = byId.get(i.block_id);
    return b && b.source.slice(i.start, i.end) === i.text;
  });
}

// parsed bibliography for citation resolution — refreshed on load, project
// switch and after each compile (the .bbl changes there)
async function refreshBib() {
  if (!state.project) { state.bib = null; return; }
  try {
    const res = await papi('/bibliography');
    state.bib = res.available ? res : null;
  } catch (e) { state.bib = null; }
  if (state.doc) rerenderContentPreservingScroll();
}

async function loadProofConfig() {
  if (!state.project) { state.proof.config = null; renderProof(); return; }
  try { state.proof.config = await papi('/proof/config'); }
  catch (e) {
    state.proof.config = {engine: '?', available: false, error: e.message};
  }
  renderProof();
  // background check when the app (or a project) is opened
  if (state.proof.config.available && !state.proof.checked &&
      !state.proof.checking) {
    checkDocument();
  }
}

function renderProof() {
  const panel = $('#proofpanel');
  clearTimeout(state.proofTimer); // stop any install-state polling
  state.proofTimer = null;
  panel.innerHTML = '';
  $('#proofHead').classList.toggle('hidden', !state.project);
  if (!state.project) return;
  const p = state.proof;

  // controls: language + manual check
  const bar = el('div', 'proofbar');
  const sel = el('select', 'prooflang');
  for (const [code, label] of [['en-US', 'English'], ['de-DE', 'Deutsch']]) {
    const o = el('option', '', label);
    o.value = code;
    if (code === proofLang()) o.selected = true;
    sel.append(o);
  }
  sel.title = 'Language for the proofreading check';
  sel.onchange = () => {
    localStorage.setItem('proof-lang', sel.value);
    state.proof.issues = []; // results are language-specific
    state.proof.checked = false;
    renderProof();
    rerenderContentPreservingScroll();
  };
  const btn = el('button', 'edbtn primary proofcheck',
    p.checking ? 'checking…' : 'Check document');
  btn.disabled = p.checking;
  btn.onclick = checkDocument;
  bar.append(sel, btn);
  panel.append(bar);

  if (p.config && !p.config.available) {
    panel.append(el('div', 'pferrbox',
      esc(p.config.error || 'proofreading engine unavailable')));
  }
  appendLtDecisionBox(panel, p.config);

  if (!p.issues.length) {
    if (p.checked) panel.append(el('div', 'gitmuted', 'No issues found ✓'));
    return;
  }
  panel.append(el('div', 'gitmuted',
    `${p.issues.length} issue${p.issues.length === 1 ? '' : 's'}`));
  // rows in document order
  const order = new Map(state.doc.blocks.map((b, ix) => [b.id, ix]));
  const sorted = [...p.issues].sort((a, b) =>
    (order.get(a.block_id) ?? 1e9) - (order.get(b.block_id) ?? 1e9) ||
    a.start - b.start);
  for (const it of sorted) panel.append(proofRow(it));
}

// the LanguageTool jar (~200 MB, needs Java) is downloaded ONLY on the
// user's explicit request — this box is where that decision happens
function appendLtDecisionBox(panel, cfg) {
  const lt = cfg && cfg.lt;
  if (!lt || lt.state === 'ready') return;
  const box = el('div', 'pfdecide');
  if (lt.state === 'installing') {
    box.append(el('div', 'pfdecidehead',
      '<span class="spin"></span> Downloading LanguageTool (~200 MB, one-time)…'));
    box.append(el('div', 'pfdecidetext',
      'Full grammar checking will be available afterwards. You can keep ' +
      'editing while it downloads.'));
  } else if (lt.state === 'no-java') {
    box.append(el('div', 'pfdecidehead',
      'LanguageTool needs Java, which is not installed.'));
    box.append(el('div', 'pfdecidetext',
      'Install Java (e.g. from adoptium.net) and restart TeXperiment to ' +
      'enable full grammar checking — or use the offline spellchecker.'));
  } else {
    box.append(el('div', 'pfdecidehead',
      'Offline spellchecker active — typo checks only.'));
    box.append(el('div', 'pfdecidetext',
      'Full grammar and style checking needs the LanguageTool engine ' +
      '(~200 MB, downloaded once, needs Java).'));
    if (lt.error) box.append(el('div', 'pfdecideerr', esc(lt.error)));
    const dl = el('button', 'edbtn primary', 'Download LanguageTool');
    dl.title = 'Download the LanguageTool engine (~200 MB, one-time)';
    dl.onclick = async () => {
      dl.disabled = true;
      try {
        await ppost('/proof/install-lt', {});
      } catch (e) { toast('Download failed to start: ' + e.message, e); }
      loadProofConfig(); // re-render into the polling state
    };
    box.append(dl);
  }
  const sw = el('button', 'edbtn', 'Use offline spellchecker');
  sw.title = 'Switch to the built-in offline typo checker';
  sw.onclick = async () => {
    try {
      state.proof.config = await ppost('/proof/engine', {engine: 'spellcheck'});
      state.proof.issues = [];
      state.proof.checked = false;
      renderProof();
      toast('Offline spellchecker enabled');
    } catch (e) { toast('Switch failed: ' + e.message, e); }
  };
  box.append(sw);
  panel.append(box);
  if (lt.state === 'installing') {
    // poll until the download settles — the box then shows the outcome
    state.proofTimer = setTimeout(async () => {
      try { state.proof.config = await papi('/proof/config'); }
      catch (e) { /* keep polling on transient errors */ }
      renderProof();
    }, 2000);
  }
}

function proofRow(it) {
  const row = el('div', 'pfrow');
  row.title = it.file + ' — click to jump to the word';
  row.onclick = () => gotoIssue(it);
  const top = el('div', 'pfrowtop');
  top.append(el('span', 'pfbadge pf-' + esc(it.category || 'grammar'),
    esc(it.category || 'grammar')));
  const word = (it.text || '').replace(/\s+/g, ' ').trim();
  if (word) top.append(el('span', 'pfword', '“' + esc(word) + '”'));
  top.append(el('span', 'spacer'));
  const isMisspell = it.category === 'misspelling' || it.category === 'typo';
  if (isMisspell && it.text) {
    const dict = el('button', 'gbtn', '＋');
    dict.title = `Add “${it.text.trim()}” to the project dictionary`;
    dict.onclick = ev => { ev.stopPropagation(); addToDictionary(it); };
    top.append(dict);
  }
  const x = el('button', 'gbtn', '✕');
  x.title = 'Ignore this case for this project (persisted)';
  x.onclick = ev => {
    ev.stopPropagation();
    ignoreIssue(it);
  };
  top.append(x);
  row.append(top);
  // reason below the kind + word
  const msg = el('div', 'pfmsg', esc(it.message));
  msg.title = it.message; // full text even if the row grows tall
  row.append(msg);
  if (it.replacements && it.replacements.length) {
    const sugg = el('div', 'pfsugg');
    for (const r of it.replacements.slice(0, 4)) {
      const chip = el('button', 'pfchip', esc(r));
      chip.title = 'Replace with “' + r + '”';
      chip.onclick = ev => { ev.stopPropagation(); applyProofFix(it, r); };
      sugg.append(chip);
    }
    row.append(sugg);
  }
  return row;
}

// the rendered squiggle span of an issue (matched by flagged text)
function issueSpanEl(it) {
  const node = $(`.block[data-id="${it.block_id}"]`);
  if (!node) return null;
  const word = (it.text || '').replace(/\s+/g, ' ').trim();
  if (!word) return null;
  return [...node.querySelectorAll('.pf-err')]
    .find(s => (s.textContent || '').replace(/\s+/g, ' ').trim() === word) || null;
}

// jump to an issue: scroll only when the word is off-screen, then flash it
function gotoIssue(it) {
  const span = issueSpanEl(it);
  const target = span || $(`.block[data-id="${it.block_id}"]`);
  if (!target) return;
  const r = target.getBoundingClientRect();
  const visible = r.top >= 0 && r.bottom <= window.innerHeight;
  if (!visible) target.scrollIntoView({behavior: 'smooth', block: 'center'});
  setTimeout(() => flashIssueWord(it), visible ? 0 : 650);
}

// briefly highlight the flagged word itself, not the whole paragraph;
// falls back to the block when the word span isn't rendered (e.g. exotic
// table content that the preview reconstructs)
function flashIssueWord(it) {
  let target = issueSpanEl(it);
  if (!target) target = $(`.block[data-id="${it.block_id}"]`);
  if (!target) return;
  target.classList.remove('pf-flash');
  void target.offsetWidth; // restart the animation if it is already running
  target.classList.add('pf-flash');
  setTimeout(() => target.classList.remove('pf-flash'), 2600);
}

function dropProofIssue(issue) {
  state.proof.issues = state.proof.issues.filter(o => o !== issue);
  renderProof();
  rerenderContentPreservingScroll();
}

// run a full re-render that a background chain deferred while an editor
// was open (see rerenderContentPreservingScroll)
function flushPendingDiffRerender() {
  if (state._pendingDiffRerender) {
    state._pendingDiffRerender = false;
    rerenderContentPreservingScroll();
  }
}

function rerenderContentPreservingScroll() {
  if (state.edit || state.inlineEdit) {
    // an open editor would be torn down by a full re-render - defer
    // until it is closed (closeEditor / commitInlineEdit /
    // cancelInlineEdit flush this). Covers every background chain that
    // re-renders for marks: proof checks (the finally re-renders even
    // with zero issues), bibliography refresh, git diff marks, graphics
    // refresh — the load-time asyncs that eject an open editor and
    // silently discard typed text on slow machines (TESTING.md #14c)
    state._pendingDiffRerender = true;
    return;
  }
  const content = $('#content');
  const firstVisible = [...document.querySelectorAll('.block')]
    .find(n => n.getBoundingClientRect().bottom > 0);
  const anchorId = firstVisible ? firstVisible.dataset.id : null;
  const prevOffset = anchorId
    ? (document.querySelector(`.block[data-id="${anchorId}"]`) || {}).offsetTop : 0;
  renderContent();
  if (anchorId) {
    const n = document.querySelector(`.block[data-id="${anchorId}"]`);
    if (n) content.scrollTop += n.offsetTop - prevOffset;
  }
}

async function checkDocument() {
  if (!state.project || state.proof.checking) return;
  const pid = state.project;
  const doc = state.doc; // map onto the doc the check was started with
  if (!doc) return;
  state.proof.checking = true;
  renderProof();
  try {
    const res = await ppost('/proof/check', {lang: proofLang()});
    if (state.project !== pid) return; // switched projects mid-check
    // snapshot the flagged text so staleness can be detected later
    const byId = new Map(doc.blocks.map(b => [b.id, b]));
    for (const i of res.issues) {
      const b = byId.get(i.block_id);
      i.text = b ? b.source.slice(i.start, i.end) : '';
    }
    state.proof.issues = mergeIssues([], res.issues);
    state.proof.checked = true;
  } catch (e) {
    toast('Check failed: ' + e.message, e);
  } finally {
    state.proof.checking = false;
    renderProof();
    rerenderContentPreservingScroll();
  }
}

// re-check only the given blocks (after an edit) and merge into the results
async function checkBlocks(ids) {
  if (!state.project || !ids || !ids.length) return;
  const pid = state.project;
  const doc = state.doc;
  if (!doc) return;
  try {
    const res = await ppost('/proof/check',
      {lang: proofLang(), block_ids: ids});
    if (state.project !== pid) return; // switched projects mid-check
    const byId = new Map(doc.blocks.map(b => [b.id, b]));
    for (const i of res.issues) {
      const b = byId.get(i.block_id);
      i.text = b ? b.source.slice(i.start, i.end) : '';
    }
    const idset = new Set(ids);
    const kept = state.proof.issues.filter(i => !idset.has(i.block_id));
    state.proof.issues = mergeIssues(kept, res.issues);
    state.proof.checked = true;
    renderProof();
    rerenderContentPreservingScroll();
  } catch (e) { /* background re-check: stay quiet */ }
}

// combine issue lists and sort in document order; dictionary words and
// persisted ignored cases are already filtered server-side
function mergeIssues(base, extra) {
  const all = [...base, ...extra];
  const order = new Map(state.doc.blocks.map((b, ix) => [b.id, ix]));
  return all.sort((a, b) =>
    (order.get(a.block_id) ?? 1e9) - (order.get(b.block_id) ?? 1e9) ||
    a.start - b.start);
}

// ignore key is text-based so it survives offset shifts within a block
function ignoreKey(it) {
  return it.rule_id + '\u0000' + (it.text || '').replace(/\s+/g, ' ').trim();
}

// persist one ignored case (rule + flagged text) for this project
async function ignoreIssue(issue) {
  try {
    await ppost('/proof/ignore',
      {rule: issue.rule_id, text: (issue.text || '').trim()});
    const key = ignoreKey(issue);
    state.proof.issues = state.proof.issues.filter(i => ignoreKey(i) !== key);
    renderProof();
    rerenderContentPreservingScroll();
    toast('Case ignored for this project — it will not come back on re-checks');
  } catch (e) {
    toast('Ignore failed: ' + e.message, e);
  }
}

// persist a word for this project and drop every issue for it
async function addToDictionary(issue) {
  const word = (issue.text || '').replace(/\s+/g, ' ').trim();
  if (!word) return;
  try {
    await ppost('/proof/dictionary', {word});
    const w = word.toLowerCase();
    state.proof.issues = state.proof.issues.filter(i =>
      (i.text || '').replace(/\s+/g, ' ').trim().toLowerCase() !== w);
    renderProof();
    rerenderContentPreservingScroll();
    toast(`“${word}” added to the project dictionary`);
  } catch (e) {
    toast('Failed to add word: ' + e.message, e);
  }
}

/* ---- hover popup on squiggled words ---- */

let pfPopup = null;
let pfHideTimer = null;

function hideProofPopup() {
  clearTimeout(pfHideTimer);
  if (pfPopup) { pfPopup.remove(); pfPopup = null; }
}

function showProofPopup(span) {
  const blockEl = span.closest('.block');
  const word = (span.textContent || '').replace(/\s+/g, ' ').trim();
  if (!blockEl || !word) return;
  const issue = state.proof.issues.find(i =>
    i.block_id === blockEl.dataset.id &&
    (i.text || '').replace(/\s+/g, ' ').trim() === word);
  if (!issue) return;
  hideProofPopup();
  const pop = el('div', 'pfpopup');
  const head = el('div', 'pfpopuphead');
  head.append(el('span', 'pfbadge pf-' + esc(issue.category || 'grammar'),
    esc(issue.category || 'grammar')));
  const x = el('button', 'gbtn', '✕');
  x.title = 'Close';
  x.onclick = hideProofPopup;
  head.append(el('span', 'spacer'), x);
  pop.append(head);
  pop.append(el('div', 'pfpopupmsg', esc(issue.message)));
  if (issue.replacements && issue.replacements.length) {
    const sugg = el('div', 'pfsugg');
    for (const r of issue.replacements.slice(0, 5)) {
      const chip = el('button', 'pfchip', esc(r));
      chip.title = 'Replace with “' + r + '”';
      chip.onclick = () => { hideProofPopup(); applyProofFix(issue, r); };
      sugg.append(chip);
    }
    pop.append(sugg);
  }
  if (issue.category === 'misspelling' || issue.category === 'typo') {
    const dict = el('button', 'pfdict', `＋ Add “${word}” to dictionary`);
    dict.onclick = () => { hideProofPopup(); addToDictionary(issue); };
    pop.append(dict);
  }
  const ign = el('button', 'pfdict', '✕ Ignore this case');
  ign.title = 'Persisted for this project — re-checks will not report it again';
  ign.onclick = () => { hideProofPopup(); ignoreIssue(issue); };
  pop.append(ign);
  document.body.append(pop);
  // place below the squiggled span, clamped to the viewport
  const r = span.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = r.left + window.scrollX;
  let top = r.bottom + window.scrollY + 4;
  if (left + pw > window.scrollX + document.documentElement.clientWidth - 8) {
    left = window.scrollX + document.documentElement.clientWidth - pw - 8;
  }
  if (top + ph > window.scrollY + window.innerHeight &&
      r.top - ph > 0) {
    top = r.top + window.scrollY - ph - 4; // flip above when near the bottom
  }
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  pfPopup = pop;
}

function showCitePopup(span) {
  const keys = (span.dataset.keys || '').split(',').map(s => s.trim()).filter(Boolean);
  const bib = state.bib;
  if (!bib || !bib.available || !keys.length) return;
  const byKey = new Map(bib.entries.map(e => [e.key, e]));
  hideProofPopup();
  const pop = el('div', 'pfpopup citepopup');
  const head = el('div', 'pfpopuphead');
  head.append(el('span', 'pfbadge', 'reference' +
    (keys.length > 1 ? 's' : '')));
  head.append(el('span', 'spacer'));
  const x = el('button', 'gbtn', '✕');
  x.title = 'Close';
  x.onclick = hideProofPopup;
  head.append(x);
  pop.append(head);
  let shown = 0;
  for (const k of keys) {
    const e = byKey.get(k);
    if (!e) continue;
    shown++;
    const item = el('div', 'citeitem');
    item.append(el('div', 'citekey', bib.style === 'numeric'
      ? '[' + e.num + '] ' + esc(k) : esc(k)));
    item.append(el('div', 'citetext', esc(e.plain)));
    if (e.url && /^https?:/i.test(e.url)) {
      const link = el('a', 'citelink', 'Open paper ↗');
      link.href = e.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = e.url;
      link.onclick = ev => {
        ev.stopPropagation();
        if (state.desktop) {
          // native window: system browser, never navigate the app away
          ev.preventDefault();
          post('/open-url', {url: e.url}).catch(() => {});
        }
      };
      item.append(link);
    }
    pop.append(item);
  }
  if (!shown) return;
  document.body.append(pop);
  // same placement as the proof popup: below the span, clamped, flipped up
  const r = span.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = r.left + window.scrollX;
  let top = r.bottom + window.scrollY + 4;
  if (left + pw > window.scrollX + document.documentElement.clientWidth - 8) {
    left = window.scrollX + document.documentElement.clientWidth - pw - 8;
  }
  if (top + ph > window.scrollY + window.innerHeight && r.top - ph > 0) {
    top = r.top + window.scrollY - ph - 4;
  }
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  pfPopup = pop;
}

// block containing \label{key} (simple includes - labels are unique)
function labelBlock(key) {
  if (!state.doc) return null;
  return state.doc.blocks.find(b2 =>
    b2.source.includes('\\label{' + key + '}')) || null;
}

function initProofHover() {
  document.addEventListener('mouseover', ev => {
    const cite = ev.target.closest && ev.target.closest('.citeref');
    if (cite) {
      clearTimeout(pfHideTimer);
      showCitePopup(cite);
      return;
    }
    const span = ev.target.closest && ev.target.closest('.pf-err');
    if (span) {
      clearTimeout(pfHideTimer);
      showProofPopup(span);
    } else if (pfPopup && !(ev.target.closest && ev.target.closest('.pfpopup'))) {
      // small grace period so the short hop to the popup doesn't close it
      clearTimeout(pfHideTimer);
      pfHideTimer = setTimeout(hideProofPopup, 450);
    } else if (pfPopup) {
      clearTimeout(pfHideTimer); // pointer is on the popup
    }
  });
  document.addEventListener('click', ev => {
    const chip = ev.target.closest && ev.target.closest('.refchip');
    if (!chip) return;
    // inside the inline editor a plain click edits the command instead;
    // ctrl+click keeps the jump-to-target
    if (chip.closest('.inline-ce') && !ev.ctrlKey) {
      ev.preventDefault();
      ev.stopPropagation();
      hideProofPopup();
      return;
    }
    const blk = labelBlock(chip.dataset.label);
    if (!blk) return;
    ev.preventDefault();
    ev.stopPropagation();
    hideProofPopup();
    scrollToBlock(blk.id);
  });
  document.addEventListener('scroll', () => {
    if (pfPopup) hideProofPopup();
  }, true);
  window.addEventListener('resize', hideProofPopup);
}

async function applyProofFix(issue, replacement) {
  const b = state.doc ? state.doc.blocks.find(x => x.id === issue.block_id) : null;
  if (!b) { toast('Block no longer exists — re-check first', true); return; }
  if (b.source.slice(issue.start, issue.end) !== issue.text) {
    toast('Text changed since the check — re-check first', true);
    dropProofIssue(issue);
    return;
  }
  if (state.edit && state.edit.id === issue.block_id) closeEditor();
  const newSource = b.source.slice(0, issue.start) +
    replacement + b.source.slice(issue.end);
  try {
    const res = await ppost(`/block/${issue.block_id}/save`, {source: newSource});
    applyDoc(res.doc); // also prunes stale issues and re-renders
    toast('Suggestion applied');
    checkBlocks([issue.block_id]); // re-check the fixed block
  } catch (e) { handleOpError(e, b); }
}

/* ------------------------------------------------------------------ */
/* theme: dark default, persisted light/dark switch                    */
/* ------------------------------------------------------------------ */

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
  const btn = $('#themebtn');
  if (btn) {
    btn.textContent = t === 'dark' ? '☀' : '🌙';
    btn.title = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  }
}

/* ------------------------------------------------------------------ */
/* undo / redo of document changes (server-side snapshot history)      */
/* ------------------------------------------------------------------ */

function syncHistoryButtons() {
  const h = state.history;
  const ub = $('#undobtn'), rb = $('#redobtn');
  ub.disabled = !state.project || !h.can_undo;
  rb.disabled = !state.project || !h.can_redo;
  ub.title = h.can_undo ? `Undo ${h.undo_label || 'change'} (Ctrl+Z)`
    : 'Undo last change (Ctrl+Z)';
  rb.title = h.can_redo ? `Redo ${h.redo_label || 'change'} (Ctrl+Shift+Z or Ctrl+Y)`
    : 'Redo (Ctrl+Shift+Z or Ctrl+Y)';
}

async function refreshHistory() {
  if (!state.project) {
    state.history = {can_undo: false, can_redo: false};
  } else {
    try { state.history = await papi('/history'); }
    catch (e) { return; /* keep last known state */ }
  }
  syncHistoryButtons();
}

async function doUndo() {
  if (!state.project) return;
  try {
    const res = await ppost('/undo', {});
    state.history = res;
    syncHistoryButtons();
    if (res.noop) { toast('Nothing to undo'); return; }
    applyDoc(res.doc);
    toast('Undone: ' + res.label);
  } catch (e) { toast('Undo failed: ' + e.message, e); }
}

async function doRedo() {
  if (!state.project) return;
  try {
    const res = await ppost('/redo', {});
    state.history = res;
    syncHistoryButtons();
    if (res.noop) { toast('Nothing to redo'); return; }
    applyDoc(res.doc);
    toast('Redone: ' + res.label);
  } catch (e) { toast('Redo failed: ' + e.message, e); }
}

// Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y — but only outside text fields, where the
// browser's native text undo must keep working
document.addEventListener('keydown', ev => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
  const k = (ev.key || '').toLowerCase();
  const isUndo = k === 'z' && !ev.shiftKey;
  const isRedo = (k === 'z' && ev.shiftKey) || k === 'y';
  if (!isUndo && !isRedo) return;
  const t = ev.target;
  if (t && (t.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT', 'MATH-FIELD'].includes(t.tagName))) {
    return;
  }
  ev.preventDefault();
  isUndo ? doUndo() : doRedo();
});

/* ------------------------------------------------------------------ */
/* doc lifecycle: apply + websocket live reload                        */
/* ------------------------------------------------------------------ */

// highlight keys: project + file + source — a block stays highlighted until
// *it* is edited (its key changes), even across other saves and reloads
function blockKey(b) {
  return `${state.project}\u0000${b.file}\u0000${b.source}`;
}

// keys of blocks whose content differs from the previously known doc
function diffKeys(oldDoc, newDoc) {
  const changed = new Set();
  if (!oldDoc) return changed;
  const oldKeys = new Map();
  for (const b of oldDoc.blocks) {
    const k = b.file + '\u0000' + b.source;
    oldKeys.set(k, (oldKeys.get(k) || 0) + 1);
  }
  for (const b of newDoc.blocks) {
    const k = b.file + '\u0000' + b.source;
    const n = oldKeys.get(k) || 0;
    if (n > 0) oldKeys.set(k, n - 1);
    else changed.add(blockKey(b));
  }
  return changed;
}

function updateHighlights(doc, fromDisk) {
  const present = new Set(doc.blocks.map(blockKey));
  let keys = state.diskKeys ? [...state.diskKeys].filter(k => present.has(k)) : [];
  if (fromDisk) keys = keys.concat([...diffKeys(state.doc, doc)]);
  if (state.diskAcked) {
    // after acknowledging, keep only blocks that changed again since
    // (their keys are the ones newly added by this diff)
    keys = keys.filter(k => !state.diskAckedKeys.has(k));
  }
  state.diskKeys = new Set(keys);
  // remember which keys were acknowledged so a re-arrival of the same
  // content (e.g. a watcher bounce) stays acknowledged
  if (state.diskAcked) {
    keys.forEach(k => state.diskAckedKeys.add(k));
  }
}

// ---- reading position (per project, survives reloads) ----------------
function posKey() {
  const p = state.projects.find(x => x.id === state.project);
  // key by main-file path: project ids change across server restarts
  return p ? 'readpos:' + p.main : null;
}
function saveReadPos() {
  if (!state.doc || !state.project) return;
  const k = posKey();
  if (!k) return;
  const el = [...document.querySelectorAll('#content .block')]
    .find(n => n.getBoundingClientRect().bottom > 0);
  if (!el || !el.dataset.id) return;
  const off = Math.max(0, -el.getBoundingClientRect().top);
  try { localStorage.setItem(k, JSON.stringify({id: el.dataset.id, off})); }
  catch (e) { /* storage full/blocked — position memory is best-effort */ }
}
function restoreReadPos() {
  const k = posKey();
  if (!k) return;
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) {}
  if (!pos || !pos.id) return;
  const el = document.querySelector('#content .block[data-id="' + pos.id + '"]');
  if (!el) return; // document changed too much since the last visit
  const content = $('#content');
  content.scrollTop += el.getBoundingClientRect().top + (pos.off || 0);
}

function applyDoc(doc, fromDisk = false) {
  updateHighlights(doc, fromDisk);
  // capture tracked raw files (texts + caret) before the re-render
  const rawKeepAD = state.sbsFiles.size ? harvestRawKeep() : null;
  // same for an in-progress inline edit (rendered-column live editing)
  let inlineKeep = null;
  if (state.inlineEdit) {
    inlineKeep = {id: state.inlineEdit.id, source: state.inlineEdit.source,
      caret: ceCaretSource(state.inlineEdit)};
    state.inlineEdit = null;
  }
  // keep an open editor alive if its block still exists unchanged on disk
  let keep = null;
  if (state.edit) {
    const match = doc.blocks.find(x =>
      x.file === state.edit.block.file &&
      x.source === state.edit.original &&
      x.type === state.edit.block.type);
    if (match) keep = match;
  }
  const firstVisible = [...document.querySelectorAll('.block')]
    .find(n => n.getBoundingClientRect().bottom > 0);
  const anchorId = keep ? keep.id : (firstVisible ? firstVisible.dataset.id : null);
  const content = $('#content');
  const prevOffset = anchorId
    ? (document.querySelector(`.block[data-id="${anchorId}"]`) || {}).offsetTop
    : 0;

  state.doc = doc;
  pruneProofIssues(doc); // drop issues whose block text changed
  // a selection across a doc change can be stale — clear it (ids shift)
  state.selBlocks = [];
  state.selAnchor = null;
  renderAll();

  // tracked raw files re-register with their texts and caret restored
  if (rawKeepAD) restoreRawKeep(rawKeepAD);

  // an in-progress inline edit re-opens on its block when the block
  // itself survived (ids are stable across structure-preserving re-parses)
  if (inlineKeep) {
    const m2 = doc.blocks.find(x => x.id === inlineKeep.id);
    if (m2) {
      openInlineEdit(m2, null, inlineKeep.source, inlineKeep.caret);
    }
  }

  if (keep) {
    state.edit.id = keep.id;
    state.edit.block = keep;
    // moving the editor DOM loses focus and the text selection - capture
    // and restore them around the re-attach (watcher live reloads)
    let fsel = null;
    const prevActive = document.activeElement;
    if (prevActive && state.edit.root.root.contains(prevActive) &&
        typeof prevActive.selectionStart === 'number') {
      fsel = {el: prevActive, s: prevActive.selectionStart, e: prevActive.selectionEnd};
    }
    const node = $(`.block[data-id="${keep.id}"]`);
    if (node) {
      node.classList.add('editing');
      node.querySelector('.bcontent').replaceWith(state.edit.root.root);
    }
    if (fsel) {
      fsel.el.focus();
      fsel.el.setSelectionRange(fsel.s, fsel.e);
    }
  } else if (state.edit) {
    banner('The document changed on disk. Your open edit could not be matched ' +
      'to the new content — saving it may conflict.');
    const node = $(`.block[data-id="${state.edit.id}"]`);
    if (node) node.classList.add('stale');
  }
  if (anchorId) {
    const n = document.querySelector(`.block[data-id="${anchorId}"]`);
    if (n) content.scrollTop += n.offsetTop - prevOffset;
  }
  // saves and external reloads both change what git sees — debounce so a
  // burst of saves doesn't fire a git subprocess per keystroke
  scheduleGitRefresh();
  refreshHistory();
  if (state.restorePos) {
    state.restorePos = false;
    restoreReadPos(); // jump back to the last reading position
  } // cheap in-memory flags — keep undo/redo current
}

async function refreshDoc() {
  if (!state.project) { renderAll(); return; }
  try { applyDoc(await papi('/doc')); }
  catch (e) { toast('Cannot load document: ' + e.message, e); }
  loadGraphics();
}

// image files available for \includegraphics autocomplete (raster + pdf/eps)
async function loadGraphics() {
  if (!state.project) { state.graphics = []; return; }
  try {
    const res = await papi('/graphics');
    state.graphics = res.files || [];
  } catch (e) { state.graphics = []; }
}

// figure files changed on disk (watcher): refresh the autocomplete list,
// invalidate the resolver cache (paths may resolve differently now) and
// rerender so figures show the current files. Harvested live media is
// dropped on purpose — a same-path figure may hold new bytes, so the
// elements must remount and revalidate against the server's etags.
async function refreshGraphics() {
  state.dropLiveFigures = true;
  state.graphicCache.clear();
  state.graphicPending.clear();
  await loadGraphics();
  if (state.doc) rerenderContentPreservingScroll();
}

function discardStaleEditState() {
  // after a reconnect the in-memory doc may be stale — unsaved editor
  // text and raw-file edits belong to that stale doc and must never be
  // saved over the newer disk state (that is how edits get lost). Drop
  // them; the caller reloads the document right after.
  if (state.edit) closeEditor();
  if (state.inlineEdit) cancelInlineEdit();
  if (state.sbsFiles && state.sbsFiles.size) state.sbsFiles.clear();
  clearBlockSelection();
}

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    setConn(true);
    const firstOpen = !state._wsEverOpened;
    state._wsEverOpened = true;
    // ALWAYS pull the full state on (re)connect: the page may have sat
    // open for days while files changed behind its back (server restart,
    // external editor, git operations). Its in-memory doc can be stale —
    // saving against it overwrites newer disk content, which is how edits
    // get lost. Reload everything, every time, and drop unsaved editor
    // state that belonged to the stale document — reconnects only. On the
    // first open the document was loaded (by this very chain or moments
    // before at boot) against current disk state; a discard here would
    // only eject an editor that a slow machine opened while this late
    // handshake was still in flight
    fetch('/api/projects').then(r => r.ok ? r.json() : null).then(projects => {
      if (!Array.isArray(projects)) return;
      state.projects = projects;
      // refreshProjects re-picks the current project (ids can change
      // across a server restart) and reloads the document itself
      refreshProjects().then(() => {
        if (!firstOpen) discardStaleEditState();
        refreshGit();
        loadProofConfig();
        refreshBib();
        loadGraphics();
      }).catch(() => {});
    }).catch(() => {});
  };
  ws.onclose = () => {
    setConn(false);
    setTimeout(connectWS, 2000);
  };
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'reload' && msg.project === state.project) {
      // 'self' = the change came from an editor op (undo/redo/discard),
      // not from something editing files behind our back — don't flag
      applyDoc(msg.doc, msg.self !== true);
    }
    if (msg.type === 'bib' && msg.project === state.project) refreshBib();
    if (msg.type === 'graphics' && msg.project === state.project)
      refreshGraphics();
  };
}

function setConn(on) {
  const c = $('#conn');
  c.textContent = on ? '● live' : '○ reconnecting…';
  c.classList.toggle('conn-on', on);
  c.classList.toggle('conn-off', !on);
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

// MathLive virtual keyboard: reserve space for it and keep the equation
// in view — driven by every geometry signal MathLive offers, plus a short
// poll after editor open, so animation/late-layout can't miss it
function wireMathKeyboard() {
  if (window._kbWired || !window.mathVirtualKeyboard) return;
  window._kbWired = true;
  const keyboardHeight = () => {
    const vk = window.mathVirtualKeyboard;
    if (!vk || !vk.visible) return 0;
    if (vk.boundingRect && vk.boundingRect.height > 0) return vk.boundingRect.height;
    if (typeof vk.height === 'number' && vk.height > 0) return vk.height;
    return 0;
  };
  const syncKeyboardSpace = () => {
    const h = keyboardHeight();
    const content = $('#content');
    content.style.paddingBottom = h > 0 ? (h + 24) + 'px' : '';
    if (h > 0 && state.edit) {
      const mf = state.edit.root.root.querySelector('math-field');
      if (mf && mf.offsetParent !== null) {
        mf.scrollIntoView({block: 'center', behavior: 'smooth'});
      }
    }
  };
  ['geometrychange', 'virtual-keyboard-toggle'].forEach(evName => {
    try { window.mathVirtualKeyboard.addEventListener(evName, syncKeyboardSpace); }
    catch (e) { /* older MathLive without this event */ }
  });
  window._syncKeyboardSpace = syncKeyboardSpace;
}

// CDN math libs load async — once KaTeX arrives, math blocks rendered in
// the meantime need one re-render; MathLive's custom element upgrades itself
function watchMathLibs() {
  let katexApplied = typeof katex !== 'undefined';
  let mlWired = !!customElements.get('math-field');
  if (katexApplied && mlWired) return;
  const libWait = setInterval(() => {
    if (!katexApplied && typeof katex !== 'undefined') {
      katexApplied = true;
      if (state.doc) renderAll();
    }
    if (!mlWired && customElements.get('math-field')) {
      mlWired = true;
      wireMathKeyboard();
    }
    if (katexApplied && mlWired) clearInterval(libWait);
  }, 250);
  setTimeout(() => clearInterval(libWait), 30000);
}

// connect the live socket first — the status pill must not wait for
// project loading or math libs
connectWS();

// desktop shell? the native window never navigates away: external links
// and compiled PDFs are handed to the system instead
api('/api/env').then(env => { state.desktop = !!env.desktop; })
  .catch(() => {});
// rendered \url / \href links: in the desktop shell the system browser
// opens them (the window must not navigate); in the browser they are
// plain target=_blank anchors and need nothing
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a.rtlink');
  if (!a || !state.desktop) return;
  e.preventDefault();
  post('/open-url', {url: a.getAttribute('href')}).catch(() => {});
});

(async () => {
  try {
  $('#projadd').addEventListener('click', addProject);
  wireMathKeyboard();
  // collapsible sidebar groups (remembered across sessions)
  const setupToggle = (headId, listId, key) => {
    const head = document.getElementById(headId);
    const list = document.getElementById(listId);
    const apply = c => {
      list.classList.toggle('sb-collapsed', c);
      head.classList.toggle('collapsed', c);
    };
    apply(localStorage.getItem(key) === '1');
    head.addEventListener('click', ev => {
      // a button inside the head (e.g. ＋ add project) must not toggle
      if (ev.target.closest && ev.target.closest('button')) return;
      const c = !list.classList.contains('sb-collapsed');
      localStorage.setItem(key, c ? '1' : '0');
      apply(c);
    });
  };
  setupToggle('projHead', 'projlist', 'sb-project-collapsed');
  setupToggle('filesHead', 'filelist', 'sb-files-collapsed');
  setupToggle('outlineHead', 'outline', 'sb-outline-collapsed');
  setupToggle('gitHead', 'gitpanel', 'sb-git-collapsed');
  setupToggle('proofHead', 'proofpanel', 'sb-proof-collapsed');
  // track reading position for the outline highlight
  let scrollTimer = null;
  let posTimer = null;
  $('#content').addEventListener('scroll', () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(updateOutlineCurrent, 120);
    clearTimeout(posTimer);
    posTimer = setTimeout(saveReadPos, 800);
  });
  window.addEventListener('beforeunload', saveReadPos);
  // toolbar wiring happens BEFORE the async project load: a click during
  // startup (slow server, CI runner) must never be swallowed because the
  // listener was not attached yet
  $('#undobtn').addEventListener('click', doUndo);
  $('#redobtn').addEventListener('click', doRedo);
  $('#eolbtn').addEventListener('click', alignEol);
  $('#themebtn').addEventListener('click', () =>
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
  applyTheme(localStorage.getItem('theme') || 'dark');
  // document font size (rendered text + side-by-side raw source)
  const sizeselect = $('#sizeselect');
  const applyDocSize = () =>
    document.documentElement.style.setProperty('--doc-size', state.docSize + 'px');
  sizeselect.value = String(state.docSize);
  applyDocSize();
  sizeselect.addEventListener('change', () => {
    state.docSize = parseFloat(sizeselect.value) || 17;
    try { localStorage.setItem('doc-size', String(state.docSize)); } catch (e) {}
    applyDocSize();
  });
  const sbsbtn = $('#sbsbtn');
  sbsbtn.classList.toggle('toggled', state.sbs);
  sbsbtn.addEventListener('click', () => {
    if (state.edit) closeEditor();
    if (state.inlineEdit) commitInlineEdit();
    commitDirtyRawFiles();
    state.sbs = !state.sbs;
    try { localStorage.setItem('sbs', state.sbs ? '1' : '0'); } catch (e) {}
    sbsbtn.classList.toggle('toggled', state.sbs);
    renderContentPreservingScroll();
  });
  try {
    state.projects = await api('/api/projects');
  } catch (e) { /* server error shown via refresh */ }
  await refreshProjects();
  refreshGit();
  loadProofConfig();
  refreshBib();
  initProofHover();
  watchMathLibs();
  // keep the source-control panel current even without local edits
  setInterval(() => { if (state.project && !document.hidden) refreshGit(); }, 30000);
  // inline editing: the caret entering/leaving a command shows/hides its
  // raw source (the rest of the text stays rendered). Entering places the
  // caret directly in the command's first argument
  document.addEventListener('selectionchange', () => {
    const ref = state.inlineEdit;
    const sel = getSelection();
    if (!ref || !sel.rangeCount || !ref.ec.contains(sel.anchorNode)) return;
    // a non-collapsed selection is deliberate user intent (select-all,
    // drag-select) — the caret tracker must never rebuild under it, or
    // the rebuild destroys the selection and typed text prepends instead
    // of replacing
    if (!sel.isCollapsed) return;
    const off = ceCaretSource(ref);
    if (off === null || off === ref.lastOff) return;
    ref.lastOff = off;
    const raw = ref.ec.querySelector('.tok-raw');
    if (raw) {
      // the fragment's live text length, not dataset.s1 — the fragment
      // may have grown since the last render (accepted completion)
      const s0 = +raw.dataset.s0;
      const s1 = s0 + raw.textContent.length;
      if (off < s0 || off > s1) {
        // the caret left the raw command — render it again; a click or
        // arrow-stop on another command opens that one directly
        ref.active = null;
        ceRender(ref);
        if (!tryActivateCommandAt(ref, off)) cePlaceCaret(ref, off);
        // pin to the POST-render reality: the rebuild can shift how the
        // same caret position measures (different token metrics). Without
        // the re-read, a ±1 drift oscillates rebuild ↔ measure forever
        // (observed on headless Linux font metrics)
        ref.lastOff = ceCaretSource(ref);
      }
      return;
    }
    tryActivateCommandAt(ref, off);
  });
  // clicking outside the edited block / a raw file editor commits it —
  // independent of blur, which is not delivered reliably in every embedding
  document.addEventListener('mousedown', e => {
    const q = tableQuickRef;
    if (q && !e.target.closest('.qtab')) commitTableQuick();
    const lq = listQuickRef;
    if (lq && !e.target.closest('.list-edit')) commitListQuick();
    const ref = state.inlineEdit;
    if (ref) {
      if (e.target.closest('.acpopup')) return;
      const node = document.querySelector(`.block[data-id="${ref.id}"]`);
      if (!(node && node.contains(e.target))) commitInlineEdit();
    }
    // clicking outside a file's raw column commits that file's edits —
    // but clicks in the rendered column are left to the editor-open path
    // (committing here would rebuild the DOM mid-dblclick and eject the
    // editor that dblclick is about to open)
    const inLeft = e.target.closest && e.target.closest('.sbsl');
    if (!inLeft) for (const path of [...state.sbsFiles.keys()]) {
      const inside = e.target.closest &&
        e.target.closest(`.sbsfileseg[data-file="${CSS.escape(path)}"]`);
      if (inside) continue;
      if (rawFileText(path) === state.sbsFiles.get(path).original) {
        state.sbsFiles.delete(path);
      } else {
        commitRawFile(path);
      }
    }
  }, true);
  // clicking the page background (not a block, not UI) clears the block
  // selection; Escape does the same unless an editor/popup owns the key
  document.addEventListener('mousedown', e => {
    if (!state.selBlocks.length) return;
    if (e.target.closest('.block') || e.target.closest('#sidebar') ||
        e.target.closest('.insertline') || e.target.closest('.sbsfill') ||
        e.target.closest('.editor') ||
        e.target.closest('.inline-ce') || e.target.closest('.acpopup') ||
        e.target.closest('header') ||
        e.target.closest('button') || e.target.closest('select')) return;
    clearBlockSelection();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    // the quick table editor cancels first (no popup interplay)
    if (tableQuickRef) {
      e.preventDefault();
      e.stopPropagation();
      cancelTableQuick();
      return;
    }
    if (listQuickRef) {
      e.preventDefault();
      e.stopPropagation();
      cancelListQuick();
      return;
    }
    // the inline editor's own Escape handler runs on the editor element —
    // when focus sat anywhere else (user clicked away, never entered it)
    // this is the only path that still ends the editing. The classic
    // editor keeps its own handler; the autocomplete popup owns the key
    if (state.inlineEdit && !state.edit &&
        !document.querySelector('.acpopup')) {
      e.preventDefault();
      cancelInlineEdit();
      return;
    }
    if (!state.selBlocks.length) return;
    if (state.edit || document.querySelector('.acpopup')) return;
    clearBlockSelection();
  });
  // raster figures whose literal path 404s (file moved, graphicspath use)
  // resolve via the server and swap the src; pdf/eps figures never get a
  // doomed src (figureMediaHtml resolves first), so nothing to do here
  document.addEventListener('error', ev => {
    const img = ev.target;
    if (!(img instanceof HTMLImageElement) ||
        !img.classList.contains('figimg') || img.dataset.resolving) return;
    const orig = img.dataset.orig;
    if (!orig) return;
    img.dataset.resolving = '1';
    resolveGraphic(orig).then(rel => {
      if (rel && !/\.pdf$/i.test(rel) && !/\.eps$/i.test(rel)) {
        img.src = `/files/${state.project}/${encodeURI(rel)}`;
      }
    });
  }, true);
  syncHistoryButtons();
  } catch (err) {
    console.error('init failed:', err);
    window.__initError = String(err && err.stack || err);
  }
  // test/debug access to the multi-selection and move machinery —
  // exposed even when init fails partway, for debugging
  window.__sel = {selectBlock, moveSelectedBlocks, clearBlockSelection,
    applySelectionClasses, selBlockIds,
    renderContentPreservingScroll, state};
})();
