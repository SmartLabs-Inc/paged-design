#!/usr/bin/env python3
"""
Structural checks on an EPUB, for when EPUBCheck cannot be run.

This REPORTS. It changes nothing. It is not EPUBCheck and does not replace
it: it knows nothing of the content model (which element may hold which).
It checks the things that stop a file opening or leave a reader stranded,
and that a build can get wrong without anyone seeing:

    container   mimetype is the first entry, stored, and says epub+zip;
                META-INF/container.xml names a package that exists
    package     every manifest item is in the archive, every file in the
                archive is in the manifest, every spine item is in the
                manifest, there is exactly one nav document, the cover
                image exists, the identifier, title, language and
                modified date are present
    documents   every XHTML file parses as XML (one unclosed tag and some
                readers show a blank chapter); ids are unique in a file
    links       every internal link lands on a file in the archive, and on
                an id that file has; every image, stylesheet and font that
                is referred to is there
    navigation  every entry of the nav document resolves, and every spine
                document can be reached from it or is linear

    python3 check-epub.py book.epub [--list]
"""
import argparse
import re
import sys
import zipfile
from posixpath import dirname, join, normpath
from urllib.parse import unquote, urldefrag
from xml.etree import ElementTree

XHTML = '{http://www.w3.org/1999/xhtml}'


def main():
    ap = argparse.ArgumentParser(description='Structural checks on an EPUB.')
    ap.add_argument('epub')
    ap.add_argument('--list', action='store_true', help='also list the spine')
    args = ap.parse_args()

    faults = []
    notes = []

    def fault(text):
        faults.append(text)

    z = zipfile.ZipFile(args.epub)
    names = z.namelist()
    files = set(n for n in names if not n.endswith('/'))

    # container
    first = z.infolist()[0]
    if first.filename != 'mimetype':
        fault('mimetype is not the first entry in the archive')
    elif first.compress_type != zipfile.ZIP_STORED:
        fault('mimetype is compressed; it must be stored')
    elif z.read('mimetype') != b'application/epub+zip':
        fault('mimetype does not read application/epub+zip exactly')
    if 'META-INF/container.xml' not in files:
        fault('no META-INF/container.xml')
        return report(args, faults, notes)
    container = z.read('META-INF/container.xml').decode('utf8')
    found = re.search(r'full-path="([^"]+)"', container)
    if not found or found.group(1) not in files:
        fault('container.xml names a package that is not in the archive')
        return report(args, faults, notes)
    opf = found.group(1)
    base = dirname(opf)

    # package
    try:
        package = ElementTree.fromstring(z.read(opf))
    except ElementTree.ParseError as error:
        fault('%s is not well-formed: %s' % (opf, error))
        return report(args, faults, notes)
    ns = {'opf': 'http://www.idpf.org/2007/opf', 'dc': 'http://purl.org/dc/elements/1.1/'}
    for need in ('dc:identifier', 'dc:title', 'dc:language'):
        if package.find('opf:metadata/' + need, ns) is None:
            fault('package has no ' + need)
    if not any(m.get('property') == 'dcterms:modified' for m in package.findall('opf:metadata/opf:meta', ns)):
        fault('package has no dcterms:modified')
    manifest = {}
    for item in package.findall('opf:manifest/opf:item', ns):
        path = normpath(join(base, unquote(item.get('href'))))
        manifest[item.get('id')] = (path, item.get('media-type'), item.get('properties') or '')
        if path not in files:
            fault('manifest lists %s, which is not in the archive' % path)
    listed = set(v[0] for v in manifest.values())
    for name in sorted(files - listed - {'mimetype', 'META-INF/container.xml', opf}):
        if not name.startswith('META-INF/'):
            fault('%s is in the archive and not in the manifest' % name)
    navs = [v[0] for v in manifest.values() if 'nav' in v[2].split()]
    if len(navs) != 1:
        fault('%d nav documents, wanted 1' % len(navs))
    covers = [v[0] for v in manifest.values() if 'cover-image' in v[2].split()]
    if len(covers) > 1:
        fault('more than one cover image')
    notes.append('cover image: ' + (covers[0] if covers else 'none'))
    spine = []
    for ref in package.findall('opf:spine/opf:itemref', ns):
        if ref.get('idref') not in manifest:
            fault('spine names %s, which is not in the manifest' % ref.get('idref'))
        else:
            spine.append(manifest[ref.get('idref')][0])
    if not spine:
        fault('the spine is empty')

    # documents
    ids = {}
    trees = {}
    for path, kind, _ in manifest.values():
        if kind != 'application/xhtml+xml' or path not in files:
            continue
        try:
            trees[path] = ElementTree.fromstring(z.read(path))
        except ElementTree.ParseError as error:
            fault('%s is not well-formed: %s' % (path, error))
            continue
        seen = {}
        for el in trees[path].iter():
            ident = el.get('id')
            if ident:
                seen[ident] = seen.get(ident, 0) + 1
        ids[path] = set(seen)
        doubled = sorted(k for k, count in seen.items() if count > 1)
        if doubled:
            fault('%s: %d ids used more than once (%s)' % (path, len(doubled), ', '.join(doubled[:5])))

    # links and resources
    links = dead = pictures = 0
    for path, tree in trees.items():
        here = dirname(path)
        for el in tree.iter():
            for attr in ('href', 'src', '{http://www.w3.org/1999/xlink}href'):
                value = el.get(attr)
                if not value or re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', value):
                    continue
                target, fragment = urldefrag(value)
                where = normpath(join(here, unquote(target))) if target else path
                if attr == 'src' or el.tag == XHTML + 'link':
                    pictures += 1
                    if where not in files:
                        fault('%s refers to %s, which is not in the archive' % (path, where))
                    elif where not in listed:
                        fault('%s refers to %s, which is not in the manifest' % (path, where))
                    continue
                links += 1
                if where not in files:
                    dead += 1
                    fault('%s links to %s, which is not in the archive' % (path, value))
                elif fragment and where in ids and unquote(fragment) not in ids[where]:
                    dead += 1
                    fault('%s links to %s: no such id there' % (path, value))
    notes.append('%d internal links, %d dead; %d pictures, stylesheets and other resources referred to' % (links, dead, pictures))

    # stylesheets: fonts and images they name
    for path, kind, _ in manifest.values():
        if kind == 'text/css' and path in files:
            css = z.read(path).decode('utf8')
            for ref in re.findall(r'url\(\s*["\']?([^"\')]+)["\']?\s*\)', css):
                if ref.startswith('data:'):
                    continue
                where = normpath(join(dirname(path), ref))
                if where not in files:
                    fault('%s names %s, which is not in the archive' % (path, where))

    # navigation
    if len(navs) == 1 and navs[0] in trees:
        reached = set()
        entries = 0
        for el in trees[navs[0]].iter(XHTML + 'a'):
            href = el.get('href')
            if not href:
                continue
            entries += 1
            target, _ = urldefrag(href)
            reached.add(normpath(join(dirname(navs[0]), unquote(target))) if target else navs[0])
        unreached = [p for p in spine if p not in reached and p != navs[0]]
        notes.append('%d entries in the navigation; %d of %d spine documents are named in it' % (
            entries, len(spine) - len(unreached), len(spine)))
        for p in unreached:
            notes.append('  not named in the navigation: ' + p)

    notes.insert(0, '%d files in the archive, %d in the manifest, %d in the spine' % (len(files), len(manifest), len(spine)))
    if args.list:
        for p in spine:
            notes.append('  spine: %s  (%d bytes)' % (p, z.getinfo(p).file_size))
    return report(args, faults, notes)


def report(args, faults, notes):
    print(args.epub)
    for line in notes:
        print(line)
    print('')
    print('%d faults' % len(faults))
    for line in faults[:60]:
        print('  ' + line)
    return 1 if faults else 0


if __name__ == '__main__':
    sys.exit(main())
