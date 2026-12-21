<script setup lang="ts">
import { account } from '../account/session'

function signOutEverywhere(event: Event) {
  if (!confirm('Sign out of BrainCache on every device?')) event.preventDefault()
}
</script>

<template>
  <div v-if="account && account.method !== 'local'" class="account">
    <span class="who" :title="account.id">{{ account.id }}</span>
    <div class="actions">
      <a href="/logout">Sign out</a>
      <form method="post" action="/logout/all" @submit="signOutEverywhere">
        <button type="submit">Everywhere</button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.account { display: grid; gap: 4px; padding: 6px 10px; font-size: 12px; opacity: 0.8; min-width: 0; }
.who { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { display: flex; gap: 12px; align-items: center; }
a, button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; }
</style>
