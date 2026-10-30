// Generates test-fixtures/sample.pdf: a multi-page PDF with a real text layer,
// used to exercise Notes Mode capture (line wraps, page breaks, hyphens).
import { writeFileSync } from 'node:fs'

const paragraphs = [
  'Distributed systems are collections of independent computers that appear to their users as a single coherent system.',
  'The fundamental problem is that messages can be delayed, reordered, duplicated, or lost, and machines can fail at any time without warning.',
  'Consensus algorithms such as Paxos and Raft allow a group of machines to agree on a sequence of values even when some of them crash.',
  'A well-known result shows that in an asynchronous network no deterministic protocol can guarantee consensus if even one process may fail.',
  'Practical systems therefore rely on timeouts and partial synchrony, accepting that liveness may be lost temporarily while safety is preserved.',
  'Replication improves availability and read throughput, but every replica introduces another place where state can diverge from the others.',
  'Idempotent operations are easier to retry safely: performing them twice has the same effect as performing them once.',
]

function wrap(text, max = 78) {
  const words = text.split(' ')
  const lines = []
  let line = ''
  for (const w of words) {
    if ((line + ' ' + w).trim().length > max) {
      lines.push(line)
      line = w
    } else line = (line + ' ' + w).trim()
  }
  if (line) lines.push(line)
  return lines
}

const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c)

function pageStream(n) {
  const out = ['BT', '/F1 20 Tf', '72 740 Td', `(Chapter ${n}: Notes on Distributed Systems) Tj`, '/F1 11 Tf', '0 -34 Td']
  for (let r = 0; r < 2; r++) {
    for (const p of paragraphs) {
      for (const l of wrap(p)) out.push(`(${esc(l)}) Tj`, '0 -15 Td')
      out.push('0 -9 Td')
    }
  }
  out.push('ET')
  return out.join('\n')
}

const PAGES = 4
const objs = []
objs[1] = '<< /Type /Catalog /Pages 2 0 R >>'
const kids = []
for (let i = 0; i < PAGES; i++) kids.push(`${4 + i * 2} 0 R`)
objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${PAGES} >>`
objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
for (let i = 0; i < PAGES; i++) {
  const s = pageStream(i + 1)
  objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`
  objs[5 + i * 2] = `<< /Length ${Buffer.byteLength(s)} >>\nstream\n${s}\nendstream`
}

let pdf = '%PDF-1.4\n'
const offsets = []
for (let i = 1; i < objs.length; i++) {
  offsets[i] = Buffer.byteLength(pdf)
  pdf += `${i} 0 obj\n${objs[i]}\nendobj\n`
}
const xref = Buffer.byteLength(pdf)
pdf += `xref\n0 ${objs.length}\n0000000000 65535 f \n`
for (let i = 1; i < objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
pdf += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`

const name = process.argv[2] ?? 'sample'
writeFileSync(new URL(`../test-fixtures/${name}.pdf`, import.meta.url), pdf)
console.log(`wrote test-fixtures/${name}.pdf`)
