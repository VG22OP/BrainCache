import { ref } from 'vue'
import type { ID } from './models'

/**
 * Which topic page is open. Module-level state, like the library's open page,
 * so the sidebar and the router see the same value without prop drilling.
 */
const openTopicId = ref<ID | null>(null)

export function useTopicView() {
  return {
    openTopicId,
    openTopic(id: ID) {
      openTopicId.value = id
    },
    closeTopic() {
      openTopicId.value = null
    },
  }
}
