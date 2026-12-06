// Testy eksportu notatek. Node sam zdejmuje typy z export.ts (Node >= 22.18).
import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { toDocx, toTxt } from './export.ts'

const t = (text, ...marks) => ({ type: 'text', text, marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) })
const p = (...content) => ({ type: 'paragraph', content })
const li = (...content) => ({ type: 'listItem', content })

const doc = {
  type: 'doc',
  content: [
    p(t('Zażółć gęślą jaźń & <test>', 'bold')),
    { type: 'heading', attrs: { level: 2 }, content: [t('Wykład 1')] },
    { type: 'bulletList', content: [li(p(t('jeden')), { type: 'orderedList', attrs: { start: 3 }, content: [li(p(t('trzy')))] })] },
    { type: 'blockquote', content: [p(t('cytat'))] },
    { type: 'codeBlock', content: [t('if (a < b) {\n\treturn\u0007\n}')] },
    p(t('strona', { type: 'link', attrs: { href: 'https://notas.pl/?a=1&b=2' } }), { type: 'hardBreak' }, t('zły', { type: 'link', attrs: { href: 'javascript:alert(1)' } })),
  ],
}

// minimalny czytnik ZIP: idzie po katalogu centralnym i sprawdza CRC każdego pliku
function unzip(bytes) {
  const buf = Buffer.from(bytes)
  const end = buf.length - 22
  assert.equal(buf.readUInt32LE(end), 0x06054b50)
  let at = buf.readUInt32LE(end + 16)
  const files = {}
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50)
    const crc = buf.readUInt32LE(at + 16)
    const size = buf.readUInt32LE(at + 24)
    const nameLen = buf.readUInt16LE(at + 28)
    const local = buf.readUInt32LE(at + 42)
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen)
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(start, start + size)
    assert.equal(zlib.crc32(data), crc, `CRC pliku ${name}`)
    files[name] = data.toString('utf8')
    at += 46 + nameLen
  }
  return files
}

test('TXT: tekst z listami, cytatem, kodem i adresem linku', () => {
  assert.equal(
    toTxt(doc),
    [
      'Zażółć gęślą jaźń & <test>',
      '',
      'Wykład 1',
      '- jeden',
      '  3. trzy',
      '> cytat',
      'if (a < b) {',
      '\treturn\u0007',
      '}',
      'strona (https://notas.pl/?a=1&b=2)',
      'zły',
      '',
    ].join('\n'),
  )
})

test('DOCX: poprawne archiwum z częściami wymaganymi przez Worda', () => {
  const files = unzip(toDocx(doc))
  assert.deepEqual(Object.keys(files).sort(), ['[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/numbering.xml', 'word/styles.xml'])
  const xml = files['word/document.xml']
  assert.match(xml, /Zażółć gęślą jaźń &amp; &lt;test&gt;/)
  assert.match(xml, /<w:pStyle w:val="Heading2"\/>/)
  assert.match(xml, /<w:ilvl w:val="1"\/><w:numId w:val="2"\/>/)
  assert.doesNotMatch(xml, /\u0007/, 'znak sterujący zepsułby XML')
  assert.match(files['word/numbering.xml'], /<w:lvl w:ilvl="1"><w:start w:val="3"\/>/)
})

test('DOCX: tylko bezpieczne linki i pusty dokument', () => {
  const rels = unzip(toDocx(doc))['word/_rels/document.xml.rels']
  assert.match(rels, /Target="https:\/\/notas\.pl\/\?a=1&amp;b=2" TargetMode="External"/)
  assert.doesNotMatch(rels, /javascript:/)
  assert.match(unzip(toDocx({ type: 'doc' }))['word/document.xml'], /<w:body><w:p\/>/)
})
