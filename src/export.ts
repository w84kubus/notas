// Eksport notatek do TXT i DOCX z dokumentu TipTapa (editor.getJSON()).
// Bez bibliotek: .docx to archiwum ZIP z kilkoma plikami XML. Plik nie ma importów,
// żeby test w Node mógł go wczytać wprost (src/export.test.js).

export type DocNode = {
  type?: string
  text?: string
  attrs?: Record<string, any>
  marks?: { type: string; attrs?: Record<string, any> }[]
  content?: DocNode[]
}

const safeLink = (href: unknown): href is string => typeof href === 'string' && /^(https?:|mailto:)/i.test(href)

/* ------------------------- TXT ------------------------- */

function inlineText(node: DocNode): string {
  let out = ''
  const parts = node.content ?? []
  parts.forEach((n, i) => {
    if (n.type === 'hardBreak') {
      out += '\n'
      return
    }
    out += n.text ?? ''
    // adres linku dopisujemy raz, po ostatnim kawałku tego samego linku
    const href = n.marks?.find((m) => m.type === 'link')?.attrs?.href
    const next = parts[i + 1]?.marks?.find((m) => m.type === 'link')?.attrs?.href
    if (safeLink(href) && href !== next && !out.endsWith(href) && href !== `mailto:${n.text}`) out += ` (${href})`
  })
  return out
}

function blockLines(node: DocNode): string[] {
  const kids = node.content ?? []
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return inlineText(node).split('\n')
    case 'codeBlock':
      return kids.map((n) => n.text ?? '').join('').split('\n')
    case 'horizontalRule':
      return ['----------']
    case 'blockquote':
      return kids.flatMap(blockLines).map((l) => `> ${l}`)
    case 'bulletList':
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1)
      return kids.flatMap((item, i) => {
        const mark = node.type === 'bulletList' ? '- ' : `${start + i}. `
        const pad = ' '.repeat(mark.length)
        const lines = (item.content ?? []).flatMap(blockLines)
        return (lines.length ? lines : ['']).map((l, j) => (j === 0 ? mark : pad) + l)
      })
    }
    default:
      return kids.flatMap(blockLines)
  }
}

export function toTxt(doc: DocNode): string {
  const lines: string[] = []
  for (const block of doc.content ?? []) {
    // przed nagłówkiem pusta linia, żeby sekcje było widać także bez formatowania
    if (block.type === 'heading' && lines.length && lines[lines.length - 1] !== '') lines.push('')
    lines.push(...blockLines(block))
  }
  return lines.join('\n').replace(/\s+$/, '') + '\n'
}

/* ------------------------- DOCX ------------------------- */

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'

// znaki sterujące i samotne surogaty psują XML (Word odmawia wtedy otwarcia pliku)
const esc = (s: string) =>
  s
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

type Para = { style?: string; num?: { id: number; level: number }; indent?: number }
type Ctx = { quote: boolean; depth: number }
type Build = { links: string[]; ordered: { id: number; level: number; start: number }[] }

function textRun(text: string, marks: DocNode['marks'] = [], link = false): string {
  const has = (t: string) => marks.some((m) => m.type === t)
  // kolejność elementów w rPr jest narzucona przez schemat Worda
  const props = [
    link ? '<w:rStyle w:val="Hyperlink"/>' : '',
    has('code') ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : '',
    has('bold') ? '<w:b/>' : '',
    has('italic') ? '<w:i/>' : '',
    has('strike') ? '<w:strike/>' : '',
    has('highlight') ? '<w:highlight w:val="yellow"/>' : '',
    has('underline') ? '<w:u w:val="single"/>' : '',
    // cieniowanie także pod zakreślaczem: Podgląd w Macu i iPhonie nie pokazuje `w:highlight`
    has('highlight') || has('code') ? `<w:shd w:val="clear" w:color="auto" w:fill="${has('highlight') ? 'FFF59D' : 'EDEDF2'}"/>` : '',
  ].join('')
  const body = text
    .split(/(\t|\n)/)
    .map((p) => (p === '\t' ? '<w:tab/>' : p === '\n' ? '<w:br/>' : p ? `<w:t xml:space="preserve">${esc(p)}</w:t>` : ''))
    .join('')
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${body}</w:r>`
}

function runs(nodes: DocNode[], b: Build): string {
  return nodes
    .map((n) => {
      if (n.type === 'hardBreak') return '<w:r><w:br/></w:r>'
      const href = n.marks?.find((m) => m.type === 'link')?.attrs?.href
      if (!safeLink(href)) return textRun(n.text ?? '', n.marks)
      b.links.push(href)
      return `<w:hyperlink r:id="link${b.links.length}">${textRun(n.text ?? '', n.marks, true)}</w:hyperlink>`
    })
    .join('')
}

function paragraph(inner: string, p: Para = {}): string {
  const props = [
    p.style ? `<w:pStyle w:val="${p.style}"/>` : '',
    p.num ? `<w:numPr><w:ilvl w:val="${p.num.level}"/><w:numId w:val="${p.num.id}"/></w:numPr>` : '',
    p.indent ? `<w:ind w:left="${p.indent}"/>` : '',
  ].join('')
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${inner}</w:p>`
}

function block(node: DocNode, b: Build, ctx: Ctx, num?: Para['num']): string {
  const kids = node.content ?? []
  const base: Para = {
    style: ctx.quote ? 'Quote' : undefined,
    num,
    indent: !num && ctx.depth ? 720 * ctx.depth : undefined,
  }
  switch (node.type) {
    case 'paragraph':
      return paragraph(runs(kids, b), base)
    case 'heading':
      return paragraph(runs(kids, b), { ...base, style: `Heading${Math.min(3, Number(node.attrs?.level ?? 1))}` })
    case 'codeBlock':
      return kids
        .map((n) => n.text ?? '')
        .join('')
        .split('\n')
        .map((line) => paragraph(textRun(line), { ...base, style: 'Code' }))
        .join('')
    case 'horizontalRule':
      return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="A0A0A0"/></w:pBdr></w:pPr></w:p>'
    case 'blockquote':
      return kids.map((k) => block(k, b, { ...ctx, quote: true })).join('')
    case 'bulletList':
    case 'orderedList': {
      const level = Math.min(8, ctx.depth)
      let id = 1 // wspólna lista punktowana
      if (node.type === 'orderedList') {
        // każda lista numerowana ma własny numId, inaczej numeracja ciągnęłaby się przez cały dokument
        id = 2 + b.ordered.length
        b.ordered.push({ id, level, start: Number(node.attrs?.start ?? 1) })
      }
      const inside = { ...ctx, depth: ctx.depth + 1 }
      return kids
        .map((item) => {
          const [first, ...rest] = item.content ?? []
          return (first ? block(first, b, inside, { id, level }) : '') + rest.map((r) => block(r, b, inside)).join('')
        })
        .join('')
    }
    default:
      return kids.map((k) => block(k, b, ctx)).join('')
  }
}

const style = (id: string, name: string, pPr: string, rPr: string) =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`

const heading = (level: number, size: number) =>
  style(`Heading${level}`, `heading ${level}`, `<w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${level - 1}"/>`, `<w:b/><w:sz w:val="${size}"/>`)

const STYLES =
  `${XML}<w:styles xmlns:w="${NS_W}">` +
  '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="pl-PL"/></w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  heading(1, 36) +
  heading(2, 30) +
  heading(3, 26) +
  style('Quote', 'Quote', '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="8B5CF6"/></w:pBdr><w:ind w:left="360"/>', '<w:i/><w:color w:val="404040"/>') +
  style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F5"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/>') +
  '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="1D4ED8"/><w:u w:val="single"/></w:rPr></w:style>' +
  '</w:styles>'

function numbering(ordered: Build['ordered']): string {
  const abstract = (id: number, fmt: string, text: (i: number) => string, start: (i: number) => number) =>
    `<w:abstractNum w:abstractNumId="${id}">` +
    Array.from(
      { length: 9 },
      (_, i) =>
        `<w:lvl w:ilvl="${i}"><w:start w:val="${start(i)}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text(i)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`,
    ).join('') +
    '</w:abstractNum>'
  const num = (id: number, abstractId: number) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${abstractId}"/></w:num>`
  // każda lista numerowana ma własną definicję z własnym początkiem: Podgląd i Pages
  // nie respektują samego `startOverride` przy wspólnej definicji
  return (
    `${XML}<w:numbering xmlns:w="${NS_W}">` +
    abstract(0, 'bullet', (i) => ['•', '◦', '▪'][i % 3], () => 1) +
    ordered.map((o, n) => abstract(n + 1, 'decimal', (i) => `%${i + 1}.`, (i) => (i === o.level ? o.start : 1))).join('') +
    num(1, 0) +
    ordered.map((o, n) => num(o.id, n + 1)).join('') +
    '</w:numbering>'
  )
}

export function toDocx(doc: DocNode): Uint8Array<ArrayBuffer> {
  const b: Build = { links: [], ordered: [] }
  const body = (doc.content ?? []).map((n) => block(n, b, { quote: false, depth: 0 })).join('') || '<w:p/>'
  const part = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  const rel = (id: string, type: string, target: string, extra = '') => `<Relationship Id="${id}" Type="${NS_R}/${type}" Target="${target}"${extra}/>`

  return zip({
    '[Content_Types].xml':
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/word/document.xml" ContentType="${part}.document.main+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="${part}.styles+xml"/>` +
      `<Override PartName="/word/numbering.xml" ContentType="${part}.numbering+xml"/>` +
      '</Types>',
    '_rels/.rels': `${XML}<Relationships xmlns="${NS_PKG}">${rel('rId1', 'officeDocument', 'word/document.xml')}</Relationships>`,
    'word/document.xml':
      `${XML}<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:body>${body}` +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>' +
      '</w:body></w:document>',
    'word/styles.xml': STYLES,
    'word/numbering.xml': numbering(b.ordered),
    'word/_rels/document.xml.rels':
      `${XML}<Relationships xmlns="${NS_PKG}">` +
      rel('rId1', 'styles', 'styles.xml') +
      rel('rId2', 'numbering', 'numbering.xml') +
      b.links.map((href, i) => rel(`link${i + 1}`, 'hyperlink', esc(href), ' TargetMode="External"')).join('') +
      '</Relationships>',
  })
}

/* ------------------------- ZIP bez kompresji ------------------------- */

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of data) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Rekord ZIP: lista pól [wartość, liczba bajtów], little-endian. */
function record(fields: [number, 2 | 4][]): Uint8Array {
  const out = new Uint8Array(fields.reduce((n, f) => n + f[1], 0))
  const view = new DataView(out.buffer)
  let at = 0
  for (const [value, size] of fields) {
    if (size === 2) view.setUint16(at, value, true)
    else view.setUint32(at, value, true)
    at += size
  }
  return out
}

function zip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder()
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  const DATE = 0x0021 // 1.01.1980: data w archiwum nie ma znaczenia i nie zdradza, kiedy pisano
  let offset = 0

  for (const [path, text] of Object.entries(files)) {
    const name = enc.encode(path)
    const data = enc.encode(text)
    const crc = crc32(data)
    // wersja, flaga UTF-8, metoda 0 (bez kompresji), czas, data, CRC, rozmiary, długość nazwy, extra
    const common: [number, 2 | 4][] = [[20, 2], [0x0800, 2], [0, 2], [0, 2], [DATE, 2], [crc, 4], [data.length, 4], [data.length, 4], [name.length, 2], [0, 2]]
    local.push(record([[0x04034b50, 4], ...common]), name, data)
    central.push(record([[0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]), name)
    offset += 30 + name.length + data.length
  }

  const size = central.reduce((n, c) => n + c.length, 0)
  const count = Object.keys(files).length
  const end = record([[0x06054b50, 4], [0, 2], [0, 2], [count, 2], [count, 2], [size, 4], [offset, 4], [0, 2]])

  const parts = [...local, ...central, end]
  const out = new Uint8Array(offset + size + end.length)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
