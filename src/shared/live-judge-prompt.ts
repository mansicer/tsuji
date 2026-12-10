// 实时说话人判定的提示词和 schema(纯函数,浏览器和服务器共用;循环状态留在 spk/live-judge.ts)
import type { GlossEntry } from "../glossary";
import type { NameSrc } from "../spk/live-schedule";

export type { NameSrc };
/** spk/live.ts 的 LiveSpkApi 里判定用到的部分 */
export interface JudgeApiGroup { id: number; letter: string; name: string | null; src: NameSrc | null; dur: number }
export interface JudgeApiLine { id: number; text: string; g: number | null; aStart: number }
/** 提示词用到的模板字段和出演者 */
export interface LiveJudgePromptCfg { tpl: { description?: string; spkNotes?: string; source?: string }; glossary: { people: GlossEntry[] } }

export type Evidence = "intro" | "called" | "context" | "none";
export const EVIDENCE: Evidence[] = ["intro", "called", "context", "none"];

export const LIVE_JUDGE_SYSTEM = `You name the speakers of a live recording (radio show, talk, meeting) while it is happening.
A speaker-embedding model clusters voices into groups A, B, C, ... A group is usually one person but can mix people with similar voices. You get a summary of every group (seconds of speech, current name and where it came from), a few earlier lines you have already seen (context only), and the new subtitle lines since your previous call, each tagged with its group ("[B]", or "[B: Name]" when the group is already named, "[?]" when no group yet). A line you saw earlier as "[?]" may come again among the new lines once its group is known.
For each group decide its name:
- evidence "intro": in the new lines the group's speaker introduces themself by name.
- evidence "called": someone addresses this person by name and the group's speaker answers right after (the call may be in an earlier context line, the answer in a new line).
- evidence "context": strong but indirect evidence (hosting/reading the script as the known host, speaker cues from the template, turn-taking). Use only when fairly sure.
- evidence "none" with name null: no new evidence. This is the normal answer; keep a group's current name by returning null/none unless these lines clearly show it is wrong.
Rules:
- Change a name only with clear evidence in these lines. Prefer no name over a wrong one; never invent names.
- {PEOPLE}
- Never rename a group marked "locked" (named by the user or matched to a saved voiceprint); return null/none for it.
- A voice actor's own voice can belong to the character they play (and vice versa): pick the actor or character name according to how people introduce themselves in this recording.
- Two groups may be the same person. Return one entry per listed group, using its letter as id.`;

export const LIVE_JUDGE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["groups"],
  properties: {
    groups: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "name", "evidence"],
      properties: { id: { type: "string" }, name: { type: ["string", "null"] }, evidence: { type: "string", enum: EVIDENCE } } } },
  },
};

const SRC_LABEL: Record<NameSrc, string> = { manual: "named by user", library: "voice library match", "gpt-evidence": "from your earlier evidence", "gpt-guess": "your earlier guess" };
export const locked = (g: JudgeApiGroup) => g.src === "manual" || g.src === "library";

/** 组摘要 + 上下文旧句 + 新句 → user 消息 */
export function liveJudgePrompt(c: LiveJudgePromptCfg, groups: JudgeApiGroup[], lines: JudgeApiLine[], ctx: JudgeApiLine[] = []): string {
  const people = c.glossary.people.map((p) => "- " + [p.src, p.reading && "reading: " + p.reading, p.tgt && "translation: " + p.tgt, p.notes && "notes: " + p.notes].filter(Boolean).join(" | ")).join("\n");
  const gs = groups.map((g) => `- ${g.letter}: ${Math.round(g.dur)} s of speech, ` + (g.name ? `name: ${g.name} (${g.src ? SRC_LABEL[g.src] : "?"})` : "unnamed") + (locked(g) ? ", locked" : "")).join("\n");
  const by = new Map(groups.map((g) => [g.id, g]));
  const tag = (id: number | null) => { const g = id == null ? null : by.get(id); return !g ? "[?]" : g.name ? `[${g.letter}: ${g.name}]` : `[${g.letter}]`; };
  return [
    c.tpl.description && "Background:\n" + c.tpl.description,
    c.tpl.spkNotes && "Speaker cues:\n" + c.tpl.spkNotes,
    "Known people:\n" + (people || "(none)"),
    "Voice groups:\n" + gs,
    ctx.length && "Earlier lines (context only, already judged):\n" + ctx.map((l) => `${tag(l.g)} ${l.text}`).join("\n"),
    "New lines:\n" + lines.map((l) => `${tag(l.g)} ${l.text}`).join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** 系统提示:有出演者名单时只许用名单里的名字 */
export function liveJudgeSystem(people: GlossEntry[]): string {
  return LIVE_JUDGE_SYSTEM.replace("{PEOPLE}", people.length ? "Use only names from the known people list, spelled exactly as listed (original spelling)." : "There is no known people list: give a name only when someone states it in these lines (intro/called).");
}
