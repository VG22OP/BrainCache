import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy, TextContent, TextItem } from 'pdfjs-dist/types/src/display/api'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export { pdfjs }
export type { PDFDocumentProxy }

export interface PageTextItem {
  str: string
  hasEOL: boolean
  /** PDF-space transform and size, used for rects of pages not currently in the DOM. */
  transform: number[]
  width: number
  height: number
}

export async function openPdf(data: Blob | ArrayBuffer): Promise<PDFDocumentProxy> {
  const bytes = data instanceof Blob ? await data.arrayBuffer() : data
  return pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise
}

interface Entry {
  doc: Promise<PDFDocumentProxy>
  refs: number
  text: Map<number, Promise<{ content: TextContent; items: PageTextItem[] }>>
}

/**
 * One PDFDocumentProxy per source, shared by every canvas object showing it.
 * Text content is cached per page: it drives both the text layer and exact
 * capture text, even for pages that aren't rendered.
 */
const cache = new Map<string, Entry>()

export function acquireDocument(sourceId: string, load: () => Promise<Blob>): Promise<PDFDocumentProxy> {
  let e = cache.get(sourceId)
  if (!e) {
    e = { doc: load().then(openPdf), refs: 0, text: new Map() }
    e.doc.catch(() => cache.delete(sourceId))
    cache.set(sourceId, e)
  }
  e.refs++
  return e.doc
}

/** Reuse a document opened during import. Returns false if one is already cached. */
export function adoptDocument(sourceId: string, doc: PDFDocumentProxy): boolean {
  if (cache.has(sourceId)) return false
  cache.set(sourceId, { doc: Promise.resolve(doc), refs: 0, text: new Map() })
  return true
}

export function releaseDocument(sourceId: string) {
  const e = cache.get(sourceId)
  if (!e || --e.refs > 0) return
  cache.delete(sourceId)
  e.doc.then((d) => d.loadingTask.destroy()).catch(() => {})
}

export function getPageText(sourceId: string, pageNumber: number) {
  const e = cache.get(sourceId)
  if (!e) return Promise.reject(new Error('Document not loaded'))
  let t = e.text.get(pageNumber)
  if (!t) {
    t = e.doc
      .then((d) => d.getPage(pageNumber))
      .then((p) => p.getTextContent())
      .then((content) => ({
        content,
        // Without includeMarkedContent every item is a TextItem, and the
        // indexes line up 1:1 with TextLayer.textDivs.
        items: (content.items as TextItem[]).map((it) => ({
          str: it.str,
          hasEOL: it.hasEOL,
          transform: it.transform,
          width: it.width,
          height: it.height,
        })),
      }))
    e.text.set(pageNumber, t)
  }
  return t
}
