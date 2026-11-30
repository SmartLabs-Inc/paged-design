#!/usr/bin/env node
//
// Build a reflowable EPUB 3 from book HTML.
//
// This reads the converter's output — the flat, semantic HTML — and NOT the
// designed HTML that `design-pass.js` writes. That is deliberate and it is the
// one thing to understand about this script.
//
// A print page and a reflowing screen want opposite things. The design pass
// splits an opening paragraph in two so the first three lines can be locked to
// the heading above them; it wraps headings in boxes that must not break; it
// plants zero-height running heads. All of that is scaffolding for a page of a
// fixed size. On a phone, in a font the reader chose, at a size they chose,
// there is no such page: the split paragraph becomes two paragraphs with a gap
// down the middle of a sentence, and the keep boxes are noise.
//
// So the two formats fork from the same source and never from each other:
//
//     restyled .docx → docx-to-book.js → book HTML
//                                          ├── design-pass.js → PDF
//                                          └── make-epub.js   → EPUB
//
// Everything the print book expresses in page geometry, the EPUB expresses in
// document structure — which is why the closed style vocabulary in the
// manuscript matters more here than anywhere else.
//
// One exception, and it has its own script. A book that has been through
// proof correction carries its corrections in the designed copy and nowhere
// else. `flatten-for-epub.js` takes that copy back to the shape this script
// reads; build from its output, still never from the designed book itself.
'use strict'

const fs = require('fs')
const path = require('path')
const { parseArgs, slugify } = require('./common')
const { writeZip } = require('./lib/zip')

const args = parseArgs(process.argv)

if (args.help || !args.content) {
  console.log([
    'Usage: node make-epub.js --content <dir> [--out <file>] [--title <t>] [--author <a>]',
    '',
    '  --content <dir>   Book directory holding index.html, as written by',
    '                    docx-to-book.js or md-to-book.js. Use the converter',
    '                    output, not the output of design-pass.js.',
    '  --out <file>      Output .epub. Default: <content>/<dir-name>.epub',
    '  --title <t>       Override the title read from the book HTML.',
    '  --author <a>      Override the author read from the book HTML.',
    '  --lang <code>     Language code. Default: read from <html lang>, else en.',
    '  --css <file>      Stylesheet to use instead of the built-in one. Fonts it',
    '                    names as url(../fonts/<file>) are embedded from --fonts.',
    '  --fonts <dir>     Where those font files are. Default: fonts/ in the repo.',
    '  --publisher <p>   Publisher, for the package metadata.',
    '  --isbn <n>        The ISBN of THIS edition. Not the print ISBN.',
    '  --description <d> One paragraph for the store listing.',
    '',
    'Splits the book at its page components, writes one XHTML file per',
    'component, and builds the navigation from the headings inside them.'
  ].join('\n'))
  process.exit(args.help ? 0 : 1)
}

// ---------------------------------------------------------------------------
// Reading the book HTML
// ---------------------------------------------------------------------------

const VOID = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr']

function components (body) {
  const out = []
  const open = /<div\b([^>]*)>/g
  let match
  while ((match = open.exec(body)) !== null) {
    const classes = /\bclass="([^"]*)"/.exec(match[1])
    if (!classes) continue
    const names = classes[1].split(/\s+/)
    const known = ['title-page', 'copyright-page', 'contents-page', 'chapter',
      'frontmatter', 'endmatter', 'part', 'index']
    if (!names.some(function (n) { return known.indexOf(n) !== -1 })) continue
    // Only top-level components: find this div's end and skip past it.
    const end = matchingClose(body, match.index)
    if (end === -1) continue
    const header = /\bdata-header="([^"]*)"/.exec(match[1])
    out.push({
      classes: names,
      title: header ? decode(header[1]) : '',
      html: body.slice(match.index, end)
    })
    open.lastIndex = end
  }
  return out
}

function matchingClose (html, from) {
  const tag = /<(\/?)div\b[^>]*>/g
  tag.lastIndex = from
  let depth = 0
  let match
  while ((match = tag.exec(html)) !== null) {
    if (match[1] === '/') {
      depth -= 1
      if (depth === 0) return tag.lastIndex
    } else depth += 1
  }
  return -1
}

function decode (text) {
  return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
}

function escapeXml (text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ---------------------------------------------------------------------------
// HTML to XHTML
// ---------------------------------------------------------------------------
// EPUB is parsed as XML, so anything a browser forgives — an unclosed <br>, a
// bare ampersand, a named entity that is not one of the five XML knows — is a
// hard failure in a reader rather than a rendering quirk.

const NAMED = { amp: '&amp;', lt: '&lt;', gt: '&gt;', quot: '&quot;', apos: '&apos;' }
const ENTITIES = {
  nbsp: 160, ndash: 8211, mdash: 8212, lsquo: 8216, rsquo: 8217, ldquo: 8220,
  rdquo: 8221, hellip: 8230, times: 215, deg: 176, plusmn: 177, micro: 181,
  alpha: 945, beta: 946, gamma: 947, delta: 948, kappa: 954, lambda: 955,
  mu: 956, pi: 960, sigma: 963, tau: 964, omega: 969, trade: 8482, copy: 169,
  reg: 174, prime: 8242, Prime: 8243, larr: 8592, rarr: 8594, harr: 8596,
  le: 8804, ge: 8805, ne: 8800, asymp: 8776, minus: 8722, bull: 8226
}

function toXhtml (fragment) {
  let out = fragment

  // Entities first, before anything else touches an ampersand.
  out = out.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, function (all, name) {
    if (NAMED[name]) return all
    if (ENTITIES[name] !== undefined) return '&#' + ENTITIES[name] + ';'
    return '&amp;' + name + ';'
  })
  // A bare ampersand that is not the start of any entity at all.
  out = out.replace(/&(?!#?[a-zA-Z0-9]+;)/g, '&amp;')

  // Close the void elements.
  VOID.forEach(function (name) {
    out = out.replace(new RegExp('<' + name + '\\b([^>]*?)\\s*/?>', 'gi'), function (all, attrs) {
      return '<' + name + attrs.replace(/\s+$/, '') + ' />'
    })
  })

  // Boolean attributes need a value in XML — but only inside a tag. Matching
  // them in the text corrupts the book: this rewrote every occurrence of the
  // word "selected" in running prose to selected="selected".
  out = out.replace(/<([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g,
    function (all, name, attrs) {
      // And only as an attribute's name, never inside another one's value.
      // A figure described as delivering mRNA "to selected T cells" had its
      // description rewritten the same way, and the file would not parse.
      const fixed = attrs.replace(
        /("[^"]*"|'[^']*')|(^|\s)(checked|selected|disabled|hidden|multiple|readonly)(?=\s|$)/g,
        function (whole, quoted, lead, flag) {
          return quoted !== undefined ? whole : lead + flag + '="' + flag + '"'
        })
      return '<' + name + fixed + '>'
    })
  return out
}

// ---------------------------------------------------------------------------
// The stylesheet
// ---------------------------------------------------------------------------
// Deliberately small. A reflowable book should carry structure and let the
// reader's device decide measure, size and margin; every length here that
// could be absolute is relative so it survives being overridden.

const CSS = `/* Advanced reference book — reflowable styles.
   Sizes are relative on purpose: the reader picked the base size, not us. */
html { font-size: 100%; }
body { margin: 0 5%; line-height: 1.5; font-family: serif; widows: 2; orphans: 2; }

h1, h2, h3, h4, h5, h6 { font-family: sans-serif; line-height: 1.25; page-break-after: avoid;
  break-after: avoid; -webkit-hyphens: none; hyphens: none; }
h1 { font-size: 1.6em; margin: 1.2em 0 0.6em; }
h2 { font-size: 1.3em; margin: 1.4em 0 0.5em; border-top: 2px solid #157a78; padding-top: 0.4em; }
h3 { font-size: 1.12em; margin: 1.2em 0 0.4em; color: #0d2035; }
h4 { font-size: 1em; margin: 1em 0 0.3em; }
h5 { font-size: 1em; margin: 1.3em 0 0.2em; color: #0d2035; }

p { margin: 0 0 0.7em; text-indent: 0; }
p.standfirst { font-style: italic; color: #333; margin-bottom: 1em; }
p.title-page-subtitle { font-size: 1.1em; font-style: italic; }
p.title-page-author { font-size: 1.05em; margin-top: 1.5em; }

/* The entry name carries a number in print. On screen it is the heading. */
h5 .entry-number { display: inline-block; background: #157a78; color: #fff;
  font-size: 0.75em; padding: 0 0.4em; margin-right: 0.4em; border-radius: 2px; }

sup.cite, sup { font-size: 0.72em; line-height: 0; vertical-align: super; }

ol.references { font-size: 0.9em; padding-left: 1.4em; }
ol.references li { margin-bottom: 0.35em; }
p.reference-section { font-size: 0.78em; letter-spacing: 0.08em; text-transform: uppercase;
  font-family: sans-serif; color: #555; margin: 1.4em 0 0.4em; }

ul.index-list { list-style: none; padding: 0; font-size: 0.92em; }
ul.index-list li { margin: 0 0 0.2em; }
h2.index-letter { border: 0; background: #157a78; color: #fff; display: inline-block;
  padding: 0.05em 0.5em; font-size: 1em; margin: 1.2em 0 0.4em; }

ul.bullets { padding-left: 1.3em; }

/* A wide table cannot reflow, so let it scroll rather than clip. */
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.82em; margin: 1em 0; }
th { background: #0d2035; color: #fff; text-align: left; font-family: sans-serif;
  font-size: 0.92em; padding: 0.4em 0.5em; }
td { padding: 0.4em 0.5em; border-bottom: 1px solid #dde3e6; vertical-align: top; }
tr:nth-child(even) td { background: #f5f7f8; }
`

// ---------------------------------------------------------------------------

const contentDir = path.resolve(args.content)
const stylesheet = args.css ? fs.readFileSync(path.resolve(args.css), 'utf8') : CSS
const fontDir = path.resolve(args.fonts || path.join(__dirname, '..', '..', '..', '..', 'fonts'))
const indexFile = path.join(contentDir, 'index.html')
if (!fs.existsSync(indexFile)) {
  console.error('No index.html in ' + contentDir)
  process.exit(1)
}

const html = fs.readFileSync(indexFile, 'utf8')
const bodyStart = html.indexOf('<body>')
const body = html.slice(bodyStart + 6, html.lastIndexOf('</body>'))
const lang = args.lang || (/<html[^>]*\blang="([^"]*)"/.exec(html) || [])[1] || 'en'

const parsed = components(body)
if (!parsed.length) {
  console.error('No page components found — is this book HTML?')
  process.exit(1)
}

const titleFromPage = (/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(
  (parsed.filter(function (c) { return c.classes.indexOf('title-page') !== -1 })[0] || {}).html || ''
) || [])[1]
const authorFromPage = (/<p class="title-page-author">([\s\S]*?)<\/p>/.exec(body) || [])[1]

const title = args.title || decode((titleFromPage || path.basename(contentDir)).replace(/<[^>]+>/g, '').trim())
const author = args.author || decode((authorFromPage || '').replace(/<[^>]+>/g, '').trim())

// One file per component. The contents page goes: an EPUB has real navigation,
// and a list of print page numbers is worse than no list at all.
const files = []
const navPoints = []
const images = {}
let counter = 0
// Where the contents stood in the book. The navigation document goes there
// in the reading order, so a reader paging from the front meets a contents.
let contentsAt = -1

parsed.forEach(function (component) {
  if (component.classes.indexOf('contents-page') !== -1) { contentsAt = files.length; return }
  counter += 1
  const name = 'text/' + String(counter).padStart(3, '0') + '-' +
    (slugify(component.title || component.classes[1] || 'section') || 'section') + '.xhtml'

  // Strip the two structural wrappers the print themes need; on screen they
  // only get in the way of the reader's own margins.
  // The closing three go only if the opening three were there: a component
  // that simply ends in three closing tags (a list inside a figure inside a
  // section) lost them once, and the file was no longer XML.
  let inner = component.html
  if (/^<div\b[^>]*>\s*<div>\s*<div>/.test(inner) && /<\/div>\s*<\/div>\s*<\/div>\s*$/.test(inner)) {
    inner = inner
      .replace(/^<div\b[^>]*>\s*<div>\s*<div>/, '')
      .replace(/<\/div>\s*<\/div>\s*<\/div>\s*$/, '')
  }
  inner = inner
    .replace(/<h6 class="run-head">[\s\S]*?<\/h6>/g, '')
    .replace(/<div class="keep-lead[^"]*">([\s\S]*?)<\/div>/g, '$1')
  inner = inner.replace(/<table/g, '<div class="table-wrap"><table')
    .replace(/<\/table>/g, '</table></div>')

  // Pictures sit beside the text files' directory, not inside it.
  inner = inner.replace(/(<img\b[^>]*?\bsrc=")(?!\w+:|\/|\.\.\/)([^"]+)"/g, function (all, lead, src) {
    images[src] = true
    return lead + '../' + src + '"'
  })

  const children = sectionsIn(inner)
  const level = Number((/\bdata-level="(\d+)"/.exec(component.html.slice(0, component.html.indexOf('>'))) || [])[1] || 1)
  inner = inner.replace(/\sdata-(?:nav|level|header)="[^"]*"/g, '')

  const heading = component.title || title
  files.push({
    name: name,
    data: '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="' +
      lang + '" lang="' + lang + '">\n<head>\n  <title>' + escapeXml(heading) +
      '</title>\n  <link rel="stylesheet" type="text/css" href="../styles/book.css" />\n' +
      '</head>\n<body epub:type="' +
      (component.classes.indexOf('frontmatter') !== -1 ? 'frontmatter'
        : component.classes.indexOf('endmatter') !== -1 ? 'backmatter' : 'bodymatter') +
      '">\n' + toXhtml(inner) + '\n</body>\n</html>\n',
    classes: component.classes
  })

  navPoints.push({ href: name, title: heading, children: children, level: level })
})

// ---------------------------------------------------------------------------
// Links that cross a document boundary
// ---------------------------------------------------------------------------
// The print book is one HTML file, so a citation is written `href="#ref-123"`
// and lands. An EPUB is one file per component, and in an EPUB `#ref-123`
// means *this document* — so every one of the 6,867 citations pointed at
// nothing, and so did every index entry. A reader tapping a reference number
// got no response at all, which is the same complaint the Word route drew.
//
// Nothing has to change in the book: the targets all exist, they are just in
// a different file, so each fragment link is given the file its target is in.

// One id can only live in one place. The converter leaves an empty anchor at
// the end of each component for the component that follows, so the References
// section's id exists twice: once on that anchor, at the foot of the index,
// and once on the heading itself. In one HTML file the first one wins and the
// link lands on the wrong section; in an EPUB it is also invalid. The empty
// anchor is the one to drop, and only where something real carries the id.

const holders = {}
files.forEach(function (file) {
  let match
  const id = /\bid="([^"]+)"/g
  while ((match = id.exec(file.data)) !== null) {
    holders[match[1]] = (holders[match[1]] || 0) + 1
  }
})

let duplicates = 0
files.forEach(function (file) {
  file.data = file.data.replace(/<a id="([^"]+)"><\/a>\s*/g, function (all, target) {
    if ((holders[target] || 0) < 2) return all
    holders[target] -= 1
    duplicates += 1
    return ''
  })
})

const homeOf = {}
files.forEach(function (file) {
  const base = file.name.replace(/^text\//, '')
  let match
  const id = /\bid="([^"]+)"/g
  while ((match = id.exec(file.data)) !== null) {
    if (homeOf[match[1]] === undefined) homeOf[match[1]] = base
  }
})

let retargeted = 0
let unresolved = 0
files.forEach(function (file) {
  const base = file.name.replace(/^text\//, '')
  file.data = file.data.replace(/href="#([^"]+)"/g, function (all, target) {
    const home = homeOf[decodeURIComponent(target)] || homeOf[target]
    if (!home) { unresolved += 1; return all }
    if (home === base) return all
    retargeted += 1
    return 'href="' + home + '#' + target + '"'
  })
})

// Second-level navigation: the section heads inside a component.
function sectionsIn (fragment) {
  const found = []
  // A heading marked `data-nav` is a navigation point whatever its level; a
  // book that marks none gets its second-level headings, as before.
  const marked = /<h[1-6]\b([^>]*\bdata-nav\b[^>]*)>([\s\S]*?)<\/h[1-6]>/g
  let match
  while ((match = marked.exec(fragment)) !== null) {
    const id = (/\bid="([^"]*)"/.exec(match[1]) || [])[1]
    if (id) found.push({ id: id, text: decode(match[2].replace(/<[^>]+>/g, '').trim()) })
  }
  if (found.length || /\bdata-nav\b/.test(fragment)) return found
  const heading = /<h2\b([^>]*)>([\s\S]*?)<\/h2>/g
  while ((match = heading.exec(fragment)) !== null) {
    if (/\bclass="[^"]*\bindex-letter\b/.test(match[1])) continue
    const id = (/\bid="([^"]*)"/.exec(match[1]) || [])[1]
    if (!id) continue
    found.push({ id: id, text: decode(match[2].replace(/<[^>]+>/g, '').trim()) })
  }
  return found
}

// A component marked level 2 belongs to the level-1 component before it: a
// section to its part. That gives part, section, topic — three levels, which
// is as deep as a reader's contents panel shows usefully.
const tree = []
navPoints.forEach(function (point) {
  const node = {
    href: point.href,
    title: point.title,
    items: point.children.map(function (c) { return { href: point.href + '#' + c.id, title: c.text, items: [] } })
  }
  if (point.level > 1 && tree.length) tree[tree.length - 1].items.push(node)
  else tree.push(node)
})

function navItems (items, indent) {
  return items.map(function (item) {
    const inner = item.items.length
      ? '\n' + indent + '  <ol>\n' + navItems(item.items, indent + '    ') + '\n' + indent + '  </ol>\n' + indent
      : ''
    return indent + '<li><a href="' + item.href + '">' + escapeXml(item.title) + '</a>' + inner + '</li>'
  }).join('\n')
}

const firstBody = files.filter(function (f) {
  return f.classes.indexOf('frontmatter') === -1 && f.classes.indexOf('title-page') === -1
})[0] || files[0]

const nav = '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="' +
  lang + '" lang="' + lang + '">\n<head>\n  <title>Contents</title>\n' +
  '  <link rel="stylesheet" type="text/css" href="styles/book.css" />\n</head>\n<body>\n' +
  '  <nav epub:type="toc" id="toc">\n  <h1>Contents</h1>\n  <ol>\n' + navItems(tree, '    ') +
  '\n  </ol>\n  </nav>\n' +
  // Where a reader's "go to" menu lands: the contents, and the start of the text.
  '  <nav epub:type="landmarks" id="landmarks" hidden="hidden">\n  <h2>Guide</h2>\n  <ol>\n' +
  '    <li><a epub:type="toc" href="nav.xhtml#toc">Contents</a></li>\n' +
  '    <li><a epub:type="bodymatter" href="' + firstBody.name + '">Start of the text</a></li>\n' +
  '  </ol>\n  </nav>\n</body>\n</html>\n'

const identifier = 'urn:uuid:' + require('crypto')
  .createHash('sha1').update(title + '|' + author).digest('hex')
  .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')
const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z')

const manifest = files.map(function (file, i) {
  return '    <item id="t' + (i + 1) + '" href="' + file.name + '" media-type="application/xhtml+xml"/>'
}).join('\n')

// The contents takes its place in the reading order where the print contents
// stood; a book without one gets it after the front matter it has.
const order = files.map(function (file, i) { return '    <itemref idref="t' + (i + 1) + '"/>' })
order.splice(contentsAt === -1 ? Math.min(1, order.length) : contentsAt, 0, '    <itemref idref="nav"/>')
const spine = order.join('\n')

// Pictures and fonts.
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' }
const cover = (/<meta name="cover" content="([^"]+)"/.exec(html) || [])[1]
if (cover) images[cover] = true
const assets = []
Object.keys(images).forEach(function (src, i) {
  const file = path.join(contentDir, src)
  if (!fs.existsSync(file)) { console.error('  WARNING: picture not found: ' + src); return }
  assets.push({
    name: src,
    data: fs.readFileSync(file),
    item: '    <item id="img' + (i + 1) + '" href="' + src + '" media-type="' +
      (TYPES[path.extname(src).slice(1).toLowerCase()] || 'application/octet-stream') + '"' +
      (src === cover ? ' properties="cover-image"' : '') + '/>'
  })
})
const fonts = []
stylesheet.replace(/url\(\s*["']?\.\.\/fonts\/([^"')]+)["']?\s*\)/g, function (all, name) {
  if (fonts.indexOf(name) === -1) fonts.push(name)
  return all
})
fonts.forEach(function (name, i) {
  const file = path.join(fontDir, name)
  if (!fs.existsSync(file)) { console.error('  WARNING: font not found: ' + name); return }
  assets.push({
    name: 'fonts/' + name,
    data: fs.readFileSync(file),
    item: '    <item id="font' + (i + 1) + '" href="fonts/' + name + '" media-type="' +
      (/\.otf$/i.test(name) ? 'font/otf' : /\.woff2$/i.test(name) ? 'font/woff2' : /\.woff$/i.test(name) ? 'font/woff' : 'font/ttf') + '"/>'
  })
})

// An ISBN is this edition's or nobody's. Given one, it is the identifier;
// without one the book is identified by a number made from its title.
const isbn = args.isbn ? String(args.isbn).replace(/[^0-9Xx]/g, '') : ''

const opf = '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="' + lang + '">\n' +
  '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n' +
  '    <dc:identifier id="pub-id">' + (isbn ? 'urn:isbn:' + isbn : identifier) + '</dc:identifier>\n' +
  '    <dc:title>' + escapeXml(title) + '</dc:title>\n' +
  '    <dc:language>' + lang + '</dc:language>\n' +
  (author ? '    <dc:creator>' + escapeXml(author) + '</dc:creator>\n' : '') +
  (args.publisher ? '    <dc:publisher>' + escapeXml(String(args.publisher)) + '</dc:publisher>\n' : '') +
  (args.description ? '    <dc:description>' + escapeXml(String(args.description)) + '</dc:description>\n' : '') +
  '    <meta property="dcterms:modified">' + modified + '</meta>\n' +
  // What a reader with a screen reader or a store's accessibility panel is
  // told. Each line is true of what this script writes and no more.
  '    <meta property="schema:accessMode">textual</meta>\n' +
  (assets.some(function (a) { return /^images\//.test(a.name) }) ? '    <meta property="schema:accessMode">visual</meta>\n' : '') +
  '    <meta property="schema:accessModeSufficient">textual</meta>\n' +
  '    <meta property="schema:accessibilityFeature">structuralNavigation</meta>\n' +
  '    <meta property="schema:accessibilityFeature">tableOfContents</meta>\n' +
  '    <meta property="schema:accessibilityFeature">readingOrder</meta>\n' +
  '    <meta property="schema:accessibilityHazard">none</meta>\n' +
  (cover ? '    <meta name="cover" content="img' + (Object.keys(images).indexOf(cover) + 1) + '"/>\n' : '') +
  '  </metadata>\n  <manifest>\n' +
  '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n' +
  '    <item id="css" href="styles/book.css" media-type="text/css"/>\n' +
  manifest + '\n' + assets.map(function (a) { return a.item }).join('\n') +
  '\n  </manifest>\n  <spine>\n' + spine + '\n  </spine>\n</package>\n'

const entries = [
  // The mimetype must be first and uncompressed, or a reader will not open it.
  { name: 'mimetype', data: 'application/epub+zip', store: true },
  {
    name: 'META-INF/container.xml',
    data: '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
      '  <rootfiles>\n    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n' +
      '  </rootfiles>\n</container>\n'
  },
  { name: 'OEBPS/content.opf', data: opf },
  { name: 'OEBPS/nav.xhtml', data: nav },
  { name: 'OEBPS/styles/book.css', data: stylesheet }
]
files.forEach(function (file) { entries.push({ name: 'OEBPS/' + file.name, data: file.data }) })
// Already compressed, all of them: stored as they are.
assets.forEach(function (asset) { entries.push({ name: 'OEBPS/' + asset.name, data: asset.data, store: true }) })

const outFile = path.resolve(args.out || path.join(contentDir, path.basename(contentDir) + '.epub'))
fs.writeFileSync(outFile, writeZip(entries))

const size = fs.statSync(outFile).size
console.log('Wrote ' + path.relative(process.cwd(), outFile) + ' — ' + files.length +
  ' documents, ' + (size / 1024).toFixed(0) + ' KB')
console.log('  links pointed at the document holding their target: ' + retargeted)
console.log('  pictures ' + assets.filter(function (a) { return /^images\//.test(a.name) }).length +
  ', fonts ' + assets.filter(function (a) { return /^fonts\//.test(a.name) }).length +
  (isbn ? ', ISBN ' + isbn : ', no ISBN (identified by a generated number)'))
if (duplicates) console.log('  duplicate ids removed from empty anchors: ' + duplicates)
if (unresolved) console.log('  WARNING: ' + unresolved + ' fragment links whose target is in no document')
console.log('  title  ' + title)
if (author) console.log('  author ' + author)
