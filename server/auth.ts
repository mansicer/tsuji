// 密码登录(ACCESS_PASSWORD):会话 cookie = base64url(名字).过期时间(ms).HMAC-SHA256
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const COOKIE = "tsuji_session";
export const SESSION_MS = 30 * 86400_000;
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** 没给 AUTH_SECRET 时由密码派生:改密码即全部下线 */
export const sessionKey = (password: string, secret?: string) => secret || createHash("sha256").update("tsuji-session\0" + password).digest("hex");

/** 两边先各自 sha256 再比,长度不同也不泄露时间差 */
export function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

export function signSession(key: string, name: string, now = Date.now()): string {
  const body = `${b64(name)}.${now + SESSION_MS}`;
  return `${body}.${b64(createHmac("sha256", key).update(body).digest())}`;
}

/** 返回名字;签名不对、过期或格式错都返回 null */
export function verifySession(key: string, v: string | undefined, now = Date.now()): string | null {
  const m = v?.match(/^([A-Za-z0-9_-]*)\.(\d+)\.([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  const want = createHmac("sha256", key).update(`${m[1]}.${m[2]}`).digest(), got = Buffer.from(m[3], "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want) || Number(m[2]) <= now) return null;
  return Buffer.from(m[1], "base64url").toString("utf8") || null;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function sessionCookie(value: string, secure: boolean, maxAgeSec = SESSION_MS / 1000): string {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}
