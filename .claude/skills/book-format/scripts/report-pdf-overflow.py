#!/usr/bin/env python3
"""
Find text that runs past the edge of the text block in a finished PDF.

This REPORTS. It changes nothing.

report-lost-content.js asks whether every block of the source reached a page
and falls inside the text area, and it judges a line by where the line starts.
That misses the one thing a justified column cannot absorb: a single word
longer than the measure with nowhere to break. A thirty-letter peptide
sequence, a URL, an identifier. The line starts where it should, the word
runs on into the margin, and nothing is clipped, lost or short, so every
other check passes. The textbook carried one of these (a KP1 sequence, 15 pt
into the outer margin) through three proofs.

The measure is taken from the PDF, which is the thing being judged. Every
word has a box; a page's text block is found from the words themselves (the
left edge most lines start at, and the right edge most lines end at, taken
separately for left-hand and right-hand pages, because the margins mirror);
any word whose box passes either edge by more than --slack is listed.

    python3 report-pdf-overflow.py book.pdf [--slack 1.5] [--json out.json]

A full-width table, a figure or a centred title sits inside the block, so
none of those is reported. Something set in the margin on purpose (a thumb
tab with type on it, a marginal note) will be: read the list, do not count it.

What it does not see: a word in the left-hand column that runs into the
gutter, or across it into the right-hand column. Lines set across both
columns cross the gutter on purpose and the PDF does not say which is which.
"""
import argparse
import json
import re
import subprocess
import sys
from collections import Counter, defaultdict
from html import unescape

WORD = re.compile(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)</word>')


def words_by_page(pdf, first=None, last=None):
    cmd = ['pdftotext', '-bbox']
    if first:
        cmd += ['-f', str(first)]
    if last:
        cmd += ['-l', str(last)]
    cmd += [pdf, '-']
    out = subprocess.run(cmd, capture_output=True, text=True, check=True).stdout
    page = (first or 1) - 1
    pages = defaultdict(list)
    for raw in out.split('\n'):
        if '<page ' in raw:
            page += 1
            continue
        m = WORD.search(raw)
        if m:
            x0, y0, x1, y1 = (float(v) for v in m.groups()[:4])
            pages[page].append((x0, y0, x1, y1, unescape(m.group(5))))
    return pages


def main():
    ap = argparse.ArgumentParser(description='List words that run past the text block in a PDF.')
    ap.add_argument('pdf')
    ap.add_argument('--slack', type=float, default=1.5, help='points a word may pass the edge before it is listed')
    ap.add_argument('--first', type=int)
    ap.add_argument('--last', type=int)
    ap.add_argument('--offset', type=int, default=0,
                    help='subtract this from the PDF page to print the book page (front matter pages)')
    ap.add_argument('--json')
    args = ap.parse_args()

    pages = words_by_page(args.pdf, args.first, args.last)

    # The block, for odd and for even sheets: the commonest left edge of a
    # word and the commonest right edge of a word at or beyond it. In running
    # text those are the column's own edges by a wide margin.
    edges = {}
    for parity in (0, 1):
        left = Counter()
        right = Counter()
        for number, words in pages.items():
            if number % 2 != parity:
                continue
            for x0, _, x1, _, _ in words:
                left[round(x0)] += 1
                right[round(x1)] += 1
        if not left:
            continue
        # the outermost of the well-used edges, not simply the commonest:
        # in two columns the inner column's edges are used as often.
        well_used_left = [x for x, count in left.items() if count >= 0.25 * max(left.values())]
        well_used_right = [x for x, count in right.items() if count >= 0.25 * max(right.values())]
        edges[parity] = (min(well_used_left), max(well_used_right))

    found = []
    for number in sorted(pages):
        lo, hi = edges[number % 2]
        for x0, y0, x1, y1, text in pages[number]:
            past_right = x1 - hi
            past_left = lo - x0
            if past_right > args.slack or past_left > args.slack:
                found.append({
                    'sheet': number,
                    'page': number - args.offset if number > args.offset else None,
                    'by': round(max(past_right, past_left), 1),
                    'side': 'right' if past_right > past_left else 'left',
                    'y': round(y0),
                    'text': text
                })

    for parity in sorted(edges):
        print(('even' if parity == 0 else 'odd') + ' sheets: text block from %d pt to %d pt' % edges[parity])
    print('%d words on %d sheets; %d pass the text block by more than %g pt' % (
        sum(len(w) for w in pages.values()), len(pages), len(found), args.slack))
    for item in found:
        where = 'sheet %d' % item['sheet'] + (' (page %d)' % item['page'] if item['page'] else '')
        print('  %s  %s edge by %s pt  “%s”' % (where, item['side'], item['by'], item['text'][:70]))
    if args.json:
        with open(args.json, 'w', encoding='utf8') as handle:
            json.dump({'edges': edges, 'found': found}, handle, ensure_ascii=False, indent=1)
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main())
