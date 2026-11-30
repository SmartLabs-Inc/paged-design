#!/usr/bin/env python3
"""
Take the part openers out of the print PDF as pictures, for the EPUB.

A print part opener is a page: colour to the edges, a numeral the height of
the page behind the title, the display face. None of that is available to a
reflowing book, which has no page, may not embed the display face, and can
colour only a block the size of its text. What a reader of the ebook can be
given is the page itself, as a picture.

This finds the openers in the approved proof (a page with few words on it
that reads "PART" and a roman numeral, in order: I, II, III ...) and writes
part-1.jpg, part-2.jpg ... for flatten-for-epub.js --part-pages.

    python3 part-pages-from-pdf.py proof.pdf --out content/<book>-part-pages
    python3 part-pages-from-pdf.py proof.pdf --out <dir> --sheets 23,323,413

--sheets names the PDF pages outright when the search finds the wrong ones;
the script prints what it chose either way, and the pictures should be
looked at before they are used.
"""
import argparse
import os
import re
import subprocess
import sys

ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII']


def find_openers(pdf):
    text = subprocess.run(['pdftotext', pdf, '-'], capture_output=True, text=True, check=True).stdout
    found = []
    for number, page in enumerate(text.split('\f'), 1):
        words = page.split()
        if not words or len(words) > 160:
            continue
        match = re.search(r'\bPART\s+([IVX]+)\b', page)
        if not match:
            continue
        want = ROMAN[len(found)] if len(found) < len(ROMAN) else None
        if match.group(1) == want:
            found.append(number)
    return found


def main():
    ap = argparse.ArgumentParser(description='Write the print part openers as JPEGs for the EPUB.')
    ap.add_argument('pdf')
    ap.add_argument('--out', required=True)
    ap.add_argument('--sheets', help='PDF pages of the openers, in order, comma-separated')
    ap.add_argument('--dpi', type=int, default=220, help='220 gives a 7 x 10 in page 1540 x 2200 px')
    ap.add_argument('--quality', type=int, default=90)
    args = ap.parse_args()

    sheets = [int(s) for s in args.sheets.split(',')] if args.sheets else find_openers(args.pdf)
    if not sheets:
        sys.exit('No part openers found. Name them with --sheets.')
    os.makedirs(args.out, exist_ok=True)
    for n, sheet in enumerate(sheets, 1):
        stem = os.path.join(args.out, 'part-%d' % n)
        subprocess.run(['pdftoppm', '-f', str(sheet), '-l', str(sheet), '-r', str(args.dpi), '-jpeg',
                        '-jpegopt', 'quality=%d' % args.quality, '-singlefile', args.pdf, stem], check=True)
        print('part %d: sheet %d -> %s.jpg' % (n, sheet, stem))
    return 0


if __name__ == '__main__':
    sys.exit(main())
