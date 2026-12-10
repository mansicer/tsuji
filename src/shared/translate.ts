// 翻译请求:系统提示 + 「Running notes / Recent context / New ASR segments」user 消息 + 输出 schema(纯函数,服务器用)
import { SYSTEM, SCHEMA } from "../prompts";
import { memoPrompt } from "../memo";
import { parseGlossary, type Glossary } from "../glossary";
import { srcName, tgtName } from "./langs";

export interface TranslateTpl { name?: string; source?: string; target?: string; description?: string; style?: string; asrPrompt?: string; glossary?: string | Glossary }
export interface TranslateReq { tpl: TranslateTpl; tplHash?: string; memo: string[]; context: { src: string; tgt: string }[]; segments: { id: number; asr: string }[] }

/** 模板哈希(tplHash)哈希的文字:进提示词的全部模板字段按固定顺序;客户端用 SHA-256 hex,服务器用同一函数核对 */
export function tplCanon(t: TranslateTpl): string {
  return JSON.stringify([t.name ?? "", t.source ?? "", t.target ?? "", t.description ?? "", t.style ?? "", t.asrPrompt ?? "", t.glossary ?? ""]);
}
/** glossary 可以是模板里的文本,也可以是解析好的 { people, terms } */
export function toGlossary(g: TranslateTpl["glossary"]): Glossary {
  return typeof g === "string" || g == null ? parseGlossary(g) : { people: g.people || [], terms: g.terms || [] };
}
export function translateMessages(r: TranslateReq): { role: "system" | "user"; content: string }[] {
  const tpl = r.tpl || {}, cfg = { tpl: { ...tpl, glossary: undefined }, glossary: toGlossary(tpl.glossary) };
  const ctx = (r.context || []).map((l) => `${l.src} → ${l.tgt}`).join("\n") || "(none)";
  const user = `Running notes:\n${memoPrompt(r.memo || [])}\n\nRecent context (already translated, reference only):\n${ctx}\n\nNew ASR segments:\n` + JSON.stringify((r.segments || []).map((s) => ({ id: s.id, asr: s.asr })));
  return [{ role: "system", content: SYSTEM(cfg, srcName(tpl.source || "", "en"), tgtName(tpl.target || "", "en")) }, { role: "user", content: user }];
}
export const TRANSLATE_FORMAT = { type: "json_schema", json_schema: { name: "subtitles", strict: true, schema: SCHEMA } };
