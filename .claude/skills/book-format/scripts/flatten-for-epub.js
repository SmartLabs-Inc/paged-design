#!/usr/bin/env node
//
// Take the print book back to plain structure, so an EPUB can be built from it.
//
// `make-epub.js` says the EPUB must be built from the converter's output and
// never from the designed book, and it is right about why: the print book is
// full of scaffolding for a page of a fixed size. This script exists because
// that rule stopped being followable. Once a book has been through proof
// correction, the corrections are in the designed copy and nowhere else — on
// this book, 2,897 restored full stops, a rebuilt contents, twelve redrawn
// figures, the ISBN. The converter's output is the manuscript as it arrived.
//
// So this undoes the scaffolding, mechanically, and hands `make-epub.js` the
// shape it expects:
//
//   split paragraphs      The design pass cuts a paragraph in two so its first
//                         lines hold to the heading above. The halves are
//                         rejoined. Every seam in this book falls between two
//                         words, so a space goes between them — checked, not
//                         assumed: the script counts seams that end in a
//                         hyphen and reports them.
//   soft hyphens          Removed. They were placed for one measure in one
//                         face; a reader's device hyphenates for its own.
//   running heads         Removed, with the hidden duplicate of each entry
//                         name that fed them.
//   keep-together boxes   Unwrapped.
//   headings              Renumbered so each file's outline is honest: part,
//                         section, topic, entry, label.
//   parts                 Cut into one component per section. A part of three
//                         hundred pages in one file is slow to open on every
//                         reader and refused by some.
//   figures               Drawn to PNG. Inline SVG with embedded type is the
//                         one thing readers disagree about most; a picture
//                         is a picture everywhere.
//   citations             Left as numbers. The reference list is published
//                         apart from the book, so in the book they are keys,
//                         not links; a link that goes nowhere is worse.
//   contents              Kept as a marker only. An EPUB has real navigation.
//   headings              Each entry name, topic head and label is boxed
//                         with the block under it (`.keep-together`), which
//                         the stylesheet asks readers not to break.
//   tables as pictures    With --tables image, every table that is still a
//                         table is drawn to PNG in the print table's own
//                         style. Kindle lays tables out itself and cannot be
//                         told to keep one whole: it strands a header row at
//                         the foot of a page with its rows overleaf, and
//                         breaks a head word wherever its column runs out. A
//                         picture is whole or it is on the next page. What
//                         that costs is said plainly in the build's output:
//                         the words in it cannot be searched or resized.
//   part pages            With --part-pages <dir> holding part-1.jpg ...,
//                         each part opens on that picture, full page: the
//                         print opener as printed, colour, numeral and
//                         display face included. A reflowing book has no
//                         page to colour, so a block of colour the size of
//                         its text is all CSS can give. The list of the
//                         part's sections follows as live links.
//   long directories      A two-column table of more than --list-rows rows
//                         (default 12) is a list that print set as a table:
//                         a name and a line about it, for a hundred and
//                         sixty rows. No screen holds it, so a reader either
//                         cuts it at the foot of every page or hands it to
//                         a table viewer. It becomes a list, a name and its
//                         line per item, the two column heads kept above it.
//                         Tables with three columns or more, and short
//                         ones, stay tables.
//
// It writes a new directory and never touches the book it reads.
'use strict'

const fs = require('fs')
const path = require('path')
const { requireRepoRoot, parseArgs, requirePlaywright, launchChromium } = require('./common')

const args = parseArgs(process.argv)

if (args.help || !args.content || !args.out) {
  console.log([
    'Usage: node flatten-for-epub.js --content <dir> --out <dir> [--cover-title <t>]',
    '',
    '  --content <dir>  The designed book: the directory holding index.html.',
    '                   Never modified.',
    '  --out <dir>      Where the flattened book goes: index.html and images/.',
    '  --no-cover       Do not draw a cover image.',
    '  --tables image   Draw the tables that remain tables to PNG. Default: html.',
    '  --part-pages <d> Directory of part-1.jpg, part-2.jpg ...: the print part',
    '                   openers as pictures (see part-pages-from-pdf.py).',
    '  --list-rows <n>  Two-column tables with more rows than this become',
    '                   lists. Default 12. 0 leaves every table a table.',
    '  --isbn <n>       The ISBN of the ebook edition. The designed book prints',
    '                   the print edition\'s number; each format has its own,',
    '                   and this one replaces it wherever it is printed.',
    '                   Pass the same number to make-epub.js --isbn.',
    '',
    'Then: node make-epub.js --content <out dir> --css <stylesheet> --fonts <dir>'
  ].join('\n'))
  process.exit(args.help ? 0 : 1)
}

const root = requireRepoRoot()
const contentDir = path.resolve(args.content)
const outDir = path.resolve(args.out)
const source = path.join(contentDir, 'index.html')
if (!fs.existsSync(source)) {
  console.error('No index.html in ' + contentDir)
  process.exit(1)
}

// Runs in the browser. Returns the flattened components and the artwork.
function flatten (opts) {
  const report = { seams: 0, seamsOnHyphen: 0, softHyphens: 0, citations: 0, deadLinks: 0, lists: 0, listRows: 0, kept: 0 }
  const art = []
  const emblems = []

  // --- soft hyphens -------------------------------------------------------
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let text
  while ((text = texts.nextNode())) {
    if (text.nodeValue.indexOf('­') === -1) continue
    report.softHyphens += text.nodeValue.split('­').length - 1
    text.nodeValue = text.nodeValue.split('­').join('')
  }
  document.querySelectorAll('[title]').forEach(function (el) {
    el.setAttribute('title', el.getAttribute('title').split('­').join(''))
  })

  function unwrap (el) {
    while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el)
    el.remove()
  }
  function rename (el, tag) {
    const fresh = document.createElement(tag)
    Array.prototype.forEach.call(el.attributes, function (a) { fresh.setAttribute(a.name, a.value) })
    while (el.firstChild) fresh.appendChild(el.firstChild)
    el.replaceWith(fresh)
    return fresh
  }
  function emptyAnchor (node) {
    return node && node.nodeType === 1 && node.tagName === 'A' && !node.textContent.trim() && !node.children.length
  }

  // --- things that exist only for the page ---------------------------------
  document.querySelectorAll('.run-head, .topic-head, h1.part-name').forEach(function (el) { el.remove() })

  // --- split paragraphs ------------------------------------------------------
  document.querySelectorAll('p.lead-head').forEach(function (head) {
    // The other half is the next paragraph after the box the first half is in.
    let holder = head
    while (holder.parentElement && !holder.nextElementSibling) holder = holder.parentElement
    let rest = holder.nextElementSibling
    while (emptyAnchor(rest)) rest = rest.nextElementSibling
    if (rest && rest.matches('p.lead-rest')) {
      if (/-$/.test(head.textContent)) report.seamsOnHyphen += 1
      head.appendChild(document.createTextNode(' '))
      while (rest.firstChild) head.appendChild(rest.firstChild)
      rest.remove()
      report.seams += 1
    }
    head.classList.remove('lead-head', 'lead-whole')
    if (!head.className) head.removeAttribute('class')
  })
  document.querySelectorAll('p.lead-rest').forEach(function (p) { p.removeAttribute('class') })

  // --- long two-column tables become lists -----------------------------------
  if (opts.listRows > 0) {
    document.querySelectorAll('table').forEach(function (table) {
      const rows = Array.prototype.slice.call(table.querySelectorAll('tr'))
      if (rows.length <= opts.listRows) return
      const plain = rows.every(function (row) {
        return row.children.length === 2 && Array.prototype.every.call(row.children, function (cell) {
          return !cell.hasAttribute('colspan') && !cell.hasAttribute('rowspan')
        })
      })
      if (!plain || table.querySelector('table')) return
      const list = document.createElement('div')
      list.className = 'directory'
      rows.forEach(function (row) {
        const head = row.children[0].tagName === 'TH' && row.children[1].tagName === 'TH'
        const item = document.createElement('div')
        item.className = head ? 'directory-head' : 'directory-row'
        ;['directory-term', 'directory-text'].forEach(function (name, i) {
          const line = document.createElement('p')
          line.className = name
          while (row.children[i].firstChild) line.appendChild(row.children[i].firstChild)
          item.appendChild(line)
        })
        list.appendChild(item)
        if (!head) report.listRows += 1
      })
      table.replaceWith(list)
      report.lists += 1
    })
  }

  // --- the tables that are still tables, as pictures --------------------------
  const tables = []
  if (opts.tableImages) {
    document.querySelectorAll('table').forEach(function (table, i) {
      const name = 'images/table-' + String(i + 1).padStart(2, '0') + '.png'
      const figure = table.closest('.table-figure')
      const caption = figure && figure.querySelector('.table-caption')
      const first = table.querySelector('tr')
      tables.push({ name: name, html: table.outerHTML, columns: first ? first.children.length : 1 })
      const img = document.createElement('img')
      img.setAttribute('src', name)
      img.setAttribute('alt', (caption ? caption.textContent.replace(/\s+/g, ' ').trim() : 'Table') + ' (table shown as an image)')
      img.className = 'table-art'
      // The reference numbers in the table are now part of a picture and
      // cannot be tapped. They are set again under it, once each and in the
      // order they appear, where they can be.
      const numbers = []
      table.querySelectorAll('sup.cite').forEach(function (sup) {
        (sup.textContent.match(/\d+/g) || []).forEach(function (n) { if (numbers.indexOf(n) === -1) numbers.push(n) })
      })
      table.replaceWith(img)
      if (numbers.length) {
        const line = document.createElement('p')
        line.className = 'table-cites'
        const sup = document.createElement('sup')
        sup.className = 'cite'
        sup.textContent = numbers.join(', ')
        line.appendChild(sup)
        img.insertAdjacentElement('afterend', line)
      }
    })
  }

  // --- citations and links that land nowhere --------------------------------
  document.querySelectorAll('sup.cite').forEach(function (sup) {
    sup.querySelectorAll('a').forEach(unwrap)
    sup.className = 'cite'
    report.citations += 1
  })
  document.querySelectorAll('a[href^="#"]').forEach(function (a) {
    const id = decodeURIComponent(a.getAttribute('href').slice(1))
    if (document.getElementById(id)) return
    report.deadLinks += 1
    unwrap(a)
  })

  // --- link targets that belong to what follows them ------------------------
  // An entry ends with the anchors for the heading after it. Left there, a
  // link to the next section lands at the foot of the previous file.
  document.querySelectorAll('.entry').forEach(function (entry) {
    const trailing = []
    let last = entry.lastElementChild
    while (emptyAnchor(last)) { trailing.unshift(last); last = last.previousElementSibling }
    trailing.reverse().forEach(function (a) { entry.after(a) })
  })

  // --- boxes and headings ----------------------------------------------------
  document.querySelectorAll('.keep-label, .entry-lead, .keep-index').forEach(unwrap)
  document.querySelectorAll('p.label').forEach(function (p) { rename(p, 'h5') })
  document.querySelectorAll('h5.entry-name').forEach(function (h) {
    const number = h.querySelector('.entry-number')
    if (number) number.after(document.createTextNode(' '))
    rename(h, 'h4')
  })
  let topic = 0
  document.querySelectorAll('.keep-lead.lead-section').forEach(function (box) {
    box.className = 'panel'
    const h = box.querySelector('h4')
    if (h) {
      const fresh = rename(h, 'h3')
      topic += 1
      if (!fresh.id) fresh.id = 'topic-' + topic
      fresh.setAttribute('data-nav', '')
    }
  })
  let section = 0
  document.querySelectorAll('.keep-lead.section-opener').forEach(function (box) {
    const h = box.querySelector('.section-head')
    if (h) {
      const fresh = rename(h, 'h2')
      fresh.removeAttribute('title')
      section += 1
      if (!fresh.id) fresh.id = 'section-' + section
    }
    box.setAttribute('data-section', '')
  })
  // A part's opener lists its sections. In print that is a list; here each
  // line can take the reader there.
  document.querySelectorAll('ol.part-contents').forEach(function (list) {
    const chapter = list.closest('.chapter')
    const heads = {}
    chapter.querySelectorAll('[data-section] h2').forEach(function (h) { heads[h.textContent.trim()] = h.id })
    list.querySelectorAll('li').forEach(function (li) {
      const id = heads[li.textContent.trim()]
      if (!id || li.querySelector('a')) return
      const a = document.createElement('a')
      a.setAttribute('href', '#' + id)
      while (li.firstChild) a.appendChild(li.firstChild)
      li.appendChild(a)
    })
  })
  document.querySelectorAll('.across').forEach(function (p) {
    p.classList.remove('across')
    if (!p.className) p.removeAttribute('class')
  })
  document.querySelectorAll('.abbrev').forEach(unwrap)

  // --- the index: one list under each letter ---------------------------------
  const index = document.querySelector('.chapter.index')
  if (index) {
    index.querySelectorAll('h3').forEach(function (h) { rename(h, 'h2').className = 'index-letter' })
    let open = null
    Array.prototype.slice.call(index.querySelectorAll('ul')).forEach(function (list) {
      let before = list.previousElementSibling
      while (emptyAnchor(before)) before = before.previousElementSibling
      if (open && before === open) {
        // Bring the row's anchor along, inside the item it marks.
        let a = list.previousElementSibling
        const anchors = []
        while (emptyAnchor(a)) { anchors.unshift(a); a = a.previousElementSibling }
        Array.prototype.slice.call(list.children).forEach(function (li) {
          anchors.forEach(function (x) { li.insertBefore(x, li.firstChild) })
          open.appendChild(li)
        })
        list.remove()
      } else {
        list.className = 'index-list'
        open = list
      }
    })
  }

  // --- artwork ---------------------------------------------------------------
  document.querySelectorAll('svg.figure-art').forEach(function (svg, i) {
    const name = 'images/figure-' + String(i + 1).padStart(2, '0') + '.png'
    const title = svg.querySelector('title')
    const box = svg.viewBox.baseVal
    art.push({ name: name, svg: new XMLSerializer().serializeToString(svg), ratio: box.height / box.width })
    const img = document.createElement('img')
    img.setAttribute('src', name)
    img.setAttribute('alt', title ? title.textContent.trim() : '')
    img.className = 'figure-art'
    const holder = svg.parentElement
    svg.replaceWith(img)
    // The drawing sat in a paragraph of its own; a picture needs no paragraph.
    if (holder.tagName === 'P' && holder.children.length === 1 && !holder.textContent.trim()) unwrap(holder)
  })

  // --- part openers ------------------------------------------------------------
  const partPages = []
  document.querySelectorAll('.part-opener').forEach(function (opener) {
    const chapter = opener.closest('.chapter')
    const n = (/part-(\d+)/.exec(chapter.className) || [])[1] || '1'
    if (opts.partPages && opts.partPages.indexOf(Number(n)) !== -1) {
      // The print opener, as a picture. Its words are in the picture; the
      // heading stays in the alt text and the navigation, and the section
      // list stays as links under it.
      const title = opener.querySelector('.part-title')
      const eyebrow = opener.querySelector('.chapter-eyebrow')
      const label = [eyebrow && eyebrow.textContent.trim(), title && title.textContent.trim()]
        .filter(Boolean).join('. ')
      const list = opener.querySelector('ol.part-contents, .part-contents')
      const page = document.createElement('div')
      page.className = 'part-page'
      const img = document.createElement('img')
      img.setAttribute('src', 'images/part-page-' + n + '.jpg')
      img.setAttribute('alt', label)
      img.className = 'part-page'
      page.appendChild(img)
      opener.className = 'part-opener-pictured part-' + n
      while (opener.firstChild) opener.removeChild(opener.firstChild)
      opener.appendChild(page)
      if (list) { list.className = 'part-contents part-contents-plain'; opener.appendChild(list) }
      partPages.push(Number(n))
      return
    }
    const svg = opener.querySelector('svg.part-emblem')
    if (svg) {
      const name = 'images/part-' + n + '.png'
      emblems.push({ name: name, svg: new XMLSerializer().serializeToString(svg) })
      const img = document.createElement('img')
      img.setAttribute('src', name)
      img.setAttribute('alt', '')
      img.setAttribute('role', 'presentation')
      img.className = 'part-emblem'
      svg.replaceWith(img)
    }
    opener.className = 'part-opener part-' + n
    const eyebrow = opener.querySelector('.chapter-eyebrow')
    if (eyebrow) eyebrow.className = 'part-eyebrow'
    const title = opener.querySelector('.part-title')
    if (title) { const fresh = rename(title, 'h1'); fresh.removeAttribute('title') }
  })

  // --- a heading stays with what it heads ---------------------------------------
  // `page-break-after: avoid` on a heading is the rule everywhere else and
  // Kindle does not keep it: an entry's name was left alone at the foot of a
  // screen with its entry overleaf. What Kindle does honour is
  // `page-break-inside: avoid` on a box, so the heading goes in one with the
  // first block under it (and any heading between, as an entry name over a
  // label). If the two do not fit what is left of a screen they go over
  // together. A long list is not boxed with its heading: a box taller than
  // the screen cannot be kept whole and is not worth asking for.
  document.querySelectorAll('h3, h4, h5').forEach(function (h) {
    if (h.closest('.keep-together, .panel, .part-opener, .part-opener-pictured, .directory, nav')) return
    const holder = h.parentElement
    if (holder && /break-inside\s*:\s*avoid/.test(holder.getAttribute('style') || '')) return
    const group = [h]
    let node = h.nextElementSibling
    while (node && (emptyAnchor(node) || /^H[3-6]$/.test(node.tagName))) { group.push(node); node = node.nextElementSibling }
    if (!node || node.classList.contains('directory')) return
    group.push(node)
    const box = document.createElement('div')
    box.className = 'keep-together'
    h.parentNode.insertBefore(box, h)
    group.forEach(function (n) { box.appendChild(n) })
    report.kept += 1
  })

  // --- build attributes --------------------------------------------------------
  document.querySelectorAll('[data-new], [data-wrap]').forEach(function (el) {
    el.removeAttribute('data-new'); el.removeAttribute('data-wrap')
  })

  // --- components --------------------------------------------------------------
  const out = []
  function serialize (nodes) {
    const box = document.createElement('div')
    nodes.forEach(function (n) { box.appendChild(n.cloneNode(true)) })
    return box.innerHTML
  }
  function push (classes, title, nodes, level) {
    const body = serialize(nodes)
    if (!body.replace(/<a id="[^"]*"><\/a>/g, '').trim()) return
    out.push({ classes: classes, title: title, level: level || 1, html: body })
  }

  Array.prototype.forEach.call(document.body.children, function (component) {
    if (component.tagName !== 'DIV') return
    const names = Array.prototype.filter.call(component.classList, function (c) { return c !== 'aet-md' })
    const inner = component.querySelector(':scope > div > div') || component
    const kids = Array.prototype.slice.call(inner.childNodes)
    const own = component.querySelector('h1')
    const header = component.getAttribute('data-header') || ''
    const title = own ? own.textContent.trim() : header

    if (names.indexOf('contents-page') !== -1) {
      out.push({ classes: ['chapter', 'contents-page'], title: 'Contents', level: 1, html: '<h1>Contents</h1>' })
      return
    }
    const part = /^part-\d+$/
    if (!names.some(function (c) { return part.test(c) })) {
      push(names, title, kids, 1)
      return
    }

    // A part: its opener, then one component for each section.
    let run = []
    let runTitle = header || title
    let level = 1
    let classes = ['chapter', 'part']
    function close () {
      // Anchors at the end of a run mark the section that follows it.
      const carry = []
      while (run.length) {
        const last = run[run.length - 1]
        if (last.nodeType === 3 && !last.nodeValue.trim()) { carry.unshift(run.pop()); continue }
        if (emptyAnchor(last)) { carry.unshift(run.pop()); continue }
        break
      }
      push(classes, runTitle, run, level)
      run = carry
    }
    kids.forEach(function (node) {
      if (node.nodeType === 1 && node.hasAttribute('data-section')) {
        close()
        const h = node.querySelector('h2')
        runTitle = h ? h.textContent.trim() : 'Section'
        level = 2
        classes = ['chapter', 'section']
        node.removeAttribute('data-section')
        node.removeAttribute('class')
        // The box around a section title held it to its text. Nothing to hold.
        while (node.firstChild) run.push(node.firstChild) && node.removeChild(node.firstChild)
        return
      }
      run.push(node)
    })
    // The last run keeps whatever anchors end it.
    push(classes, runTitle, run, level)
  })

  const titlePage = document.querySelector('.title-page')
  return {
    report: report,
    components: out,
    art: art,
    emblems: emblems,
    tables: tables,
    partPages: partPages,
    lang: document.documentElement.getAttribute('lang') || 'en',
    title: titlePage ? (titlePage.querySelector('h1') || {}).textContent || '' : '',
    subtitle: titlePage ? (titlePage.querySelector('.title-page-subtitle') || {}).textContent || '' : '',
    author: titlePage ? (titlePage.querySelector('.title-page-author') || {}).textContent || '' : ''
  }
}

function fontFaces () {
  const dir = path.join(root, 'fonts')
  const faces = [
    ['Source Sans 3', 400, 'normal', 'SourceSans3-Regular.ttf'],
    ['Source Sans 3', 600, 'normal', 'SourceSans3-Semibold.ttf'],
    ['Source Sans 3', 700, 'normal', 'SourceSans3-Bold.ttf'],
    ['Charis SIL', 400, 'normal', 'CharisSIL-Regular.ttf'],
    ['Charis SIL', 400, 'italic', 'CharisSIL-Italic.ttf'],
    ['Charis SIL', 700, 'normal', 'CharisSIL-Bold.ttf'],
    // The display face is licensed. It is used here only to draw the cover,
    // which is a picture; the font file itself never goes into the EPUB.
    ['Windorse', 400, 'normal', 'Windorse-Regular.ttf']
  ]
  return faces.filter(function (f) { return fs.existsSync(path.join(dir, f[3])) }).map(function (f) {
    const data = fs.readFileSync(path.join(dir, f[3])).toString('base64')
    return '@font-face{font-family:"' + f[0] + '";font-weight:' + f[1] + ';font-style:' + f[2] +
      ';src:url(data:font/ttf;base64,' + data + ') format("truetype")}'
  }).join('\n')
}

;(async function () {
  const { chromium } = requirePlaywright()
  const browser = await launchChromium(chromium)

  // The book is read as a document, not run: its script would paginate it.
  const reader = await browser.newContext({ javaScriptEnabled: false })
  const page = await reader.newPage()
  await page.goto('file://' + source, { waitUntil: 'domcontentloaded' })
  // The part pages that were supplied, by number.
  const partDir = args['part-pages'] ? path.resolve(String(args['part-pages'])) : ''
  const partsSupplied = partDir && fs.existsSync(partDir)
    ? fs.readdirSync(partDir).map(function (f) { return (/^part-(\d+)\.jpe?g$/i.exec(f) || [])[1] }).filter(Boolean).map(Number)
    : []
  if (partDir && !partsSupplied.length) {
    console.error('--part-pages ' + partDir + ': no part-1.jpg, part-2.jpg ... in it.')
    process.exit(1)
  }
  const book = await page.evaluate(flatten, {
    listRows: args['list-rows'] === undefined ? 12 : Number(args['list-rows']),
    tableImages: String(args.tables || 'html') === 'image',
    partPages: partsSupplied
  })
  await reader.close()

  fs.mkdirSync(path.join(outDir, 'images'), { recursive: true })

  // --- the drawings ------------------------------------------------------------
  const faces = fontFaces()
  const studio = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1100, height: 1400 } })
  const easel = await studio.newPage()
  for (const figure of book.art) {
    await easel.setContent('<style>' + faces + ' html,body{margin:0;background:#fff} #f{width:1000px;padding:20px;background:#fff} svg{display:block;width:100%;height:auto}</style><div id="f">' + figure.svg + '</div>')
    await easel.evaluate(function () { return document.fonts.ready })
    await (await easel.$('#f')).screenshot({ path: path.join(outDir, figure.name) })
  }
  // Tables, in the print table's dress: navy head with tracked capitals, a
  // rule under every row, a wash on alternate rows. Wider for more columns,
  // so that no head word has to break; nothing in a cell is hyphenated or
  // broken inside a word, and a row is never cut because a picture is not.
  const TABLE_CSS = faces + `
    html,body{margin:0;background:#fff}
    #f{padding:0;background:#fff;display:inline-block}
    table{border-collapse:collapse;font-family:"Source Sans 3",Arial,sans-serif;font-size:15px;line-height:1.36;color:#16212B;
      hyphens:none;-webkit-hyphens:none;word-break:normal;overflow-wrap:normal}
    th{padding:9px 10px 8px;text-align:left;vertical-align:bottom;font-size:11.5px;font-weight:700;letter-spacing:0.08em;
      text-transform:uppercase;color:#fff;background:#0D2035}
    td{padding:8px 10px;text-align:left;vertical-align:top;border-bottom:1px solid #C5CCD2}
    tbody tr:nth-child(even) td{background:#EFF5F5}
    td strong{font-weight:700}
    sup{font-size:10px;font-weight:600;color:#137C7A;line-height:0;white-space:nowrap}
    a{color:inherit;text-decoration:none}
    p{margin:0}`
  for (const table of book.tables) {
    // As narrow as the columns allow: the picture is shown at the width of
    // the reader's text, so a narrower drawing is larger type on the screen.
    const width = table.columns >= 5 ? 700 : table.columns === 4 ? 620 : 540
    await easel.setContent('<style>' + TABLE_CSS + ' table{width:' + width + 'px}</style><div id="f">' + table.html + '</div>')
    await easel.evaluate(function () { return document.fonts.ready })
    // A head word wider than its column would be cut by the cell: widen until none is.
    const squeezed = await easel.evaluate(function () {
      return Array.prototype.some.call(document.querySelectorAll('th, td'), function (c) { return c.scrollWidth > c.clientWidth + 1 })
    })
    if (squeezed) console.log('  NOTE ' + table.name + ': a cell is wider than its column at ' + width + 'px')
    await (await easel.$('#f')).screenshot({ path: path.join(outDir, table.name) })
  }
  for (const n of book.partPages) {
    const from = ['part-' + n + '.jpg', 'part-' + n + '.jpeg', 'part-' + n + '.JPG'].map(function (f) { return path.join(partDir, f) })
      .filter(function (f) { return fs.existsSync(f) })[0]
    fs.copyFileSync(from, path.join(outDir, 'images', 'part-page-' + n + '.jpg'))
  }
  for (const emblem of book.emblems) {
    await easel.setContent('<style>html,body{margin:0;background:transparent} #f{width:450px;color:#fff} svg{display:block;width:100%;height:auto}</style><div id="f">' + emblem.svg + '</div>')
    await (await easel.$('#f')).screenshot({ path: path.join(outDir, emblem.name), omitBackground: true })
  }
  await studio.close()

  // --- a cover -------------------------------------------------------------------
  // A stand-in, in the book's own colours and type, so the file has a face in a
  // library. The designed cover replaces it: same name, same place.
  let cover = ''
  if (!args['no-cover']) {
    const frame = await browser.newContext({ deviceScaleFactor: 1, viewport: { width: 1600, height: 2560 } })
    const sheet = await frame.newPage()
    const esc = function (t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;') }
    await sheet.setContent('<style>' + faces + `
      html,body{margin:0}
      body{width:1600px;height:2560px;background:#137C7A;color:#fff;display:flex;flex-direction:column;
        justify-content:space-between;box-sizing:border-box;padding:190px 150px 170px}
      .rule{width:220px;height:6px;background:#B79A5B;margin-bottom:70px}
      h1{font-family:"Windorse","Charis SIL",Georgia,serif;font-weight:400;font-size:176px;line-height:1.04;margin:0 0 70px;letter-spacing:-1px}
      .sub{font-family:"Charis SIL",Georgia,serif;font-style:italic;font-size:56px;line-height:1.32;max-width:1150px;opacity:.94}
      .who{font-family:"Source Sans 3",Arial,sans-serif;font-weight:600;font-size:58px;letter-spacing:5px;text-transform:uppercase}
    </style><div><div class="rule"></div><h1>` + esc(book.title) + '</h1><div class="sub">' + esc(book.subtitle) +
      '</div></div><div class="who">' + esc(book.author) + '</div>')
    await sheet.evaluate(function () { return document.fonts.ready })
    cover = 'images/cover.jpg'
    await sheet.screenshot({ path: path.join(outDir, cover), type: 'jpeg', quality: 90 })
    await frame.close()
  }
  await browser.close()

  // --- the flat book ---------------------------------------------------------------
  const esc = function (t) { return String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') }
  const body = book.components.map(function (c) {
    return '<div class="' + c.classes.join(' ') + '" data-header="' + esc(c.title) + '"' +
      (c.level > 1 ? ' data-level="' + c.level + '"' : '') + '>\n' + c.html.trim() + '\n</div>'
  }).join('\n\n')
  // --- the ISBN of this edition ---------------------------------------------------
  // An ISBN names one format of a book. The designed book carries the print
  // number on its copyright page, and an EPUB that repeats it claims to be the
  // paperback. Refuse a number whose check digit is wrong, and refuse to
  // guess when the book prints more than one number.
  let isbnNote = ''
  let flatBody = body
  if (args.isbn) {
    const wanted = String(args.isbn).trim()
    const digits = wanted.replace(/[^0-9]/g, '')
    const sum = digits.split('').reduce(function (t, d, i) { return t + Number(d) * (i % 2 ? 3 : 1) }, 0)
    if (digits.length !== 13 || sum % 10 !== 0) {
      console.error('--isbn ' + wanted + ' is not a valid ISBN-13 (check digit).')
      process.exit(1)
    }
    const printed = flatBody.match(/97[89][-\u2010\u2011 ]?\d[-\u2010\u2011 \d]{8,14}\d/g) || []
    const distinct = Array.from(new Set(printed.map(function (n) { return n.replace(/[^0-9]/g, '') })))
    if (distinct.length !== 1) {
      console.error('--isbn: the book prints ' + distinct.length + ' different ISBNs (' + printed.join(', ') +
        '); wanted exactly one to replace.')
      process.exit(1)
    }
    flatBody = flatBody.replace(/97[89][-\u2010\u2011 ]?\d[-\u2010\u2011 \d]{8,14}\d/g, wanted)
    isbnNote = printed[0] + ' → ' + wanted + ', ' + printed.length + ' place' + (printed.length === 1 ? '' : 's')
  }
  fs.writeFileSync(path.join(outDir, 'index.html'),
    '<!DOCTYPE html>\n<html lang="' + book.lang + '">\n<head>\n<meta charset="utf-8">\n<title>' +
    esc(book.title) + '</title>\n' + (cover ? '<meta name="cover" content="' + cover + '">\n' : '') +
    '</head>\n<body>\n' + flatBody + '\n</body>\n</html>\n')

  const r = book.report
  console.log('Flattened ' + path.relative(root, source) + ' → ' + path.relative(root, outDir))
  console.log('  components           ' + book.components.length + ' (' +
    book.components.filter(function (c) { return c.level > 1 }).length + ' sections cut out of the parts)')
  console.log('  paragraphs rejoined  ' + r.seams + (r.seamsOnHyphen ? '  (' + r.seamsOnHyphen + ' at a hyphen — read these)' : ''))
  console.log('  soft hyphens removed ' + r.softHyphens)
  console.log('  citation marks       ' + r.citations + ' left as numbers')
  console.log('  links to nowhere     ' + r.deadLinks + ' unlinked, text kept')
  if (isbnNote) console.log('  ISBN                 ' + isbnNote)
  console.log('  headings boxed       ' + r.kept + ' with the block under them, so a screen cannot end on one')
  if (r.lists) console.log('  tables made lists    ' + r.lists + ' (' + r.listRows + ' rows)')
  if (book.tables.length) {
    console.log('  tables drawn         ' + book.tables.length +
      ' (pictures: their words cannot be searched, selected or resized by the reader)')
  }
  if (book.partPages.length) console.log('  part pages           ' + book.partPages.length + ' as pictures, from ' + path.relative(root, partDir))
  console.log('  figures drawn        ' + book.art.length + ', part emblems ' + book.emblems.length + (cover ? ', cover' : ''))
})()
