#!/usr/bin/env python3
"""
Does the EPUB say what the print PDF says?

This REPORTS. It changes nothing.

The EPUB is built from the designed book with the design taken back out, and
sometimes, when the designed book is not to hand, from an older copy with
the corrections applied again. Either way the question afterwards is the
same and a word count does not answer it: is every paragraph of the EPUB in
the proof that was approved, and is everything in the proof in the EPUB?

Both are reduced to the same thing before they are compared: lower case, no
spaces, no hyphens of any kind. That removes exactly the differences that are
not differences. A word divided at a line end, a soft hyphen, a label set in
letterspaced capitals ("P R A C T I C A L"), a heading the stylesheet puts in
capitals, a ligature. Punctuation is kept, so an ellipsis that should be a
full stop, or a comma that should be a semicolon, still shows.

    EPUB -> PDF   every block of the EPUB (paragraph, heading, list item,
                  table cell, caption) is looked for in the PDF's text, in
                  order. A block the page furniture or a figure interrupts is
                  accepted in two pieces. Anything else is listed.
    PDF -> EPUB   whatever in the PDF no block of the EPUB accounted for is
                  listed, longest first. Running heads and feet are left out
                  by position (--head, --foot). What remains should be page
                  numbers, the labels inside figures, and nothing else.

    python3 compare-epub-to-pdf.py book.epub book.pdf [--head 45] [--foot 680]

--head and --foot are in points from the top of the page: lines that end
above --head or start below --foot are page furniture. Measure them once on
a page of the book; the defaults are the 7 x 10 in textbook's.
"""
import argparse
import re
import subprocess
import sys
import unicodedata
import zipfile
from html import unescape
from html.parser import HTMLParser
from posixpath import dirname, join, normpath

BLOCKS = {'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'figcaption', 'dt', 'dd',
          'caption', 'div', 'section', 'ul', 'ol', 'table', 'tr', 'blockquote', 'figure', 'br',
          'nav', 'body', 'title', 'head'}
DROP = re.compile(r'[\s­‐‑‒−\-​‌‍﻿]+')


def squash(text):
    text = unicodedata.normalize('NFKC', text)
    return DROP.sub('', text).lower()


class Blocks(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.buf = []
        self.skip = 0

    def flush(self):
        text = ''.join(self.buf)
        self.buf = []
        if text.strip():
            self.out.append(text)

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'title', 'head'):
            self.skip += 1
        if tag in BLOCKS:
            self.flush()

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'title', 'head'):
            self.skip = max(0, self.skip - 1)
            self.buf = []
        if tag in BLOCKS:
            self.flush()

    def handle_data(self, data):
        if not self.skip:
            self.buf.append(data)


def epub_blocks(path):
    """Every block of text in the EPUB, in reading order, with the file it is in."""
    z = zipfile.ZipFile(path)
    container = z.read('META-INF/container.xml').decode('utf8')
    opf = re.search(r'full-path="([^"]+)"', container).group(1)
    package = z.read(opf).decode('utf8')
    items = {}
    for m in re.finditer(r'<item\b[^>]*>', package):
        tag = m.group(0)
        ident = re.search(r'\bid="([^"]+)"', tag)
        href = re.search(r'\bhref="([^"]+)"', tag)
        if ident and href:
            items[ident.group(1)] = (href.group(1), 'properties="nav"' in tag or "properties='nav'" in tag)
    blocks = []
    for m in re.finditer(r'<itemref\b[^>]*idref="([^"]+)"', package):
        href, is_nav = items[m.group(1)]
        if is_nav:
            continue
        name = normpath(join(dirname(opf), href))
        parser = Blocks()
        parser.feed(z.read(name).decode('utf8'))
        parser.flush()
        blocks += [(name.split('/')[-1], text) for text in parser.out]
    return blocks


def pdf_stream(pdf, head, foot):
    """The PDF's text in reading order without page furniture, squashed, with
    the page each character came from."""
    out = subprocess.run(['pdftotext', '-bbox-layout', pdf, '-'], capture_output=True, text=True, check=True).stdout
    page = 0
    keep = False
    chars = []
    pages = []
    for raw in out.split('\n'):
        raw = raw.strip()
        if raw.startswith('<page '):
            page += 1
        elif raw.startswith('<line '):
            box = dict(re.findall(r'(\w+)="([^"]*)"', raw))
            keep = not (float(box['yMax']) < head or float(box['yMin']) > foot)
        elif raw.startswith('<word ') and keep:
            text = squash(unescape(re.sub(r'<[^>]+>', '', raw)))
            chars.append(text)
            pages += [page] * len(text)
    return ''.join(chars), pages


def main():
    ap = argparse.ArgumentParser(description='Compare the text of an EPUB with the text of the print PDF.')
    ap.add_argument('epub')
    ap.add_argument('pdf')
    ap.add_argument('--head', type=float, default=45)
    ap.add_argument('--foot', type=float, default=680)
    ap.add_argument('--offset', type=int, default=0, help='PDF pages before page 1, to print book pages')
    ap.add_argument('--show', type=int, default=40)
    ap.add_argument('--min', type=int, default=30, help='shortest unaccounted run of the PDF worth listing')
    args = ap.parse_args()

    blocks = epub_blocks(args.epub)
    stream, pages = pdf_stream(args.pdf, args.head, args.foot)
    covered = bytearray(len(stream))

    def where(at):
        sheet = pages[min(at, len(pages) - 1)]
        return 'page %s' % (sheet - args.offset) if sheet > args.offset else 'sheet %d' % sheet

    def take(at, length):
        covered[at:at + length] = b'\x01' * length

    cursor = 0
    whole = pieces = 0
    missing = []
    for name, text in blocks:
        want = squash(text)
        if not want:
            continue
        at = stream.find(want, max(0, cursor - 4000))
        if at < 0:
            at = stream.find(want)
        if at >= 0:
            take(at, len(want))
            whole += 1
            if len(want) > 60:
                cursor = at + len(want)
            continue
        # In two pieces: the longest opening that is there, then the rest
        # of it a little further on (a figure, a table or a page between).
        lo, hi, best = 20, len(want) - 1, None
        while lo <= hi:
            mid = (lo + hi) // 2
            p = stream.find(want[:mid], max(0, cursor - 4000))
            if p < 0:
                p = stream.find(want[:mid])
            if p >= 0:
                best = (mid, p)
                lo = mid + 1
            else:
                hi = mid - 1
        if best:
            cut, p = best
            rest = stream.find(want[cut:], p + cut, p + cut + 12000)
            if rest >= 0 and len(want) - cut >= 1:
                take(p, cut)
                take(rest, len(want) - cut)
                pieces += 1
                cursor = rest + len(want) - cut
                continue
        missing.append((name, text.strip(), best))

    print('%d blocks of text in the EPUB: %d found whole in the PDF, %d found in two pieces, %d not found' % (
        whole + pieces + len(missing), whole, pieces, len(missing)))
    for name, text, best in missing[:args.show]:
        note = ''
        if best:
            note = '  [matches as far as: …%s]' % squash(text)[max(0, best[0] - 30):best[0]]
        print('  NOT IN PDF  %s  “%s”%s' % (name, re.sub(r'\s+', ' ', text)[:140], note))

    runs = []
    start = None
    for i, flag in enumerate(covered):
        if not flag and start is None:
            start = i
        elif flag and start is not None:
            runs.append((start, i))
            start = None
    if start is not None:
        runs.append((start, len(covered)))
    long_runs = [r for r in runs if r[1] - r[0] >= args.min]
    left = sum(b - a for a, b in runs)
    print('')
    print('%d characters of the PDF (%.2f%%) are in no block of the EPUB; %d runs of %d or more:' % (
        left, 100.0 * left / max(1, len(stream)), len(long_runs), args.min))
    for a, b in sorted(long_runs, key=lambda r: r[0] - r[1])[:args.show]:
        print('  NOT IN EPUB  %s  %d characters  “%s”' % (where(a), b - a, stream[a:min(b, a + 110)]))
    return 1 if missing else 0


if __name__ == '__main__':
    sys.exit(main())
