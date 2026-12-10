// 语言表:识别语言(ASR 的 language 参数)和翻译目标语言。纯数据,浏览器和服务器共用(不依赖界面语言状态)
export type Lang = "zh" | "en";
export const LANGS: Record<string, Record<Lang, string> & { asr: string | null }> = {
  ja: { zh: "日语", en: "Japanese", asr: "ja" }, zh: { zh: "中文", en: "Chinese", asr: "zh" }, en: { zh: "英语", en: "English", asr: "en" },
  ko: { zh: "韩语", en: "Korean", asr: "ko" }, fr: { zh: "法语", en: "French", asr: "fr" }, de: { zh: "德语", en: "German", asr: "de" },
  es: { zh: "西班牙语", en: "Spanish", asr: "es" }, auto: { zh: "自动检测", en: "Auto-detect", asr: null },
};
export const TARGETS: Record<string, Record<Lang, string>> = {
  "zh-Hans": { zh: "简体中文", en: "Simplified Chinese" }, "zh-Hant": { zh: "繁體中文", en: "Traditional Chinese" }, en: { zh: "英语", en: "English" },
  ja: { zh: "日语", en: "Japanese" }, ko: { zh: "韩语", en: "Korean" }, fr: { zh: "法语", en: "French" }, de: { zh: "德语", en: "German" }, es: { zh: "西班牙语", en: "Spanish" },
};
export const srcName = (c: string, l: Lang): string => (LANGS[c] || LANGS.auto)[l];
export const tgtName = (c: string, l: Lang): string => (TARGETS[c] || TARGETS["zh-Hans"])[l];
