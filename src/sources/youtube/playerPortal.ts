/**
 * The YouTube player portal.
 *
 * Chromium delivers pointer events to a cross-origin iframe with remapped
 * coordinates whenever an ancestor carries a CSS transform — and the canvas
 * world pans and zooms through one. The events arrive, but the embedded
 * player's hover-driven UI (control bar, settings gear, progress previews)
 * never reacts to them. Even a plain translate3d ancestor breaks it.
 *
 * So the player iframe does not live in the transformed world. This portal is
 * a transform-free layer where each YouTube window keeps a host div; a
 * placeholder inside the window's frame supplies the on-screen rect, and every
 * animation frame the host is repositioned to sit exactly on top of it. The
 * iframe is never reparented (that would reload it and drop playback); only
 * its inline geometry changes.
 *
 * Stacking: hosts sit above the world but below the canvas toolbar; a window
 * maximized in place lifts its host above the toolbar, matching the raised
 * viewport. When a window with a higher z covers the video, the host hides so
 * the covering window paints in front (the placeholder shows a quiet wash
 * while the audio keeps playing).
 */

let root: HTMLElement | null = null
let raf = 0

/** One YouTube window: a placeholder in the world, a host in the portal. */
interface Player {
  placeholder: HTMLElement
  host: HTMLElement
}

const players = new Map<string, Player>()

/** App.vue mounts the container inside .main; it must never be transformed. */
export function setPortalRoot(el: HTMLElement | null) {
  root = el
  for (const p of players.values()) {
    if (root) root.appendChild(p.host)
    else p.host.remove()
  }
}

function sync() {
  raf = 0
  // Read phase: every placeholder rect plus every frame rect (for cover
  // detection), before any style writes dirty the layout again.
  const frames = [...document.querySelectorAll<HTMLElement>('.frame')].map((f) => ({
    el: f,
    z: parseInt(f.style.zIndex, 10) || 1,
    rect: f.getBoundingClientRect(),
  }))
  const writes: Array<() => void> = []

  for (const p of players.values()) {
    // Full screen: the browser sizes the host; don't hide or move it.
    if (document.fullscreenElement === p.host) continue
    const rect = p.placeholder.getBoundingClientRect()
    const frame = p.placeholder.closest<HTMLElement>('.frame')
    const z = frame ? parseInt(frame.style.zIndex, 10) || 1 : 1
    const cls = frame?.classList
    const maximized = !!cls?.contains('is-maximized-in-world')
    const hidden =
      rect.width < 2 ||
      rect.height < 2 ||
      !!cls?.contains('is-suspended') ||
      !!cls?.contains('is-materializing') ||
      isCovered(rect, z, frame, frames)
    // Round only the corners where the video meets the window's own rounded
    // corners; the rest stay square so nothing clips where the video touches
    // the header or the transcript panel.
    const fr = frame ? frames.find((f) => f.el === frame)?.rect : undefined
    const near = (a: number, b: number) => Math.abs(a - b) < 2
    const radius =
      fr && near(rect.left, fr.left) && near(rect.top, fr.top) ? 'var(--radius-large)' : '0'
    const radiusR =
      fr && near(rect.right, fr.right) && near(rect.top, fr.top) ? 'var(--radius-large)' : '0'
    const radiusB =
      fr && near(rect.right, fr.right) && near(rect.bottom, fr.bottom) ? 'var(--radius-large)' : '0'
    const radiusL =
      fr && near(rect.left, fr.left) && near(rect.bottom, fr.bottom) ? 'var(--radius-large)' : '0'

    const host = p.host
    writes.push(() => {
      host.style.left = `${rect.left}px`
      host.style.top = `${rect.top}px`
      host.style.width = `${rect.width}px`
      host.style.height = `${rect.height}px`
      host.style.borderRadius = `${radius} ${radiusR} ${radiusB} ${radiusL}`
      // Above the world, below the toolbar (30); a maximized window rises
      // above it like the maximized viewport does, but stays under the
      // Notion panel (same z, later in the DOM).
      host.style.zIndex = maximized ? '40' : `${Math.min(Math.max(z, 1), 29)}`
      host.style.display = hidden ? 'none' : ''
      // The placeholder is inside the frame and stays black behind the
      // hidden host; a quiet wash says "still playing", not "broken".
      p.placeholder.classList.toggle('yt-player-away', hidden)
    })
  }

  for (const w of writes) w()
  loop()
}

function isCovered(
  rect: DOMRect,
  z: number,
  ownFrame: HTMLElement | null,
  frames: Array<{ el: HTMLElement; z: number; rect: DOMRect }>,
) {
  if (frames.length < 2) return false
  for (const f of frames) {
    if (f.el === ownFrame || f.z <= z) continue
    if (rect.left < f.rect.right && rect.right > f.rect.left && rect.top < f.rect.bottom && rect.bottom > f.rect.top) {
      return true
    }
  }
  return false
}

function loop() {
  if (!raf && players.size) raf = requestAnimationFrame(sync)
}

/** Create the host a fresh player will mount into. The old one, if any, goes. */
export function createPlayerHost(key: string, placeholder: HTMLElement): HTMLElement {
  const previous = players.get(key)
  previous?.host.remove()
  const host = document.createElement('div')
  host.className = 'player-portal__host'
  root?.appendChild(host)
  players.set(key, { placeholder, host })
  sync()
  loop()
  return host
}

/** Drop a window's host when its player is destroyed or unmounts. */
export function removePlayerHost(key: string) {
  const p = players.get(key)
  if (!p) return
  p.host.remove()
  p.placeholder.classList.remove('yt-player-away')
  players.delete(key)
  if (!players.size && raf) {
    cancelAnimationFrame(raf)
    raf = 0
  }
}
