#!/usr/bin/env python3
"""
Put the reference list into a flattened book and make every citation a link.

The print book may leave its references out: two hundred pages of them is a
decision about paper. An ebook has no paper, and a reader who taps a
superscript number and gets nothing has been shown a link that is not one.
So for the EPUB the list goes in, after whatever the book says about its
references, and each number in the text goes to its entry.

What it does to <flattened>/index.html, in place:

    citations   every number inside <sup class="cite"> becomes a link to its
                entry
    the list    one component per part, under the book's References page in
                the navigation; inside it, a heading for each chapter and
                under that the sources FIRST cited in that chapter, in
                number order.

The links go one way, from the number to the entry, and that is deliberate.
Kindle reads a pair of links that point at each other as a footnote and its
note: it answers a tap with a pop-up instead of going anywhere, and Kindle
Previewer, which does not draw the pop-up, answers with nothing at all. Amazon's
guidelines say as much: a link that is not a footnote must not be answered
by a link back. A reader returns with the reader's own Back. --back-links
puts the return link on each entry's number for a reader that is not Kindle.

What it will not do: change an entry, with one exception that has to be
asked for. --strip-keys removes a citation key left at the head of an entry
by the tool the manuscript was written in ("[@f03-r101]: Author ..."), and
says how many it removed. Otherwise: The text of each one is the
manuscript's, converted from Markdown without typographic "smartening"
(no curled quotes, no dashes made from hyphens). A number cited with no
entry is left as plain text and reported; an entry nobody cites is left out
and reported. Numbers inside a table that was drawn as a picture are part of
the picture; flatten-for-epub.js sets them again in a line under it, and
those are linked like any other.

    python3 add-references-to-epub-book.py --book content/<book>-epub \\
        --manuscript manuscript.md [--heading "References"]

The manuscript is Markdown with a "# References" section in which every
entry is an anchor line and a numbered paragraph:

    <a id="ref-12"></a>

    12. Author A, Author B. Title. Journal. 2020;1(2):3-4. <https://...>
"""
import argparse
import re
import subprocess
import sys
from html import escape

COMPONENT = re.compile(r'\n<div class="([^"]*)" data-header="([^"]*)"( data-level="(\d+)")?>')
CITE = re.compile(r'<sup class="cite">(.*?)</sup>', re.S)
KEY = re.compile(r'^\[@[\w.-]+\]:\s+')
ENTRY = re.compile(r'<a id="ref-(\d+)"></a>\s*\n\s*(\d+)\.\s+(.*?)(?=\n\s*<a id="ref-\d+"></a>|\Z)', re.S)


def read_entries(path, heading):
    text = open(path, encoding='utf8').read()
    at = text.find('\n# ' + heading)
    if at < 0:
        sys.exit('No "# %s" section in %s' % (heading, path))
    entries = {}
    for m in ENTRY.finditer(text[at:]):
        number = int(m.group(1))
        if number != int(m.group(2)):
            sys.exit('Entry anchored ref-%d is numbered %s' % (number, m.group(2)))
        if number in entries:
            sys.exit('Entry %d appears twice' % number)
        entries[number] = re.sub(r'\s+', ' ', m.group(3)).strip()
    return entries


def to_html(entries):
    """One pandoc run for all of them: each entry a paragraph led by a marker."""
    source = '\n\n'.join('REFMARK%dENDMARK %s' % (n, entries[n]) for n in sorted(entries))
    done = subprocess.run(
        ['pandoc', '-f', 'markdown-smart-auto_identifiers-fancy_lists-startnum-example_lists', '-t', 'html', '--wrap=none'],
        input=source, capture_output=True, text=True, check=True).stdout
    html = {}
    for m in re.finditer(r'<p>REFMARK(\d+)ENDMARK (.*?)</p>', done, re.S):
        body = m.group(2).strip()
        # pandoc marks an autolink with a class; a plain link is all it is
        body = re.sub(r'<a href="([^"]*)" class="uri">', r'<a href="\1">', body)
        html[int(m.group(1))] = body
    lost = sorted(set(entries) - set(html))
    if lost:
        sys.exit('pandoc did not return %d entries as paragraphs, first: %s' % (len(lost), lost[:8]))
    return html


def main():
    ap = argparse.ArgumentParser(description='Add the reference list to a flattened book and link its citations.')
    ap.add_argument('--book', required=True, help='directory holding the flattened index.html')
    ap.add_argument('--manuscript', required=True)
    ap.add_argument('--heading', default='References', help='the manuscript heading the list is under')
    ap.add_argument('--strip-keys', action='store_true',
                    help='remove a citation key that leads an entry ("[@f03-r101]: Author ..."): '
                         'the manuscript\'s own bookkeeping, not part of the reference')
    ap.add_argument('--back-links', action='store_true',
                    help='also link each entry back to its first citation. NOT for Kindle: it turns '
                         'every citation into a pop-up footnote')
    ap.add_argument('--after-class', default='references-notice',
                    help='class of the component the list goes after (the book\'s own References page)')
    args = ap.parse_args()

    entries = read_entries(args.manuscript, args.heading)
    stripped = 0
    if args.strip_keys:
        for n in entries:
            fresh = KEY.sub('', entries[n])
            if fresh != entries[n]:
                entries[n] = fresh
                stripped += 1
    html = to_html(entries)

    path = args.book.rstrip('/') + '/index.html'
    book = open(path, encoding='utf8').read()
    if 'class="reference"' in book:
        sys.exit('This book already has a reference list. Flatten it again first.')
    marks = list(COMPONENT.finditer(book))
    if not marks:
        sys.exit('No components found in ' + path)

    # Which part a component belongs to, and what to call its chapter.
    part_of = []
    current = None
    for m in marks:
        level = int(m.group(4) or 1)
        if level == 1:
            current = m.group(2)
        part_of.append(current)

    first_seen = {}      # number -> (component index, id of the citation)
    counts = {}
    no_entry = {}
    linked = 0
    pieces = []
    cursor = 0
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(book)
        segment = book[m.start():end]

        def link(match):
            nonlocal linked
            inner = match.group(1)
            if not re.fullmatch(r'[\d,;\s]+', inner):
                return match.group(0)

            def one(num):
                nonlocal linked
                n = int(num.group(0))
                if n not in html:
                    no_entry[n] = no_entry.get(n, 0) + 1
                    return num.group(0)
                counts[n] = counts.get(n, 0) + 1
                ident = 'cite-%d-%d' % (n, counts[n])
                if n not in first_seen:
                    first_seen[n] = (i, ident)
                linked += 1
                if args.back_links:
                    return '<a id="%s" href="#ref-%d">%d</a>' % (ident, n, n)
                return '<a href="#ref-%d">%d</a>' % (n, n)
            return '<sup class="cite">' + re.sub(r'\d+', one, inner) + '</sup>'

        pieces.append(book[cursor:m.start()])
        pieces.append(CITE.sub(link, segment))
        cursor = end
    pieces.append(book[cursor:])
    book = ''.join(pieces)

    # The list: a component for each part, a heading for each chapter.
    by_part = {}
    order = []
    for n, (i, ident) in first_seen.items():
        part = part_of[i]
        chapter = marks[i].group(2)
        if part not in by_part:
            by_part[part] = {}
            order.append((marks[i].start(), part))
        by_part[part].setdefault((i, chapter), []).append(n)
    blocks = []
    for _, part in sorted(order):
        out = ['<div class="chapter references endmatter" data-header="%s" data-level="2">' % part,
               '<h2 class="references-part">%s</h2>' % part]
        for (i, chapter) in sorted(by_part[part]):
            if chapter != part:
                out.append('<h3 class="references-chapter">%s</h3>' % chapter)
            for n in sorted(by_part[part][(i, chapter)]):
                if args.back_links:
                    out.append('<p class="reference" id="ref-%d"><a class="reference-number" href="#%s">%d.</a> %s</p>' % (
                        n, first_seen[n][1], n, html[n]))
                else:
                    out.append('<p class="reference" id="ref-%d"><span class="reference-number">%d.</span> %s</p>' % (
                        n, n, html[n]))
        out.append('</div>')
        blocks.append('\n'.join(out))

    # After the book's own References page.
    marks = list(COMPONENT.finditer(book))
    target = [k for k, m in enumerate(marks) if args.after_class in m.group(1).split()]
    if len(target) != 1:
        sys.exit('Wanted one component with class %s, found %d' % (args.after_class, len(target)))
    k = target[0]
    at = marks[k + 1].start() if k + 1 < len(marks) else book.rfind('\n</body>')
    book = book[:at] + '\n\n' + '\n\n'.join(blocks) + '\n' + book[at:]
    open(path, 'w', encoding='utf8').write(book)

    uncited = sorted(set(html) - set(first_seen))
    print('References added to ' + path)
    print('  entries in the manuscript   %d' % len(entries))
    print('  entries in the book         %d, in %d parts' % (len(first_seen), len(blocks)))
    print('  citation numbers linked     %d' % linked)
    if stripped:
        print('  citation keys removed       %d entries began with one, e.g. "[@f03-r101]: "' % stripped)
    keyed = sum(1 for n in entries if KEY.match(entries[n]))
    if keyed:
        print('  ENTRIES THAT BEGIN WITH A CITATION KEY  %d (--strip-keys removes them)' % keyed)
    if uncited:
        print('  entries nobody cites        %d, left out: %s' % (len(uncited), ', '.join(map(str, uncited))))
    if no_entry:
        print('  NUMBERS WITH NO ENTRY       %d, left as text: %s' % (len(no_entry), ', '.join(map(str, sorted(no_entry)))))
    return 1 if no_entry else 0


if __name__ == '__main__':
    sys.exit(main())
