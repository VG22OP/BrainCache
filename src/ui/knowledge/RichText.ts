import { defineComponent, h, type PropType, type VNode } from 'vue'
import type { RichSpan } from '../../knowledge/models'

/** Only real web links; anything else (javascript:, data:) is rendered as text. */
function safeHref(href: string | undefined) {
  if (!href) return undefined
  if (href.startsWith('/')) return `https://www.notion.so${href}` // Notion-internal link
  try {
    const u = new URL(href)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : undefined
  } catch {
    return undefined
  }
}

/** Renders provider-neutral rich text with elements, never v-html. */
export default defineComponent({
  name: 'RichText',
  props: { spans: { type: Array as PropType<RichSpan[]>, default: () => [] } },
  setup(props) {
    return () =>
      props.spans.map((s, i): VNode | string => {
        let node: VNode | string = s.text
        if (s.code) node = h('code', node)
        if (s.bold) node = h('strong', node)
        if (s.italic) node = h('em', node)
        if (s.strike) node = h('s', node)
        if (s.underline) node = h('u', node)
        const href = safeHref(s.href)
        if (href) node = h('a', { href, target: '_blank', rel: 'noreferrer noopener', key: i }, [node])
        return node
      })
  },
})
