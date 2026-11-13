/**
 * The maintenance page's back door: the corner sequence on the closed page reveals a box, and the code typed there
 * comes here. The right code gets a cookie that vercel.json reads to serve the app instead of the closed page. The
 * code is checked here, not in the page, so it never ships to browsers.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { addCookies } from '../lib/chatgpt.ts';
import { PASS_COOKIE, PASS_TOKEN } from '../lib/auth.ts';
import { ApiError, rateLimit, readJson, route, sendJson } from '../lib/http.ts';

const CODE = 'pointer';

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

export default route(['POST'], async (req, res) => {
  rateLimit(req, 8, 4, 'unlock');
  const { code } = await readJson<{ code?: unknown }>(req);
  const given = typeof code === 'string' ? code.trim().toLowerCase() : '';
  if (!timingSafeEqual(digest(given), digest(CODE))) throw new ApiError(401, 'No.', 'wrong_code');
  const secure = process.env.VERCEL === '1' ? '; Secure' : '';
  addCookies(res, [`${PASS_COOKIE}=${PASS_TOKEN}; Path=/; Max-Age=${60 * 60 * 24 * 90}; HttpOnly; SameSite=Lax${secure}`]);
  sendJson(res, 200, { ok: true });
});
