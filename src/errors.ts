// 把各种错误换成给用户看的一句话。原始信息只写进控制台(调用方 console.error),界面上不出现 HTTP 状态码、接口原文
import { t } from "./i18n";

/** 文字本身就是给用户看的(已经翻译好的)错误:errText 原样显示 */
export class UserError extends Error {}

/** e 可以是 Error、DOMException、ApiError,也可以是上游推来的错误文本 */
export function errText(e: unknown): string {
  const name = e && typeof e === "object" ? String((e as { name?: unknown }).name || "") : "";
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (e instanceof UserError) return e.message;
  // 服务器返回的错误(api.ts 的 ApiError):按 status 判断。不 import api.ts,免得引入它的依赖
  const status = e instanceof Error ? (e as { status?: unknown }).status : undefined;
  if (typeof status === "number" && status > 0) {
    if (status === 401) return t("err.auth");
    if (status === 408 || status === 504) return t("err.timeout");
    if (status === 413) return t("err.tooBig");
    if (status === 429) return t("err.busy");
    if (status >= 500) return t("err.server");
    return t("err.generic");
  }
  // 麦克风(getUserMedia)
  if (name === "NotAllowedError" || name === "SecurityError") return t("err.micDenied");
  if (name === "NotFoundError" || name === "OverconstrainedError") return t("err.micNone");
  if (name === "NotReadableError") return t("err.micBusy");
  if (name === "QuotaExceededError") return t("err.storage");
  if (name === "AbortError" || name === "TimeoutError" || /time(d)?\s?out/i.test(msg)) return t("err.timeout");
  if (/rate.?limit|too many requests|\b429\b/i.test(msg)) return t("err.busy");
  if ((e instanceof TypeError && /fetch|network|load failed/i.test(msg)) || /network|failed to fetch|websocket/i.test(msg)) return t("err.network");
  return t("err.generic");
}
