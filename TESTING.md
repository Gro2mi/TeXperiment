# Testing Strategy

TeXperiment edits users' `.tex` files in place. The one unforgivable failure
is corrupting a document; everything else is recoverable. This strategy ranks
test milestones by exactly that: **what must never break, tested first**.

Why this exists: of the 58 commits on `main`, ~21% are fixes, clustering in
gitops block-diff logic (word-diff offsets, end-of-block deletions,
insert-after-replace crash), editor state handling in `web/app.js`, Windows
CRLF issues, and LaTeX rendering edge cases — while the repo had **zero
tests, no CI, no linters**. This document is the plan that closes that gap
milestone by milestone.

## Ranking principle

| # | Milestone | Protects | Status |
|---|-----------|----------|--------|
| M1 | Data integrity: parser spans, `patch()`, `Store` ops round-trips | User `.tex` files — never corrupt, never lose bytes | **done** |
| M2 | gitops: pure diff logic + real-git integration | User git repos — block staging/discard must not mangle worktrees | **done** |
| M3 | Server API contract (FastAPI TestClient) | The HTTP edit loop, conflicts → 409, undo/redo over HTTP | **done** |
| M4 | Frontend pure logic (vitest + jsdom) | Rendering/editor transforms — the biggest visible breakage area | **done** |
| M5 | E2E smoke (Playwright: real server + browser) | The full stack working together per commit | **done** |
| M6 | Hygiene: linters, coverage report, cache-bust check | Slows the rot between milestones | **done** |

M0 (scaffold — pytest/vitest/CI wiring, done once) precedes all of these.

## How to run

```bash
# Python (M1–M3 suites)
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest                 # everything (warnings are errors)
python -m pytest tests/unit      # fast, pure-logic only
python -m pytest --cov=texperiment --cov-report=term-missing   # soft coverage
python -m ruff check texperiment/ tests/ conftest.py           # lint

# Web (M4 suites + assets sanity)
npm install
npm test                         # vitest run
npm run lint                     # eslint
```

CI (`.github/workflows/tests.yml`) runs the Python suite on
**windows-latest + ubuntu** and the web suite on ubuntu, on every push.
Windows is first-class on purpose: the app is developed on Windows and CRLF
bugs are a recurring theme. TeX/Java-dependent tests (M3 compile, LanguageTool)
must carry skip markers so CI stays green without those binaries.

## Conventions

- **No source changes to add tests.** Tests use the public shapes already
  there (`parse_file`, `patch`, `Store`, top-level functions in `app.js`).
- **Byte-level cases live in code, not fixture files.** CRLF and BOM cases
  are written as explicit byte/char strings in the tests — git checkout
  newline conversion would silently corrupt byte-exact fixture files.
- **`demo/` is the canonical integration fixture** — copied to `tmp_path`
  per test, never touched in place.
- **Regression-first policy:** every bug fix lands with a test that fails
  on the old code, named after the symptom (`test_regressions.py` keeps
  them, docstrings cite the fix commit).
- **Golden files** (`tests/golden/`) pin exact on-disk results of `Store`
  op sequences. Regenerate deliberately after an *intended* behavior
  change with `TEXPERIMENT_UPDATE_GOLDEN=1 python -m pytest tests/integration`,
  review the diff, and commit it together with the change.

## M1 — data integrity (done)

The parser promises: blocks carry exact `[start, end)` spans and
`source == text[start:end]`, so per-block editing is lossless. Tests pin:

- `parser.py` — span coverage (ordered, non-overlapping, in-bounds) across a
  corpus exercising every block type; comment masking (same length, escaped
  `\%`, `\\%`); nested same-name environments; `$$`/`\[..\]` math; starred
  sections; graceful handling of unbalanced environments; empty files,
  missing trailing newline, CRLF, BOM.
- `storage.py` — `patch()` exact-span, drift fallback, conflict → `None`,
  duplicate-source behavior pinned; atomic write preserves EOLs byte-exact;
  `.bak` written once per session; `last_write` marker set.
- `resolver.py` — `\input`/`\include` graph order, `.tex` suffix defaulting,
  cycles, missing files, commented inputs; encoding sniffing (utf-8, BOM,
  cp1252, latin-1); no newline translation on read.
- `bibparse.py` — entry parsing, `@string` resolution, author formatting,
  `et al.` beyond 3, url/doi display fields.
- `Store` ops (`tests/integration/test_store_ops.py`) — save / insert /
  delete / move / move-blocks / section move / save-section / raw put,
  each followed by the **re-parse invariant** (every block's `source`
  equals its on-disk slice; ids unique; unchanged blocks keep their ids).
  A fixed op sequence is pinned against `tests/golden/`; undoing the whole
  history must restore the original files byte-for-byte, redoing must
  reproduce the goldens. Conflict path: externally-drifted file → 409-style
  `ConflictError`. CRLF and BOM projects keep their encoding through edits.

## M2 — gitops (done)

Biggest historical bug cluster, and it writes to the user's repo.

- Pure (`tests/unit/test_gitops_pure.py`): `_word_diff` coordinate
  contracts (add ranges slice real words out of the current source;
  changes at end-of-block; adjacent changes grouped into one region;
  formatting-only changes are green-only; CRLF sources diff in raw
  coordinates), `_visible_tex`, `_align` (deletion/insertion/drift
  mappings), `_parse_spans`, `_splice_region`, `_norm` porcelain paths.
- Integration (`tests/integration/test_gitops_repo.py`, real git in
  `tmp_path`, local identity, `core.autocrlf=false` so blobs equal
  worktree bytes on every platform): `status` classification (clean /
  staged / unstaged / untracked, `.bak` excluded, ahead/behind against a
  bare remote, subtree scoping with prefix stripping),
  `changed_block_ids`, `block_diffs` (modified offsets,
  insert-after-replace — the 84d56e0 crash, ghosts for middle and
  end-of-file deletions — the bc5b5af flavor), and the central safety
  property: **`stage_block`/`unstage_block`/`discard_block` never touch
  the worktree** (hash-object + update-index only; `discard_block`
  returns the content the server writes). Plus `commit_file` path
  limiting, `commit(paths)`, push to a bare remote, and `discard`
  refusing foreign paths across project subdirectories. Since register
  #27 the block-granular operations also run in a repo with LF blobs
  beside CRLF files (`autocrlf_repo`, what `core.autocrlf=true` gives a
  Windows checkout): what each writes to the index and to disk, read
  back as bytes (`git_bytes` — text mode folds the CRs away).
- **Fixed during M2** (regression-first, register #1): the duplicate
  `_norm_src` in `gitops.py` shadowed the CRLF-aware definition, so a
  *clean* CRLF checkout flagged 23 of 33 demo blocks as changed vs HEAD.
  The duplicate is deleted; `test_changed_block_ids_clean_crlf_tree_is_empty`
  fails on the old code.

## M3 — server API contract (done)

`tests/integration/test_api.py` — FastAPI `TestClient` against
`create_app()` rooted in a tmp copy of `demo/` (spellcheck proof engine,
no Java). Covers:

- project lifecycle (list/add/delete, bad paths → 400) and the disk
  browser
- the full edit loop over HTTP: save/insert/delete/move/move-blocks with
  the doc returned, files verified on disk
- exception → status mapping: unknown block 404, external drift 409,
  bad direction/paths 400, unknown project 404
- sections (span get / 404 outside / save), raw file get/put + errors,
  history flags and undo/redo routes incl. the noop response
- git routes: status (`repo:false` → init → true), changes, blockdiffs
  with staged flags, the block-id-in-`message` staging contract
  (register #5, pinned), discard-block writing the file, commit message
  validation
- proofreading offline: config, check (misspelling found), dictionary,
  ignore
- bibliography: .bbl preferred (natbib labels → authoryear style, .bib
  keys ride along without numbers), .bib fallback when no .bbl
- graphics: listing, literal + extension-probed resolution, path-escape
  404s, `/files` ETag + 304 revalidation
- compile: no-toolchain 400 (monkeypatched `shutil.which`), PDF 404
  before compiling, and a real-latexmk end-to-end test that skips when
  latexmk is absent
- static frontend served with no-cache headers
- WebSocket: a `/ws` client receives the `reload` broadcast an undo
  triggers (`self: true`), and a real watcher rebuilds the doc after an
  external file append (polled through `/doc`)

Isolation conventions: `tests/integration/conftest.py` redirects
`~/.texperiment` persistence (projects.json, dictionaries.json,
proof_ignores.json) into tmp_path — the app must never touch the real
home config in tests. Shared helpers live in `tests/helpers.py` (a
`conftest` module name becomes ambiguous once subdirectory conftests
exist).

## M4 — frontend pure logic (done)

`tests/web/helpers/load-app.js` loads the real `web/app.js` into jsdom
against the real `index.html` shell (stubs: `fetch`, `WebSocket`, `katex`,
a `math-field` custom element; the script is injected as a real classic
script so top-level functions become window properties and `const state`
is reachable via `window.eval`). Four suites:

- `table.test.js` — the recent fix cluster: `tokenizeTableBody` (cells,
  seps, row ends, `\\[1ex]` spacing, escaped `\&`, rule args),
  `tableBodyToModel` (rule boundary indices, multicolumn spans, advanced
  flag), six `parseTableRich ↔ serializeTableRich` round-trips (bare,
  booktabs, wrapped captions above/below, multicolumn, tabularx), a
  cell-edit round-trip, rejection cases, and the strict
  `parseTabular` / display-only `parseTabularLenient` split.
- `render-inline.test.js` — the LaTeX→HTML engine: formatting nesting,
  footnotes, run-ins, chips (label/ref/cite/unknown command), escapes,
  comments-to-EOL, math through the KaTeX stub incl. siunitx-in-math
  expansion, proof squiggles and green/red git marks with exact
  whitespace-collapsed `data-full` behavior; brace readers
  (`readGroup(s)`, `findUnescaped`, `groupEndAt`).
- `env-text.test.js` — text environments (`flushleft` title blocks,
  `quote`, `center`, `minipage`) render their body while code/unknown
  environments keep the raw card; font declarations (`\LARGE`,
  `\bfseries`, `\centering`) scope like LaTeX groups, `\par`/`\\` break
  the line, proof/git marks survive a declaration; and the inline editor
  keeps its chip rendering and byte-exact source round-trip (editor mode).
- `siunitx.test.js` — `groupDigits`, `renderUnit`, `siUnitToMath`
  (per-exponents, prefix fusing, `{}^` anchoring), `expandSiunitxMath`
  incl. option skipping, malformed-input pass-through and no
  over-matching of longer command names.
- `misc-pure.test.js` — `figureParts`, `listItems` (incl. nested envs),
  `stripCommentDecorations`, `srcToText`, `shiftGit`/`shiftMarks`
  window-clipping, `prefixContext`/`acContext`/`acSuggestions` (cmd,
  unit, cite-from-bib, graphic), `mergeIssues` ordering.

## Warnings policy

The Python suite runs with `filterwarnings = ["error"]`
(`pyproject.toml`): any new warning fails the run. Fix the cause; for a
third-party warning we genuinely cannot fix, add a narrowly-scoped
ignore with a comment. To date none are ignored — the `on_event`
deprecation was fixed by moving `create_app` to a lifespan handler, the
starlette TestClient warning by installing `httpx2`
(requirements-dev.txt), and the `opentelemetry._logs` import
deprecation (raised by fastapi's own import since `opentelemetry-api`
1.46) by holding `opentelemetry-api<1.46` (requirements.txt; a filter
would have hidden the import while 1.46.0 still failed every request —
register #26).

## M5 — E2E smoke (done)

`npm run test:e2e` — Playwright (chromium, 1 worker, 1 retry) against the
real `python -m texperiment` server spawned on a free port with a throwaway
git-initialized copy of `demo/` (repo-local identity — the isolated HOME
has no gitconfig, so the app's own commits would fail without it) and an
isolated HOME (the spawned app never touches the real `~/.texperiment`).
51 tests in five groups:

**Core loop**: render + WS connect; raw-column edit → disk; git panel
reports the change; undo byte-for-byte; the select-all regression
(register #13); external reload over WS without page navigation; sbs
toggle.

**Editor operations**: insert via the ＋ menu (hover-revealed;
dispatchEvent — a real click opens the menu under the cursor and breaks
its own mouseup); delete via the hover toolbar with its confirm()
dialog; move ↓/↑ verified by disk order; Escape cancels the inline
editor without saving; the grid editor rewrites table cells (located by
textarea *value* — cells are set via .value and have no text nodes);
the math editor's LaTeX-source pane; autocomplete (`\se` → popup →
Enter inserts `\section{`).

**Rendering**: inline math renders through KaTeX and the figure `<img>`
decodes real bytes; the section collapse chevron hides ≥2 blocks and
restores them (collapsed blocks are display:none — assert DOM presence,
not visibility); clicking an outline entry scrolls the section into
view.

**Proof / compile / chrome / git**: proofreading end-to-end (planted
misspelling → squiggle row → chip fix rewrites the block on disk; the
proof route is NOT stubbed here — and the client doc must catch up to
the API-made edit over WS *before* checking, since flagged offsets map
onto the client doc, and the load-time auto-check must have released
its `checking` guard or the button click is swallowed); failing compile
shows the log overlay (route-stubbed 400); theme + font size persist
across reloads; git stage → unstage → commit cycle verified via
`git log`; the multi-select batch bar (`＋ Stage` — case-insensitive
hasText would also match `⇤ Unstage`); per-block stage ＋/－ toggling
verified via `git diff --cached`; the diff modal opens and closes.

**Line endings (register #25, #8)**: the CRLF smoke tests rewrite a
chapter to CRLF themselves (`withCrlfChapterOne`) and restore it — the
demo is LF on the Linux runner — and compare the file on disk byte for
byte with what was typed, in CRLF. Block ids follow the content: a test
that saves into a block looks the block up again before it goes on.

Determinism rules (each earned in CI):
- route stubs go in **before `page.goto`** — the proofreading auto-check
  fires during load and routes only intercept later requests
- `settleForEditing` (networkidle + settle beat) after goto;
  `exitSbsMode` for tests needing the rendered-only DOM (the app
  defaults to side-by-side)
- hover-revealed controls (`.btools`, `.insertbtn`, `.stage-in-block`)
  need an explicit `hover()` first; popup-under-cursor and unstable
  buttons get `dispatchEvent('click')`
- editors open via the toolbar ✎ button — synthetic dblclick is
  swallowed by the block-selection click handler (probe-verified)
- app-globals assertions use string-form `waitForFunction` (eslint
  no-undef inside evaluate callbacks)
- a retry runs in a **new worker**: `beforeAll` starts a fresh server on a
  fresh copy of the demo. A test that fails first and passes on retry has
  not been checked against what earlier tests left behind (an edited
  block stays edited) nor against a long-lived worker (MathLive not yet
  registered when an equation's editor opens) — build on the file as it
  is, and reproduce with the earlier test and `--retries=0`

The block-level editors were deliberately *not* driven by dblclick: that
exposed real client-side races (register #13/#14). The suite fails fast
(8 s bounds) and retries once; Playwright's flaky counter makes how
often the races strike visible per run.

CI runs the e2e job on ubuntu with `playwright install --with-deps
chromium`.

## M6 — hygiene (done)

- **ruff** (`pyproject.toml`, select `E4,E7,E9,F,I` — pyflakes, pycodestyle
  errors, import sorting; widen deliberately, never opportunistically).
  `python -m ruff check texperiment/ tests/ conftest.py` — clean. The
  adoption pass fixed 11 import-order/unused-import findings plus one
  loop-lambda in `proof.py` (E731 — also removed its late-binding hazard).
- **eslint** (`eslint.config.js`, flat config: recommended rules, browser
  + CDN globals for the classic script `web/app.js`, module mode for the
  tests; `no-empty` allows empty catch only). `npm run lint` — clean.
  The adoption pass removed dead code (committed `toggleDiskHl`, unused
  `SEL_CLASSES`/`cycleKind`/locals) and fixed two real bugs, see the
  register.
- **soft coverage** (`pytest-cov`, no threshold): 
  `python -m pytest --cov=texperiment --cov-report=term-missing`
- **cache-bust sanity** (`tests/web/assets.test.js`): every `?v=N`
  reference in index.html resolves to a real file, no self-hosted js/css
  is referenced unversioned, each asset referenced once.
- CI runs ruff + eslint before the test suites.

## Known fragile spots register

Things exploration found that tests should pin as they reach the
surrounding code — entries move out when fixed:

1. **Fixed in M2**: `_norm_src` was defined twice in `gitops.py`; the
   later `\r\n`-only redefinition shadowed the CRLF-aware one, so clean
   CRLF checkouts read as almost-entirely changed vs HEAD (23/33 demo
   blocks). The duplicate is deleted; pinned by
   `test_changed_block_ids_clean_crlf_tree_is_empty` and the
   `test_norm_src_*` unit tests.
2. `storage.patch()` drift fallback (`storage.py:44`) replaces the *first*
   `text.find` match — two identical block sources can patch the wrong one.
3. Watchers are never stopped on project removal (`server.py:696`) —
   observers keep running for deleted projects.
4. The watcher callback swallows all exceptions (`server.py:636`), so a
   failed rebuild leaves the UI stale until the next disk change.
5. `stage-block`/`unstage-block`/`discard-block` routes smuggle the block
   id through `GitCommitBody.message` (`server.py:819-829`).
6. LanguageTool engine failure is cached forever (`proof.py:248-253`) — no
   retry once Java appears.
7. latin-1 fallback decode never fails, so mojibake is accepted silently
   (`resolver.py:19-24`); `Store` reuses the old file's encoding for new
   content (`server.py:143-144`).
8. **Fixed** (line-endings pass, found again by the #25 work): the M1
   goldens showed a doubled lone `\r` at moved-chunk boundaries on CRLF
   files (`\r\r\n` after the multi-block move). The move ops reorder
   block sources inside the gaps between them, and a paragraph's source
   ends in the `\r` of the break after it while an equation's gap holds
   the whole break (TESTING.md #21): swapped, the paragraph brought its
   `\r` into a gap that had its own and left a lone `\n` behind.
   Measured on the demo: one move of the Euler paragraph below the
   equation left a CRLF chapter with 2 lone LF and 1 stray CR. The same
   rebuild wrote the text after the file's last block twice — the last
   gap runs to the end of the file, and `trail` said the same again:
   every move doubled that tail (chapter one's 16 trailing line breaks:
   32, 64, 128), since the first working version; the goldens had the
   doubled tails pinned — regenerated, they lose 16 and 3 trailing line
   breaks and nothing else. Fix: `Store._reordered` builds the file once
   from the gaps, and the `\r` stays with its gap. Pinned in
   `test_store_ops.py` (ten tests: length and all three kinds of break
   unchanged through block, multi-block and section moves in CRLF, LF
   and mixed files, and the exact bytes of a paragraph/equation swap both
   ways) and in the smoke test "moving a block keeps a CRLF chapter CRLF,
   and its tail".
9. **Fixed in M6**: graphic autocomplete `sub` for root-level files showed
   `'logo.sv'` instead of `'project root'` — `f.lastIndexOf('/')` is `-1`
   and `f.slice(0, -1)` chopped a character. Fixed in `acSuggestions`;
   pinned in `misc-pure.test.js`.
10. **Fixed in M6** (eslint adoption): `'\Omega'` in the AC_UNITS table
    collapsed to `Omega` in JS (unknown escape drops the backslash), so
    the ohm suggestion inserted the unit without its `\`. Fixed and
    pinned in `misc-pure.test.js`.
11. **Fixed in M6** (eslint adoption): a duplicate `gitMsgDraft` key in
    the `state` object — the later `gitMsgDraft: ''` silently overwrote
    the sessionStorage-restoring initializer, killing the "commit draft
    survives reloads" behavior. Duplicate removed.
12. **Fixed in M6** (ruff adoption): loop-lambda in
    `proof.py` LanguageToolEngine.check captured the loop variable late
    (E731/B023) — rewritten as a `def` binding `_m` eagerly.
13. **Fixed** (editor pass after M5): the inline editor's
    `selectionchange` handler rebuilt the editor DOM (`ceRender`) when
    the caret left an active raw command — destroying any non-collapsed
    selection (Ctrl+A, drag-select), so typed text *prepended* instead
    of replacing. Fix: the caret tracker now returns early while the
    selection is non-collapsed (`sel.isCollapsed` guard). Regression:
    the E2E `select-all + type` test (red at ~1-in-4 before the fix,
    10/10 green after in isolation).
14. Open (editor state): intermittent races around open editors. Diagnosed
    so far (via CPU-throttled reproduction, 6x): (a) the caret tracker's
    rebuild could destroy selections — fixed, #13; (b) Ctrl+A with the
    caret inside a raw command span selects only the span (nested
    contentEditable is the innermost editing host) — the smoke test
    clicks plain text first; (c) **load-time asyncs eject open editors**:
    the proofreading auto-check's squiggle re-render and the
    WS-onopen-triggered second doc refresh + applyDoc re-render can both
    land mid-edit on slow machines, silently discarding typed text (no
    save fires). The e2e suite stubs the proof route and waits for
    network-idle before editing (`settleForEditing`). (c) is a real
    user-facing hazard — a slow machine + fast typing loses edits the
    same way; the proper fix is an editor-aware applyDoc that preserves
    an open editor instead of re-rendering under it.
15. **Fixed** (editor pass): (c) is fixed — this was the select-all e2e
    failing only on the ubuntu runner while passing locally. Three
    ejection paths, all closed: (i) `rerenderContentPreservingScroll`
    only guarded `state.edit`, so the proof auto-check's `finally`
    re-render (which runs **even with zero issues** — the e2e proof stub
    emptied the squiggles but not the re-render), the bibliography
    refresh, the git-diff re-render and the graphics refresh all tore
    down an open inline editor mid-typing; it now defers while
    `state.inlineEdit` is open too, and `commitInlineEdit` /
    `cancelInlineEdit` flush the deferral (as `closeEditor` already did).
    (ii) `applyDoc`'s editor preservation called `cePlaceCaret` on the
    still-null `state.inlineEdit` because `openInlineEdit` queues — the
    throw was swallowed by `refreshDoc`'s try/catch into a bogus
    "Cannot load document" toast and the caret was never restored; the
    caret now travels into the queued open. (iii) the WS-onopen chain
    called `discardStaleEditState()` on the FIRST connect too — when a
    slow machine's late handshake lands mid-edit, that discard is what
    actually ejected the editor; first connects now skip it (the doc
    that chain loads is fresh), genuine reconnects keep it. Proven with
    a deterministic mid-edit repro: `refreshBib()` / `checkDocument()`
    fired while the editor held typed text ejected it pre-fix and are
    survival-tested post-fix (temporary repro, deleted after the run).
16. **Fixed** (missed-click pass): three hover/refresh behaviors that ate
    clicks — all found by driving the UI in the e2e suite, all red-tested
    first. (a) `.ptools` (project-row PDF/remove buttons) revealed with
    `display:none → inline-flex`, reflowing the row under the pointer as
    it arrived — the reveal now uses `visibility`, buttons keep their
    layout box, nothing shifts. (b) `.insertbtn` kept
    `pointer-events: none` even while visibly hovered, so hits fell
    through to the line; the visible pill now receives the click.
    (c) `refreshGit` rebuilt `#gitpanel` (full innerHTML wipe) on every
    trigger — the 30s ticker, each save, each WS-open — replacing its
    buttons under the pointer; it now compares a signature of the
    panel's inputs (`_gitPanelSig`) and skips identical rebuilds
    (explicit toggles still render, since they change the inputs).
    Regression tests: real-click insert, hover-stability + real PDF
    click, and panel node identity across an unchanged refresh (the
    poll-based first draft passed vacuously — an immediate check races
    the still-pending rebuild; it now waits out the whole fetch chain).
17. **Fixed** (title-page pass): the inline editor showed `--`/`---` as
    one typographic character inside a plain span whose text is
    otherwise the source. The read-back trusts a span's DOM text
    whenever it differs from its source slice, so one keystroke anywhere
    in the paragraph saved `–`/`—` into the `.tex` file (red in a real
    browser: typing after `2016--2025` rewrote every dash in the
    paragraph). A dash run now gets a span of its own — still plain
    text to the caret, still displayed as `–`/`—` so the click-to-caret
    mapping is unchanged — that reads back as hyphens whatever was
    typed around it. The whitespace before a dash travels with it:
    Chromium replaces a span-final space with U+00A0 when text is typed
    right before it (a first attempt without that rule saved
    `2025XY<NBSP> ---`). Pinned in `ce-source-from-dom.test.js`.
18. **Fixed** (line-endings pass): a plain span's DOM text never holds
    the source's `\r` (the HTML parser normalises CR to LF when the
    span is built), and `srcToText` only mapped `\n` — so the read-back's
    "unedited span" test failed for EVERY span of a CRLF file, and
    typing one word turned that paragraph's `\r\n` into `\n` plus a
    space after each break (red in a real browser: a 9-CRLF file came
    back with lone LFs). The fix makes the display a faithful,
    invertible image of the slice: `\r\n` displays as ONE space (an
    atomic unit — a raw `\r` inside a span's html would come back as
    `\n` through the parser), an edited span's text is mapped back onto
    its slice through a small diff (`ceUnmapText`) so line endings,
    ties and dashes survive the edit, a break typed right next to a
    break's display space replaces it instead of doubling it, and typed
    breaks follow the block's own convention (Enter and
    `reflowLongLines`). Bonus: the same mapping stops flattening the
    `\n`s of LF paragraphs on an edit. Caret placement inside a CRLF
    paragraph can land one char per preceding break off (the display is
    shorter than the source — same class as dash spans). Pinned in
    `ce-source-from-dom.test.js`; byte-level browser check on a CRLF
    file: open+Escape, typed word and typed Enter all leave the CRLF
    intact.
19. **Fixed** (title-page pass): the git-diff view showed a deleted word
    up to three times when it sat inside a brace group or a command
    argument — `{\textbf{Hello brave world}}` rendered the placeholder
    inside the `<strong>`, again after the `\textbf` token and again
    after the group (real browser, real repository: three placeholders
    per deleted word). `renderInline` renders such bodies with a nested
    call that already shows the deletions in place; the enclosing loop
    then flushed them a second time once the position had passed. The
    nested call receives exactly the deletions inside its range
    (`shiftGit`) and emits all of them (the per-token flush, the trailing
    flush, or `runGit` for a body that starts with a font declaration),
    so the enclosing loop now steps over the range a nested call showed
    itself. Unchanged on purpose: deletions in arguments that are not
    rendered nested (`\cite`, `\label`, `\url`, `\texttt`) still show
    after the token. Pinned in `render-inline.test.js`; a randomized
    differential against the previous renderer (20,000 inputs, ~29,600
    deletions, five seeds) found every deletion exactly once and no
    other difference.
20. **Fixed** (raw-column pass): the autocomplete smoke test (#14) flaked
    for a reason the load-time chains were not part of. A raw segment's
    mousedown handler puts the caret on the clicked line in the NEXT
    frame; a keystroke that lands before that frame (11 ms after the
    mousedown in a captured run) is split by the caret move — the first
    character stayed where the click was, the rest went to the line
    start. In a CRLF segment the moved caret landed between CR and LF,
    and Chromium scattered the rest of the word and turned a `\r\n` into
    `\n\n` in text that was then saved. The frame now leaves the caret
    alone once the segment received input or left the DOM. Found on the
    way — all pre-existing, fixed together because they share one cause,
    `renderContent` capturing its keep-alives AFTER its wipe, when the
    old segments were already gone and a removed focused element was no
    longer the active element: (a) unsaved raw edits did not survive a
    marks-only re-render (proof check, git marks, bibliography) — they
    were rebuilt from the saved document; (b) a focused segment that was
    not typed into yet lost the focus, and with it every keystroke typed
    next; (c) the completion popup was orphaned by a re-render; (d) a
    tracked segment was restored without `_expanded`, so the next
    mousedown into it "expanded" it again and overwrote the typed text
    with the block's original source; (e) an open inline editor was
    ejected by the unguarded re-render paths (git-panel view toggles, the
    proof-language select). The captures now run before the wipe and the
    restores after the new tree is in the document. Pinned in
    `raw-collapse.test.js` — its `activeElement` stand-in must respect
    connectivity: the first one ignored it and passed against the bug —
    and in seven smoke tests that force the re-render instead of racing
    it. `enterSbsMode` had sampled `.sbsrow` before the first render and
    toggled side-by-side off and back on (two re-renders, 3 s) in front
    of the autocomplete test; that delay was masking how often the frame
    race struck — with the helper corrected, the test failed 4 of 6 runs
    before the fix and passes 5 of 5 after it.
21. **Fixed** (raw column, CRLF files): the column rebuilds a whole file
    from the document model before it saves it (`PUT /file`), and the
    model carried only the block sources and their offsets —
    `sepAfterBlock` estimated the gap between two blocks as
    `'\n'.repeat(gap)`, and nothing said what precedes the first block or
    follows the last. Measured on the demo: (a) every line break between
    blocks lost its CR, and since the gap was counted in characters each
    CRLF came back as two LFs — `main.tex` went from 40 CRLF to 31 CRLF +
    18 lone LF, twice the blank lines; (b) everything after a file's last
    block was deleted — `chapters/ch2.tex` its final line break,
    `chapters/ch1.tex` 31 bytes of trailing blank lines; (c) anything
    before the first block would have been (the demo has none). An LF file
    lost only its tail. Fix: the server sends the real text with the
    model — `sep` per block (from its end to the next block's start, or
    the end of the file) and `lead` per file (what precedes its first
    block) — so that `lead + Σ(source + sep)` is the file byte for byte;
    the client uses both and keeps the estimate only for documents that
    come without them. The identity is now `assert_doc_consistent`'s
    (it runs after every Store op, the golden sequence included) and is
    pinned for CRLF, LF and mixed files over HTTP, an unchanged save round
    trip included. Red in a real browser: one character typed into a raw
    segment of a CRLF chapter and committed left the file equal to
    `character + file` only after the fix. The two CRLF smoke tests now
    rewrite chapter one to CRLF themselves and restore it — the demo is LF
    on the Linux runner, where the older one would have failed.
22. **Fixed** (stage-button pass): the per-block stage buttons and the
    inline git marks followed the block diff only when the git panel's
    own inputs changed as well. `refreshGit` compares a signature of what
    the panel shows (status payload, toggles, selection, draft) and
    returned early when it was unchanged — a `return` that the
    missed-click pass (#16c) placed above the older
    `applyGitDiffRerender()`, the only call that brings a changed diff to
    the rendered blocks, and the blocks are not part of that signature.
    Three ways in, all captured: (a) deterministic — a block edited in a
    file that is already listed as changed alters nothing the panel
    shows, so it never got its stage button, and a re-edit of an
    already-changed block kept its old word marks; (b) a refresh in
    flight across a document re-render — `renderAll` builds the panel
    too, so the reload that follows a save records the signature from a
    status that a refresh has just delivered while that refresh's diff
    answer is still on its way; the answer is then dropped (a real
    browser showed the rendered-diff signature still at its boot value
    two seconds after the diff had arrived); (c) a failed
    `/git/blockdiffs` answer, which the client rendered as "no block has
    a diff" and never corrected. (c) is what the smoke test "per-block
    stage buttons stage exactly one block" ran into under load: with
    every boot-time answer made to fail it fails deterministically on the
    old code and passes with the fix. Not identified: which physical
    failure produced the bad answer in the natural runs — the original
    failure was never captured (Playwright clears its artifacts on every
    run, and 23 instrumented runs on an idle machine did not fail). The
    same gate left the blocks' buttons in their old state after a file
    was staged from the panel. Fix: `applyGitDiffRerender()` runs on every
    refresh, independent of the panel signature (which keeps its purpose
    — the panel is rebuilt only when its inputs change); a failed diff
    answer keeps the last known diffs instead of wiping them; commit and
    discard drop the old diffs before asking, so a failed answer cannot
    keep committed marks on screen; `gitPaths` re-renders the blocks
    after staging. Pinned in `git-diff-rerender.test.js` (eight tests;
    six red on the old code, two pin behaviour it already had and were
    mutation-checked against the fix) and in the smoke test "per-block
    stage buttons follow a block edited in an already-changed file" (red
    on the old code in a real browser).
23. **Fixed** (found while verifying #22): the app's own save could reach
    the page as an external change. `should_process` suppresses watcher
    events for the store's own writes for 1.5 s, measured when the event
    arrives, and remembers only the last write. Two holes, both
    reproduced with the real watcher: (a) two saves in quick succession —
    the first file's event is not covered and was broadcast as a reload
    on an idle machine; (b) on a slow machine the watcher thread can get
    to the event more than 1.5 s after the write (captured in a real
    browser: a reload 2 s after an API save; deterministic in a harness
    that holds the GIL for 1.8 s after each write — 4 of 4 own writes
    fired, with 1.0 s none). A reload makes every page re-render and
    rebuild its panels — `renderAll` builds the git panel too — which
    eats a click that lands on it: the smoke test "git panel:
    discard-all, stage, unstage, commit" lost its Stage click this way
    in a slow full-suite run (panel text at the failure: no busy banner,
    the file still unstaged), and the page flags the user's own save as
    a change on disk (`applyDoc(…, fromDisk)`). Fix: `Store.rebuild()`
    returns whether the model changed and the watcher broadcasts only
    then — an event for our own write rebuilds to the model the write
    already produced, whatever the timing. Pinned in `test_store_ops.py`
    (`test_rebuild_reports_whether_the_model_changed`) and in two
    real-watcher WebSocket tests in `test_api.py`. Intended side effect:
    a `.tex` event that leaves the model unchanged (a touch, a change in
    a file outside the document) no longer reloads clients.
24. **Fixed** (found by the #21 smoke tests' setup): an external change
    that followed the app's own write to the same file closely was
    swallowed as that own write — the `.tex` watcher's `should_process`
    filter (same path, 1.5 s, measured when the event arrives). A
    formatter that runs on save or a sync client rewrites files exactly
    then: the model stayed stale and nothing reloaded it (red on the old
    code: an API save followed at once by an external rewrite of the same
    file — the doc never showed the rewrite). The filter's job — not
    reloading clients for own writes — has been done by the model
    comparison since #23, so the `.tex` watcher now takes every event and
    `on_change` alone decides; the cost is one more parse per own save.
    The `.bib` and figure watchers keep the filter (their callbacks are
    cheap refreshes). Pinned in `test_api.py`
    (`test_external_change_right_after_an_own_write_is_reloaded`).
25. **Fixed** (line-endings pass): the app made line breaks in its own
    convention instead of the file's. Enter in a raw segment inserted
    `\n`; a multi-line paste there went through the editing command,
    which turns breaks into `<div>`s the segment's `textContent` drops
    (the lines came back joined); completion templates carried `\n`;
    and every editor backed by a `<textarea>` (block, section, equation,
    grid, raw file) handed its text back with every break as LF —
    Chromium normalizes a textarea's value — so opening the raw file
    editor and clicking Save rewrote a whole CRLF file to LF without a
    keystroke, and the block editors lost the block-final `\r` besides (a
    CRLF block's source ends in a lone `\r` whose `\n` sits in the gap
    after it, #21): the textarea showed an empty last line. The table and
    list quick edits joined with `\n`, `reflowLongLines` broke long lines
    with `\n`, insert templates and the server's `op_insert` put `\n`
    into any file, and the inline editor followed the block's own
    convention only — a one-line block in a CRLF file fell through to
    LF. Measured in Chromium 159 with probes: a text node of only `\n`
    in a `white-space: normal` contenteditable is rewritten into NBSP by
    the next typed character and a `\r\n` one into a stray CR, so the
    inline editor lost every typed Enter at the next keystroke (the raw
    column, `pre-wrap`, keeps its break). Fix: a convention layer on the
    client (`eolOf`, `toEol`, `fileEol`, `blockEol`) — a new break takes
    the convention of the edited text, else its file's, else the
    document's, else LF — and every producer goes through it; textareas
    give their text back through `withOriginalEol` (a line alignment:
    the lines still there keep their own ending, new ones get the
    file's; above four million cells the alignment is skipped and every
    line gets the file's convention) with the block-final `\r` stripped
    while editing and put back on commit; the inline editor carries a
    typed break as U+2028 (`CE_BREAK`) until the read-back writes it as
    the block does — in whatever node it sits, a raw span included: the
    first version translated plain spans only and wrote the carrier
    itself into the file, which the completion smoke test caught — and
    flattens a pasted break to the space it displays as; `op_insert`
    takes the file's convention for the blank line and the new block and
    completes the reference block's lone `\r`. An untouched file is
    byte-identical through every editor, and a consistent file stays
    consistent through every edit. Pinned in
    `tests/web/line-endings.test.js` (39 tests, 36 red on the old client),
    `tests/web/ce-source-from-dom.test.js` (four of 30),
    `test_store_ops.py` (`test_op_insert_takes_the_files_line_endings`,
    red for a CRLF file) and nine smoke tests, red on the old code in a
    real browser. Not changed: a file that is already mixed stays as it is
    — new breaks in it take the majority convention — the app does not
    rewrite what the user did not edit. Whole files can be aligned on
    request: the toolbar's align-line-endings command (register #30) turns
    every break of every document file into the file's own convention.
26. **Fixed** (CI run #24 on `e34a44c`, 2026-12-04): three of the four
    jobs failed on a dependency released that day, without a change in
    this repository. CI installs `requirements.txt` unpinned on every
    run while a development machine keeps its older site-packages, so
    the same commits were green locally (fastapi 0.162.0,
    `opentelemetry-api` 1.45.2). fastapi (through 0.165.1) imports the
    legacy module `opentelemetry._logs`; `opentelemetry-api` 1.46.0
    (17:20 UTC) deprecated it and made `get_logger`'s parameters
    keyword-only. The import raised a `DeprecationWarning` — an error
    under the warnings policy, so `python -m pytest` stopped at
    collection with four errors (`test_api`, `test_gitops_repo`,
    `test_store_ops`, `test_regressions`: the modules that import
    `texperiment.server`) — and every request through the app raised
    `TypeError: get_logger() takes 1 positional argument but 3
    positional arguments ... were given`, so the e2e job's server never
    came up (1 failed, 38 did not run). 1.46.1 (21:25 UTC) made the
    parameters positional again; the warning stayed. Fix:
    `opentelemetry-api<1.46` in `requirements.txt` — the last line
    without the warning — with a comment naming the condition for
    lifting it (fastapi no longer importing that module). A warnings
    filter was the wrong tool: it hides the import and leaves 1.46.0
    failing every request. Verified in fresh Python 3.12 environments.
    Old requirements, CI's install command: the four collection errors
    on Windows (232 pass with the warning ignored); on Linux the same
    four with the 1.46.0 wheel placed ahead of the installed copy; with
    1.46.0 a single in-process request reproduces the e2e log's
    traceback. With the bound: 1.45.3 with fastapi 0.165.1 — 232 passed
    on Windows, 231 passed and 1 skipped (`latexmk` not installed) on
    Linux (standalone CPython 3.12.11 under WSL, LF checkout), ruff
    clean on both, e2e 41 of 41 with the server started from that
    environment. The `web` job was not affected. Not verified here: the
    Linux e2e job (no Node in the WSL distro). The release workflow
    (`.github/workflows/build.yml`) installs the same unpinned files on
    a fresh runner; no build ran in the window (its last runs are the
    `v0.2.0` builds of 2026-11-20).
27. **Fixed** (found by the #25 work — per-block git operations): stage,
    unstage and discard of one block assemble the index or the working
    file from texts of different origin: the block's new text is the
    working file's, its surroundings an index or HEAD blob. Measured in
    real repositories: (a) with `core.autocrlf=true` (the Git for Windows
    default — LF blobs beside CRLF files) staging a block spliced its
    CRLF bytes into the LF index text: a mixed blob, and the commit made
    from it a mixed file in the repository; (b) discarding a block wrote
    the working file over with the index text — a CRLF file came back
    all-LF; (c) that write never had the other blocks' unstaged edits:
    discarding one block wiped them from disk; (d) a new block was put
    right behind its predecessor's span, before the break that ends that
    block's last line — staged, it was glued onto that line (`…
    figures.A brand new…`), behind a lone `\r` in a CRLF file — and
    taken out again (unstage, discard) it lost both gaps around it and
    left its neighbours glued together; (e) a paragraph that had
    swallowed its neighbour (two committed paragraphs, one in the
    working file) was paired with the first of the two: staged, the
    other stayed in the index — its text twice in the commit. None of
    it was pinned: the module's repos keep blobs equal to the working
    bytes, and the one new-block test only looked for the text in the
    staged diff. Fix (`gitops._block_stage_content`): a block's text
    crosses from one text into another unchanged when both share their
    line-ending convention — git stores such a file byte for byte — and
    converted when they differ, the `\r` that ends a CRLF block going
    before CRLF text and not before LF text; a new block takes the
    working file's gaps around it into the place of the one gap its
    neighbours had; discard hands the server the working file as it is
    with only that block back from HEAD; a swallowed neighbour whose text
    the new source holds goes with its block, a merely deleted one stays
    unstaged. Pinned in `test_gitops_repo.py` (eight tests, seven red on
    the old code; the eighth pins that a deleted neighbour stays). Left
    as it is: which bytes git would store for a file that is already
    mixed — the rule goes by each file's majority convention, which is
    what `git add` does for a consistent file.
28. **Fixed**: the equation editor's body was trimmed (`mathInner`'s
    `.trim()`), so every save wrote it back without the lines'
    indentation — and an untouched save came back as MathLive serialized
    the body, de-indented besides, rewriting the block without a
    keystroke. The editor body is `mathBodyForEdit` now: only the line
    breaks at the body's edges go, the indentation stays, and an
    untouched editor — visual pane included — commits the block's own
    source (`taToBlock` got an identity guard: a source handed back
    verbatim passes through, the alignment would have turned the
    block-final lone `\r` of a paragraph-shaped block into a phantom
    line). Pinned in `tests/web/line-endings.test.js` (the equation
    editor keeps its indentation, an untouched equation is not saved, an
    untouched visual editor writes the block's own source, an edited one
    is saved as the field serializes it) and in the smoke test "an
    untouched equation editor writes nothing" — red on the old code, in
    a real browser, with MathLive's own field.
29. **Fixed**: text that entered a raw segment by a way other than
    typing, paste or a completion — a drop, dictation, an editing command
    with several lines — left the editing command's block elements in the
    segment, whose boundaries `textContent` drops: the lines came back
    joined on disk. The segment's first input event now flattens it to
    plain text (`flattenSegDom`): every block boundary becomes a break in
    the segment's convention, a lone `<br>` between lines becomes one
    too, and the placeholder `<br>` of an empty line stays empty. Enter,
    multi-line paste and completions no longer go through the editing
    command at all (#25). Pinned in `tests/web/line-endings.test.js`
    (three tests) and in the smoke test "raw column: lines a drop leaves
    as `<div>`s survive the commit, in a CRLF file" — red on the old
    code.
30. New command (align line endings): the toolbar's ↵ button sends
    `POST /align-line-endings`; the server rewrites every document file
    in its own convention — the kind of break it has more of, the same
    rule the editors follow (#25) — and a consistent file is not
    touched. One stray break of the other kind, as the pre-#25/#8 bugs
    left them, makes the file mixed; the command turns it back into the
    byte for byte what the consistent file was. One history entry for
    the whole command (one undo puts the mixed bytes back), idempotent,
    a toast names what changed or says there was nothing to align; the
    client commits dirty raw buffers first, so the rewrite cannot
    clobber an unsaved one. Pinned in `test_store_ops.py` and over HTTP
    in `test_api.py` (CRLF and LF majorities, exact bytes, untouched
    neighbours, idempotence, undo/redo), in `tests/web/line-endings.test.js`
    (the send and the toasts) and in the smoke test "the align command
    rewrites a mixed file to its majority, then says there is nothing
    left" — red on the old code, in a real browser.
