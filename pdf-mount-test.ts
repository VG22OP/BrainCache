/* Mount harness: proves PdfObjectView mounts windowed (fullscreen=false).
 * Expected DOM: the error UI ("Couldn't open this PDF") because the fake
 * object's source has no file. A blank body means setup crashed (TDZ bug). */
import { createApp, defineComponent, h } from 'vue'
import { createPinia } from 'pinia'
import PdfObjectView from './src/sources/pdf/PdfObjectView.vue'
import type { PdfObject } from './src/knowledge/models'

const fake: PdfObject = {
  id: 'harness-object',
  canvasId: 'harness-canvas',
  type: 'pdf',
  x: 0,
  y: 0,
  w: 800,
  h: 600,
  z: 1,
  data: { sourceId: 'no-such-source' },
}

const Root = defineComponent({
  setup() {
    return () =>
      h('div', { style: { position: 'fixed' as const, inset: '0' } }, [
        h(PdfObjectView, { object: fake, suspended: false, fullscreen: false }),
      ])
  },
})

const app = createApp(Root)
app.use(createPinia())
app.mount('#app')
