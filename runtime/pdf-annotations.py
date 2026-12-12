"""Create an annotated PDF copy from local library records. Never rewrite the source."""
import json
import math
import os
from pathlib import Path
import re
import sys

try:
    import pymupdf as fitz
except ImportError:
    raise SystemExit(4)

PREFIX = 'dpr:v1:'
TYPES = {'highlight', 'underline', 'rectangle', 'ellipse', 'line', 'arrow', 'ink', 'marker', 'note', 'freetext'}



def validate(item, doc):
    if not isinstance(item, dict) or not re.fullmatch(r'dpr-[A-Za-z0-9-]{1,80}', item.get('id', '')):
        raise ValueError('invalid annotation id')
    kind = item.get('type')
    page = item.get('page')
    if kind not in TYPES or type(page) is not int or not 1 <= page <= len(doc):
        raise ValueError('invalid annotation page or type')
    color = item.get('color', '#ffcc00')
    if not isinstance(color, str) or not re.fullmatch(r'#[0-9a-fA-F]{6}', color):
        raise ValueError('invalid annotation color')
    note = item.get('note', '')
    if not isinstance(note, str) or len(note) > 10000 or '\0' in note:
        raise ValueError('invalid annotation note')
    def number(v):
        return type(v) in (int, float) and math.isfinite(v) and abs(v) < 1000000
    width, opacity = item.get('width', 2), item.get('opacity', 0.5)
    if not number(width) or not .1 <= width <= 30 or not number(opacity) or not 0 <= opacity <= 1:
        raise ValueError('invalid annotation style')
    rects, points = item.get('rects', []), item.get('points', [])
    if not isinstance(rects, list) or not 1 <= len(rects) <= 1000 or not all(isinstance(r, list) and len(r) == 4 and all(number(v) for v in r) and r[0] != r[2] and r[1] != r[3] for r in rects):
        raise ValueError('invalid annotation rectangles')
    if not isinstance(points, list) or len(points) > 10000 or not all(isinstance(p, list) and len(p) == 2 and all(number(v) for v in p) for p in points):
        raise ValueError('invalid annotation points')
    if kind in {'ink', 'marker', 'line', 'arrow'} and len(points) < 2:
        raise ValueError('annotation needs two points')
    return dict(id=item['id'], type=kind, page=page, color=color.lower(), note=note,
                width=width, opacity=opacity, rects=rects, points=points)


def add(doc, item):
    page = doc[item['page'] - 1]
    matrix = page.transformation_matrix
    rects = [fitz.Rect(*r).normalize() * matrix for r in item['rects']]
    points = [fitz.Point(*p) * matrix for p in item['points']]
    color = tuple(int(item['color'][i:i+2], 16) / 255 for i in (1, 3, 5))
    kind = item['type']
    if kind == 'highlight':
        annot = page.add_highlight_annot([fitz.Quad(r.tl, r.tr, r.bl, r.br) for r in rects])
    elif kind == 'underline':
        annot = page.add_underline_annot([fitz.Quad(r.tl, r.tr, r.bl, r.br) for r in rects])
    elif kind in {'rectangle', 'ellipse'}:
        annot = (page.add_rect_annot if kind == 'rectangle' else page.add_circle_annot)(rects[0])
    elif kind in {'line', 'arrow'}:
        annot = page.add_line_annot(points[0], points[-1])
        if kind == 'arrow':
            annot.set_line_ends(0, 4)
    elif kind in {'ink', 'marker'}:
        annot = page.add_ink_annot([[tuple(p) for p in points]])
    elif kind == 'note':
        annot = page.add_text_annot(rects[0].tl, item['note'])
    else:
        annot = page.add_freetext_annot(rects[0], item['note'], fontsize=12, fontname='china-s', text_color=color)
    metadata = {k: v for k, v in item.items() if k not in {'note', 'id'}}
    annot.set_info(title='DSH Reader', content=item['note'], subject=PREFIX + json.dumps(metadata, ensure_ascii=True, separators=(',', ':')))
    doc.xref_set_key(annot.xref, 'NM', fitz.get_pdf_str(item['id']))
    if kind != 'freetext':
        annot.set_colors(stroke=color)
    if kind not in {'highlight', 'underline', 'note'}:
        annot.set_border(width=item['width'])
    annot.set_opacity(item['opacity'])
    annot.set_flags(annot.flags | fitz.PDF_ANNOT_IS_PRINT)
    annot.update()



def export_copy(path, destination, items):
    if not isinstance(items, list) or len(items) > 10000:
        raise ValueError('invalid list')
    with fitz.open(path) as doc:
        if not doc.is_pdf:
            raise ValueError('not a pdf')
        if doc.needs_pass or doc.is_encrypted or doc.get_sigflags() > 0 or not doc.permissions & fitz.PDF_PERM_ANNOTATE:
            raise PermissionError('protected pdf')
        page_count = len(doc)
        records = [validate(item, doc) for item in items]
        ids = {item['id'] for item in records}
        if len(ids) != len(records):
            raise ValueError('duplicate annotation')
        # Never delete an embedded annotation to resolve an ID collision. This
        # preserves marks written by older versions or by unrelated PDF tools.
        for page in doc:
            if any(a.info.get('id') in ids for a in page.annots() or []):
                raise ValueError('existing annotation id')
        for item in records:
            add(doc, item)
        # The path is generated by the parent in its own private temp directory.
        # Exclusive creation also protects the source if handed a bad target.
        fd = os.open(destination, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        doc.save(destination, encryption=fitz.PDF_ENCRYPT_KEEP, garbage=0, deflate=True)

    with fitz.open(destination) as check:
        if len(check) != page_count:
            raise OSError('page count mismatch')
        found = {}
        for page in check:
            for annot in page.annots() or []:
                info = annot.info
                ident = info.get('id')
                if ident in ids:
                    found[ident] = (page.number + 1, info.get('content', ''))
        for item in records:
            if found.get(item['id']) != (item['page'], item['note']):
                raise OSError('copy verification failed')


def main():
    if len(sys.argv) != 3 or sys.argv[1] != '--export':
        return 2
    try:
        request = json.loads(sys.stdin.buffer.read(17 * 1024 * 1024 + 1))
        export_copy(Path(request['pdfPath']), Path(sys.argv[2]), request['items'])
    except PermissionError:
        return 3
    except (ValueError, TypeError, KeyError, OverflowError):
        return 2
    except Exception:
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
