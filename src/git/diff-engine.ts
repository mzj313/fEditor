//! 行级文本差异引擎：文本对比插件与 Git 对比标签页共用。
//! 输入两段文本，输出左右对齐的差异行，渲染方式由调用方决定。

/** 差异行的类型：相同 / 修改（左右都有但内容不同） / 仅新增 / 仅删除 */
export type DiffKind = "equal" | "mod" | "add" | "del";

export interface DiffRow {
  leftNo: number | null;
  leftText: string | null;
  rightNo: number | null;
  rightText: string | null;
  kind: DiffKind;
}

/**
 * DP 规模上限（单元格数）。行级 LCS 需要 (n+1)*(m+1) 个格子，
 * 超过这个量级时改用「中间整块替换」，避免大文件把内存吃满。
 */
const MAX_DP_CELLS = 4_000_000;

/** 单次最多渲染多少行，防止超大文件把 DOM 撑爆 */
export const MAX_RENDER_ROWS = 20_000;

/** 按行切分；统一换行符并丢掉末尾因换行产生的空串 */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface DiffOp {
  type: "equal" | "del" | "ins";
  ai: number;
  bi: number;
}

/** 行级 LCS：返回把 a 变成 b 的操作序列 */
function lcsOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((_, j) => ({ type: "ins" as const, ai: 0, bi: j }));
  if (m === 0) return a.map((_, i) => ({ type: "del" as const, ai: i, bi: 0 }));

  if (n * m > MAX_DP_CELLS) {
    // 规模过大：左侧全部删除、右侧全部新增，交给上层配对成「修改」
    const ops: DiffOp[] = [];
    for (let i = 0; i < n; i++) ops.push({ type: "del", ai: i, bi: 0 });
    for (let j = 0; j < m; j++) ops.push({ type: "ins", ai: 0, bi: j });
    return ops;
  }

  const width = m + 1;
  // dp[i * width + j] = a[i..] 与 b[j..] 的 LCS 长度，从后往前填表
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", ai: i, bi: j });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: "del", ai: i, bi: j });
      i++;
    } else {
      ops.push({ type: "ins", ai: i, bi: j });
      j++;
    }
  }
  while (i < n) ops.push({ type: "del", ai: i++, bi: j });
  while (j < m) ops.push({ type: "ins", ai: i, bi: j++ });
  return ops;
}

/** 把两段文本算成按行对齐的差异行 */
export function buildDiffRows(leftText: string, rightText: string): DiffRow[] {
  const a = splitLines(leftText);
  const b = splitLines(rightText);

  // 公共前后缀先剥离，既省 DP 内存也能让结果更直观（前后未改动部分直接对齐）
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const rows: DiffRow[] = [];
  for (let k = 0; k < start; k++) {
    rows.push({ leftNo: k + 1, leftText: a[k], rightNo: k + 1, rightText: b[k], kind: "equal" });
  }

  // 中间段：连续的删除与新增按顺序两两配对成「修改」，多出来的单独成行
  const ops = lcsOps(a.slice(start, endA), b.slice(start, endB));
  let deletes: number[] = [];
  let inserts: number[] = [];
  const flush = (): void => {
    const paired = Math.min(deletes.length, inserts.length);
    for (let k = 0; k < paired; k++) {
      const ai = start + deletes[k];
      const bi = start + inserts[k];
      rows.push({
        leftNo: ai + 1,
        leftText: a[ai],
        rightNo: bi + 1,
        rightText: b[bi],
        kind: "mod",
      });
    }
    for (let k = paired; k < deletes.length; k++) {
      const ai = start + deletes[k];
      rows.push({ leftNo: ai + 1, leftText: a[ai], rightNo: null, rightText: null, kind: "del" });
    }
    for (let k = paired; k < inserts.length; k++) {
      const bi = start + inserts[k];
      rows.push({ leftNo: null, leftText: null, rightNo: bi + 1, rightText: b[bi], kind: "add" });
    }
    deletes = [];
    inserts = [];
  };

  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      const ai = start + op.ai;
      const bi = start + op.bi;
      rows.push({
        leftNo: ai + 1,
        leftText: a[ai],
        rightNo: bi + 1,
        rightText: b[bi],
        kind: "equal",
      });
    } else if (op.type === "del") {
      deletes.push(op.ai);
    } else {
      inserts.push(op.bi);
    }
  }
  flush();

  for (let k = 0; endA + k < a.length; k++) {
    const ai = endA + k;
    const bi = endB + k;
    rows.push({
      leftNo: ai + 1,
      leftText: a[ai],
      rightNo: bi + 1,
      rightText: b[bi],
      kind: "equal",
    });
  }
  return rows;
}
