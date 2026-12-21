import type { AuthConfig } from './config.js'

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

export function loginPage(cfg: AuthConfig, error = '', status = 200) {
  const google = cfg.google
    ? `<a class="google" href="/auth/google"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg><span>Continue with Google</span></a>`
    : ''
  const divider = cfg.google && cfg.password ? `<div class="divider"><span>or</span></div>` : ''
  const password = cfg.password
    ? `<form method="post" action="/login">
  <div class="field">
    <label for="email">Gmail / Email</label>
    <input id="email" type="email" name="email" placeholder="you@gmail.com" autocomplete="email" ${google ? '' : 'autofocus'} required>
  </div>
  <div class="field">
    <label for="password">${cfg.google ? 'Owner password' : 'Password'}</label>
    <input id="password" type="password" name="password" placeholder="••••••••" autocomplete="current-password" required>
  </div>
  <button type="submit">Sign in</button>
</form>`
    : ''
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · BrainCache</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f8fafc;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --btn-bg: #ffffff;
    --btn-hover: #f1f5f9;
    --btn-border: #cbd5e1;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --err-bg: #fef2f2;
    --err-border: #fecaca;
    --err-text: #dc2626;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b0f19;
      --card: #111827;
      --border: #1f2937;
      --text: #f8fafc;
      --muted: #94a3b8;
      --btn-bg: #1f2937;
      --btn-hover: #283548;
      --btn-border: #374151;
      --err-bg: rgba(220, 38, 38, 0.12);
      --err-border: rgba(220, 38, 38, 0.3);
      --err-text: #fca5a5;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    background-image: radial-gradient(circle at 50% 0%, rgba(37, 99, 235, 0.12), transparent 55%);
    color: var(--text);
  }
  .card {
    width: min(380px, 100%);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 32px 28px;
    box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.25);
    display: grid;
    gap: 20px;
  }
  .brand {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 10px;
  }
  .logo {
    width: 52px;
    height: 52px;
    border-radius: 14px;
    background: #0f172a;
    border: 1px solid rgba(99, 102, 241, 0.3);
    display: grid;
    place-items: center;
    box-shadow: 0 10px 24px -6px rgba(59, 130, 246, 0.45);
  }
  h1 { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; margin: 0; }
  .sub { font-size: 14px; color: var(--muted); margin: 0; }
  form { display: grid; gap: 14px; }
  .field { display: grid; gap: 6px; }
  label { font-size: 13px; font-weight: 500; color: var(--muted); }
  input, button, .google {
    font: inherit;
    font-size: 14px;
    font-weight: 500;
    padding: 11px 14px;
    border-radius: 10px;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
  }
  input {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    outline: none;
  }
  input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.2); }
  button {
    background: var(--accent);
    color: white;
    border: 0;
    cursor: pointer;
  }
  button:hover { background: var(--accent-hover); }
  .google {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    text-decoration: none;
    color: var(--text);
    background: var(--btn-bg);
    border: 1px solid var(--btn-border);
  }
  .google:hover { background: var(--btn-hover); }
  .google:active, button:active { transform: scale(0.99); }
  .divider {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--muted);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .divider::before, .divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .err {
    background: var(--err-bg);
    border: 1px solid var(--err-border);
    color: var(--err-text);
    font-size: 13px;
    padding: 10px 12px;
    border-radius: 10px;
    margin: 0;
    text-align: center;
  }
</style></head>
<body><main class="card">
  <div class="brand">
    <div class="logo" aria-hidden="true">
      <svg width="34" height="34" viewBox="0 0 64 64" fill="none">
        <defs>
          <linearGradient id="core" x1="20" y1="20" x2="44" y2="44" gradientUnits="userSpaceOnUse">
            <stop stop-color="#60A5FA"/>
            <stop offset="1" stop-color="#6366F1"/>
          </linearGradient>
        </defs>
        <path d="M32 10L51 21V43L32 54L13 43V21L32 10Z" stroke="#E2E8F0" stroke-width="4" stroke-linejoin="round"/>
        <path d="M32 10V24M13 21L25 28M51 21L39 28M32 54V40" stroke="#94A3B8" stroke-width="3" stroke-linecap="round"/>
        <path d="M32 20L42 26V38L32 44L22 38V26L32 20Z" fill="url(#core)"/>
        <path d="M32 20V32M32 32L42 26M32 32L22 26" stroke="#DBEAFE" stroke-width="2" stroke-linecap="round"/>
      </svg>
    </div>
    <h1>BrainCache</h1>
    <p class="sub">Sign in to access your knowledge cache</p>
  </div>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
  ${google}
  ${divider}
  ${password}
</main></body></html>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}
