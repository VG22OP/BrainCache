import type { Store } from '../storage/store.js'
import { mayUse, type AuthConfig } from './config.js'
import { safeEqual } from './crypto.js'
import { loginPage } from './pages.js'
import { sessionCookie } from './session.js'
import { redirect } from './http.js'

const MAX_FAILS = 10
const FAIL_WINDOW_S = 15 * 60

/** The owner's backup sign-in. Failures are counted per IP to slow guessing. */
export async function passwordLogin(req: Request, cfg: AuthConfig, kv: Store): Promise<Response> {
  if (!cfg.password) return loginPage(cfg)
  const failKey = `login-fail:${req.headers.get('cf-connecting-ip') ?? 'local'}`
  const fails = Number((await kv.get(failKey)) ?? 0)
  if (fails >= MAX_FAILS) return loginPage(cfg, 'Too many attempts. Try again in 15 minutes.', 429)
  const form = await req.formData().catch(() => null)
  const given = String(form?.get('password') ?? '')
  const email = String(form?.get('email') ?? '').trim().toLowerCase()
  const passwordOk = await safeEqual(given, cfg.password)
  // One message for both cases, so it doesn't reveal which emails exist.
  if (!given || !passwordOk || email !== cfg.owner || !mayUse(cfg, email)) {
    await kv.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW_S })
    return loginPage(cfg, 'Wrong email or password.', 401)
  }
  return redirect('/', [await sessionCookie(req, cfg, kv, email, 'password')])
}
