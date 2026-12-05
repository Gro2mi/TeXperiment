"""M1 — Store block operations on a real project (texperiment/server.py).

The Store is where edits become bytes on disk. Two layers of protection:
an invariant checker after every op (source == on-disk slice, unique ids),
and a golden-file pin of a fixed op sequence — undoing the whole history
must restore the demo project byte-for-byte, redoing must reproduce the
goldens.

Regenerate goldens deliberately after an intended behavior change:
    TEXPERIMENT_UPDATE_GOLDEN=1 python -m pytest tests/integration
"""
import os
import re
from pathlib import Path

import pytest
from helpers import assert_doc_consistent, find_block, set_line_endings

from texperiment.resolver import read_text_preserve
from texperiment.server import Store
from texperiment.storage import ConflictError

GOLDEN = Path(__file__).resolve().parent.parent / 'golden' / 'store_ops'


def read_bytes_of(store, rel):
    return (store.root / rel).read_bytes()


def current_files(store):
    """{rel: bytes} snapshot of every file in the doc."""
    return {f['path']: read_bytes_of(store, f['path'])
            for f in store.doc['files']}


def compare_or_update_golden(store):
    for fentry in store.doc['files']:
        rel = fentry['path']
        gpath = GOLDEN / rel
        # compare newline-agnostically: the demo files' line endings
        # depend on the checkout's git autocrlf setting, and goldens
        # must hold on every machine. Stripping all \r is idempotent
        # (a plain \r\n -> \n pass is not: '\r\r\n' leaves a residual
        # '\r\n' behind). Byte-level CRLF behavior itself is pinned in
        # tests/unit/test_regressions.py on controlled inputs.
        data = read_bytes_of(store, rel).replace(b'\r', b'')
        if os.environ.get('TEXPERIMENT_UPDATE_GOLDEN'):
            gpath.parent.mkdir(parents=True, exist_ok=True)
            gpath.write_bytes(data)
        else:
            assert gpath.exists(), \
                f'missing golden {gpath} — regenerate with ' \
                'TEXPERIMENT_UPDATE_GOLDEN=1'
            assert gpath.read_bytes().replace(b'\r', b'') == data, \
                f'{rel} differs from golden {gpath}'


def run_op_sequence(store):
    """The fixed op sequence pinned by the golden files."""

    def step(fn):
        fn()
        assert_doc_consistent(store)

    # 1. edit a paragraph in the main file
    b = find_block(store, 'BLOCKONE Welcome', file='main.tex')
    step(lambda: store.op_save(
        b['id'],
        'Welcome to the live LaTeX editor demo. This paragraph was '
        'edited by the test suite.'))

    # 2. insert a single-block paragraph in ch2
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    def do_insert():
        new_id = store.op_insert(
            b['id'], 'A brand new paragraph inserted by the test suite.')
        assert new_id, 'single-block insert should return the new id'
    step(do_insert)

    # 3. delete a middle paragraph (trailing separator goes with it)
    b = find_block(store, 'A plain tabular block', file='chapters/ch2.tex')
    step(lambda: store.op_delete(b['id']))

    # 4. move the first tabular down one position
    b = find_block(store, '\\begin{tabular}{ll}', file='chapters/ch2.tex',
                   type='table')
    step(lambda: store.op_move(b['id'], 'down', 1))

    # 5. multi-block move: the figure travels to the end of ch2
    fig = find_block(store, '\\begin{figure}', file='chapters/ch2.tex',
                     type='figure')
    env = find_block(store, '\\begin{mycustomenv}',
                     file='chapters/ch2.tex', type='env')
    step(lambda: store.op_move_blocks([fig['id']], env['id']))

    # 6. rewrite a whole section in ch2
    b = find_block(store, '\\subsection{Tables}', file='chapters/ch2.tex',
                   type='section')
    step(lambda: store.op_save_section(
        b['id'],
        '\\subsection{Tables}\n\n'
        'The tables section body was rewritten by the test suite.\n'))

    # 7. move a whole subsection up past its sibling in ch1
    b = find_block(store, '\\subsection{Lists}', file='chapters/ch1.tex',
                   type='section')
    step(lambda: store.op_move(b['id'], 'up', 1))


# -- golden sequence -------------------------------------------------------------

def test_op_sequence_golden_and_history_roundtrip(demo_project):
    store = Store(demo_project / 'main.tex')
    assert_doc_consistent(store)
    originals = current_files(store)

    run_op_sequence(store)
    compare_or_update_golden(store)

    # undo the entire history: files return to their original bytes
    while store.history['undo']:
        store.op_undo()
    assert_doc_consistent(store)
    assert current_files(store) == originals

    # redo everything: goldens again
    while store.history['redo']:
        store.op_redo()
    assert_doc_consistent(store)
    compare_or_update_golden(store)


# -- document shape ----------------------------------------------------------------

def test_demo_doc_shape(demo_project):
    store = Store(demo_project / 'main.tex')
    doc = store.doc
    assert doc['main'] == 'main.tex'
    assert [f['path'] for f in doc['files']] == \
        ['main.tex', 'chapters/ch1.tex', 'chapters/ch2.tex']
    types = {b['type'] for b in doc['blocks']}
    assert {'preamble', 'enddoc', 'section', 'paragraph', 'math', 'list',
            'table', 'figure', 'env', 'comment'} <= types


def test_constructor_rejects_bad_mains(tmp_path):
    with pytest.raises(FileNotFoundError):
        Store(tmp_path / 'missing.tex')
    p = tmp_path / 'main.txt'
    p.write_text('x', encoding='utf-8')
    with pytest.raises(ValueError):
        Store(p)


# -- id stability --------------------------------------------------------------------

def test_ids_stable_for_blocks_not_being_edited(demo_project):
    store = Store(demo_project / 'main.tex')
    before = {b['id']: (b['file'], b['source']) for b in store.doc['blocks']}
    edited = find_block(store, 'BLOCKONE Welcome', file='main.tex')
    store.op_save(edited['id'], 'Edited to something else entirely.')
    by_id = {b['id']: b for b in store.doc['blocks']}
    for bid, (f, src) in before.items():
        if bid == edited['id']:
            continue
        assert bid in by_id, f'{bid} vanished although its content exists'
        assert (by_id[bid]['file'], by_id[bid]['source']) == (f, src), \
            f'{bid} re-bound to different content'
    # duplicate sources would make content-bound ids ambiguous — demo has none
    sources = [b['source'] for b in store.doc['blocks']]
    assert len(sources) == len(set(sources))


def test_moves_preserve_the_whole_id_set(demo_project):
    store = Store(demo_project / 'main.tex')
    ids0 = {b['id'] for b in store.doc['blocks']}
    b = find_block(store, '\\begin{tabular}{ll}', file='chapters/ch2.tex',
                   type='table')
    store.op_move(b['id'], 'down', 1)
    assert {x['id'] for x in store.doc['blocks']} == ids0
    s = find_block(store, '\\subsection{Lists}', file='chapters/ch1.tex',
                   type='section')
    store.op_move(s['id'], 'up', 1)
    assert {x['id'] for x in store.doc['blocks']} == ids0


# -- moves keep the file's bytes and line endings ---------------------------------------

def breaks(data):
    """(CRLF, lone LF, stray CR): the three kinds of break in a file's bytes."""
    crlf = data.count(b'\r\n')
    return crlf, data.count(b'\n') - crlf, data.count(b'\r') - crlf


def assert_move_changed_the_order_only(store, rel, before, order):
    """A move changes where the moved blocks' texts stand and nothing else:
    the file keeps its length and its three kinds of break — so a file of
    one convention stays of that convention — the blocks come in `order`,
    and the model matches the file."""
    after = read_bytes_of(store, rel)
    assert len(after) == len(before)
    assert breaks(after) == breaks(before)
    same = [x for x in store.doc['blocks'] if x['file'] == rel]
    assert [x['id'] for x in same] == order
    assert_doc_consistent(store)


@pytest.mark.parametrize('endings', ['crlf', 'lf', 'mixed'])
def test_op_move_keeps_the_files_bytes_and_breaks(demo_project, endings):
    """A move reorders the block sources inside the gaps between them
    (TESTING.md #8). The gap after the last block runs to the end of the
    file, and the text from there was appended a second time as well: every
    move doubled what follows a file's last block — chapter one's trailing
    blank lines went 16, 32, 64. And a paragraph's source ends in the \\r
    whose \\n starts its gap (TESTING.md #21): moved into an equation's gap
    (a whole break, no \\r) it left a stray CR there and a lone LF behind."""
    set_line_endings(demo_project, endings)
    store = Store(demo_project / 'main.tex')
    rel = 'chapters/ch1.tex'
    before = read_bytes_of(store, rel)
    same = [x for x in store.doc['blocks'] if x['file'] == rel]
    text, _ = read_text_preserve(demo_project / rel)
    # the demo has text after its last block: the case the tail doubled in
    assert len(text) - same[-1]['end'] > 10
    if endings != 'mixed':
        crlfs, lone_lfs, stray_crs = breaks(before)
        assert stray_crs == 0 and (crlfs == 0 or lone_lfs == 0)   # one convention
    para = find_block(store, 'The Euler identity', file=rel, type='paragraph')
    order = [x['id'] for x in same]
    i = order.index(para['id'])
    order[i], order[i + 1] = order[i + 1], order[i]

    store.op_move(para['id'], 'down')
    assert_move_changed_the_order_only(store, rel, before, order)

    store.op_undo()
    assert read_bytes_of(store, rel) == before


@pytest.mark.parametrize('endings', ['crlf', 'lf', 'mixed'])
def test_op_move_blocks_keeps_the_files_bytes_and_breaks(demo_project, endings):
    set_line_endings(demo_project, endings)
    store = Store(demo_project / 'main.tex')
    rel = 'chapters/ch1.tex'
    before = read_bytes_of(store, rel)
    same = [x for x in store.doc['blocks'] if x['file'] == rel]
    para = find_block(store, 'The Euler identity', file=rel, type='paragraph')
    # below the align environment: a paragraph's gap for an equation's
    target = find_block(store, 'Align environments work too', file=rel,
                        type='paragraph')
    rest = [x['id'] for x in same if x['id'] != para['id']]
    at = rest.index(target['id']) + 1
    order = rest[:at] + [para['id']] + rest[at:]

    store.op_move_blocks([para['id']], target['id'])
    assert_move_changed_the_order_only(store, rel, before, order)

    store.op_undo()
    assert read_bytes_of(store, rel) == before


@pytest.mark.parametrize('endings', ['crlf', 'lf', 'mixed'])
def test_op_move_section_keeps_the_files_bytes_and_breaks(demo_project, endings):
    """A section takes its whole chunk along; the chunks swap inside the
    gaps."""
    set_line_endings(demo_project, endings)
    store = Store(demo_project / 'main.tex')
    rel = 'chapters/ch1.tex'
    before = read_bytes_of(store, rel)
    same = [x for x in store.doc['blocks'] if x['file'] == rel]
    sec = find_block(store, '\\subsection{A display formula}', file=rel,
                     type='section')
    i = next(k for k, x in enumerate(same) if x['id'] == sec['id'])
    end = store._section_end(same, i)
    # down past its following sibling, the last section of the chapter
    order = [x['id'] for x in same[:i] + same[end:] + same[i:end]]

    store.op_move(sec['id'], 'down')
    assert_move_changed_the_order_only(store, rel, before, order)

    store.op_undo()
    assert read_bytes_of(store, rel) == before


def test_op_move_keeps_crlf_pairs_together(tmp_path):
    """A paragraph's source ends in the \\r of the break after it, whose
    \\n starts the gap (TESTING.md #21); an equation's source ends at its
    \\end line and its gap holds the whole break. Sources changing places
    must leave the \\r with the gap: with the paragraph's it went along, the
    equation got a lone LF and the paragraph a stray CR (TESTING.md #8)."""
    crlf, bs = '\r\n', chr(92)
    p = tmp_path / 'main.tex'
    p.write_bytes(''.join([
        bs + 'chapter{One}', crlf, crlf,
        'One line.', crlf,
        bs + 'begin{equation}', crlf, '  x = 1', crlf, bs + 'end{equation}',
        crlf, crlf,
        'Two lines:', crlf, 'second.', crlf, crlf, crlf, crlf,
    ]).encode())
    store = Store(p)
    before = read_bytes_of(store, 'main.tex')
    para = find_block(store, 'One line.')

    store.op_move(para['id'], 'down')
    assert read_bytes_of(store, 'main.tex') == ''.join([
        bs + 'chapter{One}', crlf, crlf,
        bs + 'begin{equation}', crlf, '  x = 1', crlf, bs + 'end{equation}',
        crlf,
        'One line.', crlf, crlf,
        'Two lines:', crlf, 'second.', crlf, crlf, crlf, crlf,
    ]).encode()
    assert_doc_consistent(store)

    store.op_undo()
    assert read_bytes_of(store, 'main.tex') == before
    # the other way round: the equation moves into the paragraph's gap and
    # takes its \\r — the same text as after the first move
    eq = find_block(store, bs + 'begin{equation}')
    store.op_move(eq['id'], 'up')
    assert read_bytes_of(store, 'main.tex') == ''.join([
        bs + 'chapter{One}', crlf, crlf,
        bs + 'begin{equation}', crlf, '  x = 1', crlf, bs + 'end{equation}',
        crlf,
        'One line.', crlf, crlf,
        'Two lines:', crlf, 'second.', crlf, crlf, crlf, crlf,
    ]).encode()
    store.op_undo()
    assert read_bytes_of(store, 'main.tex') == before


# -- aligning a file's line endings ------------------------------------------------

@pytest.mark.parametrize('majority', ['crlf', 'lf'])
def test_op_align_line_endings_rewrites_a_mixed_file_to_its_majority(
        demo_project, majority):
    """One stray break of the other kind, the way the pre-#25/#8 bugs left
    them, becomes the file's convention again — byte for byte what the
    consistent file was; the other files are not touched; one undo puts the
    mixed bytes back."""
    set_line_endings(demo_project, majority)
    store = Store(demo_project / 'main.tex')
    rel = 'chapters/ch1.tex'
    p = demo_project / rel
    consistent = read_bytes_of(store, rel)
    text, _ = read_text_preserve(p)
    if majority == 'crlf':
        mixed = text.replace('\r\n', '\n', 1)          # one LF among CRLFs
        eol = '\r\n'
    else:
        i = text.index('\n')
        mixed = text[:i] + '\r\n' + text[i + 1:]       # one CRLF among LFs
        eol = '\n'
    p.write_bytes(mixed.encode('utf-8'))
    store = Store(demo_project / 'main.tex')
    others = {f['path']: read_bytes_of(store, f['path'])
              for f in store.doc['files'] if f['path'] != rel}
    assert read_bytes_of(store, rel) != consistent

    changed = store.op_align_line_endings()

    assert changed == [{'path': rel, 'eol': eol}]
    assert read_bytes_of(store, rel) == consistent
    assert_doc_consistent(store)
    for f in store.doc['files']:
        if f['path'] != rel:
            assert read_bytes_of(store, f['path']) == others[f['path']]
    # idempotent: nothing left to change
    assert store.op_align_line_endings() == []
    # one history entry for the whole command: one undo brings the mixed
    # bytes back, one redo aligns again
    store.op_undo()
    assert read_bytes_of(store, rel) == mixed.encode('utf-8')
    store.op_redo()
    assert read_bytes_of(store, rel) == consistent


def test_op_align_line_endings_leaves_consistent_files_alone(demo_project):
    set_line_endings(demo_project, 'crlf')
    store = Store(demo_project / 'main.tex')
    before = {f['path']: read_bytes_of(store, f['path'])
              for f in store.doc['files']}
    assert store.op_align_line_endings() == []
    assert {f['path']: read_bytes_of(store, f['path'])
            for f in store.doc['files']} == before


# -- individual ops ---------------------------------------------------------------------

def test_op_save_changes_disk_bytes(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    new = 'Chapter two, now with different words.'
    store.op_save(b['id'], new)
    text, _ = read_text_preserve(store.root / 'chapters/ch2.tex')
    assert new in text
    assert 'Chapter two arrives via' not in text
    # surrounding content untouched
    assert 'A plain tabular block' in text
    assert '\\end{mycustomenv}' in text


def test_rebuild_reports_whether_the_model_changed(demo_project):
    """The watcher relies on this: an event for our own write rebuilds to
    the model the write already produced, and that is not a change."""
    store = Store(demo_project / 'main.tex')
    assert store.rebuild() is False   # nothing happened since the last parse
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    store.op_save(b['id'], 'Own write, parsed by the write itself.')
    assert store.rebuild() is False   # our own write, seen again
    ch1 = demo_project / 'chapters' / 'ch1.tex'
    ch1.write_bytes(ch1.read_bytes() + b'\r\nExternal paragraph.\r\n')
    assert store.rebuild() is True


@pytest.mark.parametrize('endings', ['crlf', 'lf', 'mixed'])
def test_model_rebuilds_every_file_byte_for_byte(demo_project, endings):
    """The raw column saves whole files that the client rebuilds from the
    model: lead + sum of source + sep. The block spans alone did not carry
    the bytes between blocks (their line endings) nor what follows the
    last block, so a save through the raw column rewrote every CRLF gap
    as LF and dropped the file's tail (TESTING.md #21). The invariant is
    assert_doc_consistent's; this pins it for each line-ending flavour,
    before and after an edit."""
    set_line_endings(demo_project, endings)
    store = Store(demo_project / 'main.tex')
    assert_doc_consistent(store)
    ch1 = (demo_project / 'chapters' / 'ch1.tex').read_bytes()
    blocks_ = [blk for blk in store.doc['blocks']
               if blk['file'] == 'chapters/ch1.tex']
    gaps = [blk['sep'] for blk in blocks_]
    text = ''.join(blk['source'] + blk['sep'] for blk in blocks_)
    if endings == 'crlf':
        assert (ch1.count(b'\r\n'), ch1.count(b'\n')) == (55, 55)
        assert text.count('\r\n') == text.count('\n') == text.count('\r'), \
            'every line break of the rebuild is a CRLF'
    elif endings == 'lf':
        assert ch1.count(b'\r') == 0 and text.count('\r') == 0
    else:
        assert b'\r\n' in ch1 and ch1.count(b'\n') > ch1.count(b'\r\n')
        assert text.count('\r\n') > 0 and text.count('\n') > text.count('\r')
    # what follows the last block travels with it: ch1 ends with blank lines
    assert gaps[-1].strip('\r\n') == '' and gaps[-1]
    assert ch1.endswith(gaps[-1].encode())
    block = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    store.op_save(block['id'], 'Edited, with the gaps intact.')
    assert_doc_consistent(store)


def test_op_insert_single_block_returns_id(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    new_id = store.op_insert(b['id'], 'Inserted single paragraph.')
    assert new_id
    nb = store._block(new_id)
    # on a CRLF checkout the block ends in the \r that closes its last line
    assert nb['source'].rstrip('\r') == 'Inserted single paragraph.'
    assert nb['type'] == 'paragraph'


def test_op_insert_multi_block_returns_none_but_inserts(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    src = '\\section{Fresh}\n\nFresh body.'
    new_id = store.op_insert(b['id'], src)
    assert new_id is None  # no single block equals the whole source
    heads = [x for x in store.doc['blocks']
             if x['file'] == 'chapters/ch2.tex'
             and x['type'] == 'section'
             and (x.get('meta') or {}).get('title') == 'Fresh']
    assert len(heads) == 1
    assert find_block(store, 'Fresh body.', file='chapters/ch2.tex')


@pytest.mark.parametrize('endings', ['crlf', 'lf', 'mixed'])
def test_op_insert_takes_the_files_line_endings(demo_project, endings):
    """The server makes line endings of its own here: the blank line in
    front of the inserted block, and the new block's own breaks. Both were
    literal LF, so in a CRLF file every inserted block left LF breaks
    behind (TESTING.md #25). Both take the file's convention now — the
    kind of break the file has more of. A CRLF block ends in a lone \\r
    whose \\n sits in the gap after it (TESTING.md #21): the insert used to
    put its blank line between the two, leaving a stray CR; that break is
    completed first, and the new block's last line ends the same way."""
    set_line_endings(demo_project, endings)
    store = Store(demo_project / 'main.tex')
    ch2 = demo_project / 'chapters' / 'ch2.tex'
    before, _ = read_text_preserve(ch2)
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    head, tail = before[:b['end']], before[b['end']:]
    lone_cr = '\r' if head.endswith('\r') else ''
    # what the block's last line ends in once a \n follows it again
    first_cr = lone_cr if tail.startswith('\n') else ''
    crlf = before.count('\r\n')
    eol = '\r\n' if crlf > before.count('\n') - crlf else '\n'
    blank = eol * 2

    # the source arrives with LF breaks, as the client sends it for LF files
    source = 'Inserted paragraph.'
    new_id = store.op_insert(b['id'], source)
    assert new_id
    assert store._block(new_id)['source'] == source + first_cr
    assert_doc_consistent(store)

    # a source with breaks of its own follows the file too
    multi = 'First line of it.\nSecond line of it.'
    store.op_insert(b['id'], multi)
    assert_doc_consistent(store)

    # the text before the block and the text after the old gap are
    # untouched; what sits between is the two inserts, each a blank line
    # and the source in the file's convention — and the \r that closes the
    # block's last line, which merges into the next insert's blank line
    after = read_text_preserve(ch2)[0]
    kept_head = head[:len(head) - len(lone_cr)]
    assert after.startswith(kept_head) and after.endswith(tail)
    inserted = after[len(kept_head):len(after) - len(tail)]
    assert inserted == (blank + multi.replace('\n', eol) + blank + source
                        + first_cr)
    assert not re.search(r'[\r\n]', inserted.replace(eol, '').replace('\r', '')), \
        'the insert added breaks of one convention only'


def test_op_delete_middle_block_swallows_trailing_separator(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'A booktabs table with rules',
                   file='chapters/ch2.tex')
    store.op_delete(b['id'])
    text, _ = read_text_preserve(store.root / 'chapters/ch2.tex')
    assert 'booktabs table with rules' not in text
    # the paragraph's trailing blank line went with it; the leading one
    # stayed — so exactly one blank line remains between the neighbours
    # (the demo files are CRLF; compare newline-agnostically)
    norm = text.replace('\r\n', '\n')
    assert '\\end{tabular}\n\n\\begin{tabular}{lrr}' in norm


def test_op_delete_last_block_of_file(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, '\\begin{mycustomenv}',
                   file='chapters/ch2.tex', type='env')
    store.op_delete(b['id'])
    text, _ = read_text_preserve(store.root / 'chapters/ch2.tex')
    assert 'mycustomenv' not in text
    # the env was the last block; the file now ends with the intro
    # paragraph of the "Something exotic" section
    assert text.rstrip().endswith('kept safe and visible:')


def test_op_delete_before_preamble_forbidden(demo_project):
    store = Store(demo_project / 'main.tex')
    pre = next(x for x in store.doc['blocks'] if x['type'] == 'preamble')
    with pytest.raises(ValueError):
        store.op_delete(pre['id'])


def test_op_move_preamble_forbidden(demo_project):
    store = Store(demo_project / 'main.tex')
    pre = next(x for x in store.doc['blocks'] if x['type'] == 'preamble')
    with pytest.raises(ValueError):
        store.op_move(pre['id'], 'down', 1)


def test_op_insert_after_preamble_forbidden(demo_project):
    store = Store(demo_project / 'main.tex')
    pre = next(x for x in store.doc['blocks'] if x['type'] == 'preamble')
    with pytest.raises(ValueError):
        store.op_insert(pre['id'], 'nope')


def test_unknown_block_id_raises_keyerror(demo_project):
    store = Store(demo_project / 'main.tex')
    with pytest.raises(KeyError):
        store.op_save('does-not-exist', 'x')


def test_op_move_out_of_range(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'This is chapter one', file='chapters/ch1.tex')
    with pytest.raises(ValueError):
        store.op_move(b['id'], 'up', 1)  # already first in its file


def test_op_move_bad_direction(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'This is chapter one', file='chapters/ch1.tex')
    with pytest.raises(ValueError):
        store.op_move(b['id'], 'sideways')


# -- conflicts ---------------------------------------------------------------------------

def test_op_save_conflict_when_source_gone_from_disk(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'Chapter two arrives', file='chapters/ch2.tex')
    # external edit removes the anchored source text entirely
    p = store.root / 'chapters/ch2.tex'
    text, enc = read_text_preserve(p)
    p.write_bytes(text.replace(b['source'], 'REPLACED EXTERNALLY')
                  .encode(enc))
    with pytest.raises(ConflictError):
        store.op_save(b['id'], 'too late')


# -- undo / redo ---------------------------------------------------------------------------

def test_undo_redo_single_op_byte_exact(demo_project):
    store = Store(demo_project / 'main.tex')
    rel = 'chapters/ch2.tex'
    before = read_bytes_of(store, rel)
    b = find_block(store, 'Chapter two arrives', file=rel)
    store.op_save(b['id'], 'Rewritten once.')
    after = read_bytes_of(store, rel)
    assert after != before

    assert store.op_undo() == 'edit block'
    assert read_bytes_of(store, rel) == before
    assert store.op_redo() == 'edit block'
    assert read_bytes_of(store, rel) == after


def test_undo_returns_none_on_empty_history(demo_project):
    store = Store(demo_project / 'main.tex')
    assert store.op_undo() is None
    assert store.op_redo() is None


def test_history_capped_at_limit(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'this is a test if the LaTeX editor picks up',
                   file='chapters/ch1.tex')
    for i in range(store.HISTORY_LIMIT + 5):
        store.op_save(b['id'], f'toggle {i % 2}')
    assert len(store.history['undo']) == store.HISTORY_LIMIT


# -- sections --------------------------------------------------------------------------------

def test_section_span_covers_heading_to_next_sibling(demo_project):
    store = Store(demo_project / 'main.tex')
    body = find_block(store, 'A plain tabular block',
                      file='chapters/ch2.tex')
    span = store.section_span(body['id'])
    assert span['file'] == 'chapters/ch2.tex'
    assert span['title'] == 'Tables'
    assert span['level'] == 3
    text, _ = read_text_preserve(store.root / span['file'])
    assert span['source'] == text[span['start']:span['end']]
    assert span['source'].startswith('\\subsection{Tables}')
    assert '\\begin{tabular}{lrr}' in span['source']
    assert '\\subsection{Figures}' not in span['source']
    # ids of the spanned blocks, heading first
    assert span['heading_id'] == span['ids'][0]


def test_section_span_none_outside_any_section(demo_project):
    store = Store(demo_project / 'main.tex')
    pre = next(x for x in store.doc['blocks'] if x['type'] == 'preamble')
    assert store.section_span(pre['id']) is None
    maketitle = find_block(store, '\\maketitle', file='main.tex')
    assert store.section_span(maketitle['id']) is None


def test_op_save_section_replaces_span(demo_project):
    store = Store(demo_project / 'main.tex')
    b = find_block(store, 'A plain tabular block', file='chapters/ch2.tex')
    store.op_save_section(
        b['id'],
        '\\subsection{Tables}\n\nOnly prose remains.\n')
    text, _ = read_text_preserve(store.root / 'chapters/ch2.tex')
    assert 'Only prose remains.' in text
    assert 'tabular' not in text
    assert '\\subsection{Figures}' in text
    assert_doc_consistent(store)


def test_op_save_section_rejects_block_outside_section(demo_project):
    store = Store(demo_project / 'main.tex')
    pre = next(x for x in store.doc['blocks'] if x['type'] == 'preamble')
    with pytest.raises(ValueError):
        store.op_save_section(pre['id'], 'x')


# -- raw file access ---------------------------------------------------------------------------

def test_raw_get_put_roundtrip(demo_project):
    store = Store(demo_project / 'main.tex')
    text, _ = store.raw_get('chapters/ch2.tex')
    assert 'Chapter two arrives' in text
    store.raw_put('chapters/ch2.tex', text.replace(
        'Chapter two arrives via', 'Chapter two, edited raw, arrives via'))
    text2, _ = store.raw_get('chapters/ch2.tex')
    assert 'edited raw' in text2
    assert_doc_consistent(store)


def test_raw_put_rejects_non_tex(demo_project):
    store = Store(demo_project / 'main.tex')
    store.fs.write(store.root / 'notes.txt', 'x', 'utf-8')
    with pytest.raises(ValueError):
        store.raw_put('notes.txt', 'y')


def test_raw_access_rejects_path_escape(demo_project):
    store = Store(demo_project / 'main.tex')
    with pytest.raises(ValueError):
        store.raw_get('../outside.tex')
    with pytest.raises(FileNotFoundError):
        store.raw_get('not-there.tex')
