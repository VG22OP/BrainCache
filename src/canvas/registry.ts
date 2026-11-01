import { defineAsyncComponent, type Component } from 'vue'
import type { CanvasObjectType } from '../knowledge/models'

/**
 * Everything the canvas needs to know about an object type. The canvas never
 * imports a specific object implementation; adding YouTube/web objects means
 * adding an entry here.
 */
export interface ObjectTypeDef {
  label: string
  /** Heavy objects are suspended (placeholder-rendered) while another object is manipulated. */
  heavy: boolean
  defaultSize: { w: number; h: number }
  minSize: { w: number; h: number }
  /** Content aspect ratio (width / height), excluding the frame header. */
  contentAspectRatio?: number
  component: Component
}

const types: Record<CanvasObjectType, ObjectTypeDef> = {
  pdf: {
    label: 'PDF',
    heavy: true,
    defaultSize: { w: 640, h: 820 },
    minSize: { w: 280, h: 240 },
    component: defineAsyncComponent(() => import('../sources/pdf/PdfObjectView.vue')),
  },
  youtube: {
    label: 'YouTube',
    heavy: true,
    defaultSize: { w: 760, h: 462 },
    minSize: { w: 380, h: 248 },
    contentAspectRatio: 16 / 9,
    component: defineAsyncComponent(() => import('../sources/youtube/YouTubeObjectView.vue')),
  },
  note: {
    label: 'Note',
    heavy: false,
    defaultSize: { w: 300, h: 180 },
    minSize: { w: 180, h: 90 },
    component: defineAsyncComponent(() => import('../objects/NoteObjectView.vue')),
  },
}

export function getObjectType(type: CanvasObjectType): ObjectTypeDef {
  return types[type]
}
