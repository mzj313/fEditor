/**
 * 口语语料库：选中中文后给出地道说法与正式说法。
 * 数据来自 speech-translator 的人工语料，匹配保持保守：
 * 精确 → 变体 → 长度差不超过 2 的近似。
 * 刻意不做上游的拼音同音兜底：那一层是为 ASR 错字准备的，
 * 编辑器里输入都是人工选区，同音误命中反而会给出不相干的句子。
 */
import bank from "../data/phrasebank.json";

export interface PhraseItem {
  id: string;
  scene?: string;
  zh: string;
  variants?: string[];
  say: string;
  alt: string;
  tip?: string;
  trap?: string;
  tags?: string[];
  status?: string;
}

export type PhraseMatch = "exact" | "variant" | "near";

export interface PhraseHit {
  item: PhraseItem;
  match: PhraseMatch;
}

const PUNCT = /[，。！？、；：,.!?;:\s…—~"'「」『』()（）]/g;
const TAIL_PARTICLE = /[吧啊呢嘛哦哈呀呗啦啰]+$/;
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

export function normalizePhrase(text: string): string {
  let s = text.replace(PUNCT, "");
  // 语气词可能叠着出现（“吧啊”），与上游一致，最多剥离三次
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(TAIL_PARTICLE, "");
    if (next === s) break;
    s = next;
  }
  return s;
}

export function hasCjk(text: string): boolean {
  return CJK.test(text);
}

interface Indexed {
  item: PhraseItem;
  zh: string;
  variants: string[];
}

const INDEX: Indexed[] = (bank as { items: PhraseItem[] }).items.map((item) => ({
  item,
  zh: normalizePhrase(item.zh),
  variants: (item.variants ?? []).map(normalizePhrase),
}));

export function lookupPhrase(text: string): PhraseHit | null {
  const query = normalizePhrase(text);
  if (!query) return null;

  for (const entry of INDEX) {
    if (entry.zh === query) return { item: entry.item, match: "exact" };
  }
  for (const entry of INDEX) {
    if (entry.variants.includes(query)) return { item: entry.item, match: "variant" };
  }

  let best: { item: PhraseItem; length: number } | null = null;
  for (const entry of INDEX) {
    for (const candidate of [entry.zh, ...entry.variants]) {
      if (!candidate || Math.abs(candidate.length - query.length) > 2) continue;
      if (!candidate.includes(query) && !query.includes(candidate)) continue;
      if (!best || candidate.length > best.length) best = { item: entry.item, length: candidate.length };
    }
  }
  return best ? { item: best.item, match: "near" } : null;
}
