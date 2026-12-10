// 摘要:整段记录一次发给模型;估算超过模型上下文的 40% 就按行切成几段,每段先写详细笔记,最后合并成摘要。
// 估算偏保守,接口仍报上下文超长时把每段减半重来。chat 由调用方给(服务器转发上游),抛错时带 tooLong 表示上下文超长
import { estTokens, splitByTokens } from "../tokens";
import { glossaryForLLM, type PromptCfg } from "../prompts";
import { tgtName } from "./langs";

export const CONTEXT: Record<string, number> = { "gpt-6.1-sol": 500000, "gpt-6-luna": 272000 };
export type RecapStep = { kind: "part"; i: number; n: number } | { kind: "merge"; n: number };

export async function makeRecap(cfg: PromptCfg, model: string, rows: string[], chat: (prompt: string) => Promise<string>, onStep: (s: RecapStep) => void, budgetOverride = 0): Promise<string> {
  const tgt = tgtName(cfg.tpl.target || "", "en"), ctx = glossaryForLLM(cfg);
  const intro = `a live subtitle log of "${cfg.tpl.name}" (ASR + live correction; may still contain recognition errors)`;
  const final = `Write in ${tgt}, plain text:\n1. Summary (about 300 words or 300 characters): what happened, segments, highlights and important announcements (events, merchandise, release dates — list dates exactly).\n2. Section by section: split by segment/topic, give each a short heading, and rewrite the content as clear, complete prose.\n3. Uncertain points: places where the ASR may have misheard or that cannot be determined.`;
  let budget = budgetOverride || Math.floor((CONTEXT[model] || 128000) * 0.4) - estTokens(ctx) - 2000;
  for (let attempt = 0; ; attempt++) {
    const parts = splitByTokens(rows, budgetOverride ? budget : Math.max(budget, 4000));
    try {
      if (parts.length === 1) return await chat(`Below is ${intro}. ${final}\n\nTemplate context:\n${ctx}\n\nLog (time | original | live translation):\n${rows.join("\n")}`);
      const notes: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        onStep({ kind: "part", i: i + 1, n: parts.length });
        notes.push(await chat(`Below is part ${i + 1} of ${parts.length} of ${intro}. Write detailed notes in ${tgt}, plain text, for a later merge into one summary: go through this part in order, split by segment/topic with the time range and a short heading, and rewrite what was said as clear prose. Keep every announcement, name, number and date exactly. End with a list of places where the ASR may have misheard.\n\nTemplate context:\n${ctx}\n\nLog (time | original | live translation):\n${parts[i].join("\n")}`));
      }
      onStep({ kind: "merge", n: parts.length });
      return await chat(`Below are notes on ${parts.length} consecutive parts of ${intro}, written part by part. Merge them into one result. ${final}\n\nTemplate context:\n${ctx}\n\n` + notes.map((x, i) => `=== Part ${i + 1} of ${parts.length} ===\n${x}`).join("\n\n"));
    } catch (e) {
      if (!(e as { tooLong?: boolean }).tooLong || attempt >= 3) throw e;
      budget = Math.floor(budget / 2);
    }
  }
}
