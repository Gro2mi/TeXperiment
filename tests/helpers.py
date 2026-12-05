"""Shared helpers for the texperiment test suites (imported as `helpers`,
a unique module name that no conftest shadows)."""
import re
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DEMO = REPO / 'demo'


def set_line_endings(root, mode):
    """Rewrite every .tex file under root with explicit line endings:
    'crlf', 'lf', or 'mixed' (alternating runs of line breaks CRLF and
    LF, inside blocks and between them). The checkout's own line endings
    depend on git's autocrlf setting — a test that cares creates what it
    needs instead of assuming them."""
    for p in sorted(root.rglob('*.tex')):
        lf = p.read_bytes().replace(b'\r\n', b'\n')
        if mode == 'crlf':
            out = lf.replace(b'\n', b'\r\n')
        elif mode == 'lf':
            out = lf
        elif mode == 'mixed':
            runs = [0]

            def alternate(m):
                runs[0] += 1
                return (m.group(0).replace(b'\n', b'\r\n') if runs[0] % 2
                        else m.group(0))
            out = re.sub(rb'\n+', alternate, lf)
        else:
            raise ValueError(f'unknown line-ending mode {mode!r}')
        p.write_bytes(out)


# -- invariants -------------------------------------------------------------

def assert_spans_valid(text, blocks):
    """Parser-level span invariant: blocks are ordered, non-overlapping,
    in-bounds, and block + gap slices reconstruct the file exactly."""
    pieces = []
    cur = 0
    for typ, s, e, meta in blocks:
        assert 0 <= s <= e <= len(text), (typ, s, e, len(text))
        assert s >= cur, f'block {typ} at {s} overlaps previous end {cur}'
        pieces.append(text[cur:s])  # gap
        pieces.append(text[s:e])    # block
        cur = e
    pieces.append(text[cur:])
    assert ''.join(pieces) == text


def assert_doc_consistent(store):
    """Store-level invariant after any op: every block's source equals its
    on-disk slice in its file, ids are unique, per-file blocks are ordered
    and non-overlapping — and the model alone rebuilds every file byte for
    byte (lead + sum of source + sep), which is what the raw column saves."""
    from texperiment.resolver import read_text_preserve
    doc = store.doc
    ids = [b['id'] for b in doc['blocks']]
    assert len(ids) == len(set(ids)), 'duplicate block ids'
    for fentry in doc['files']:
        rel = fentry['path']
        text, _ = read_text_preserve(store.root / rel)
        same = sorted((b for b in doc['blocks'] if b['file'] == rel),
                      key=lambda b: b['start'])
        cur = 0
        rebuilt = fentry['lead']
        for i, b in enumerate(same):
            assert b['start'] >= cur, f'{rel}:{b["id"]} overlaps'
            assert b['source'] == text[b['start']:b['end']], \
                f'{rel}:{b["id"]} source/span mismatch'
            nxt = same[i + 1]['start'] if i + 1 < len(same) else len(text)
            assert b['sep'] == text[b['end']:nxt], \
                f'{rel}:{b["id"]} sep does not span up to the next block'
            rebuilt += b['source'] + b['sep']
            cur = b['end']
        assert rebuilt == text, f'{rel}: model does not rebuild the file'


# -- lookup helpers ----------------------------------------------------------

def find_block(store, prefix, file=None, type=None):
    """The block whose source starts with `prefix` (after strip)."""
    hits = [b for b in store.doc['blocks']
            if b['source'].lstrip().startswith(prefix)
            and (file is None or b['file'] == file)
            and (type is None or b['type'] == type)]
    assert len(hits) == 1, f'expected 1 block starting {prefix!r}, got {len(hits)}'
    return hits[0]
