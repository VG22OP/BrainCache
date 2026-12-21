import { loadAccount } from './account/session'
import './styles.css'

async function start() {
  // Imported after the account is known: the app opens that account's database on import.
  if (!(await loadAccount())) return
  const [{ createApp }, { createPinia }, { default: App }] = await Promise.all([import('vue'), import('pinia'), import('./App.vue')])
  createApp(App).use(createPinia()).mount('#app')
}

void start()
