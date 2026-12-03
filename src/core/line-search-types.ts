/**
 * 侧栏「行搜索命中」模型。
 * 单独成文件是为了让 large-file 只依赖这个类型，而不必反向 import 整个 sidebar：
 * 侧栏目前仍是搜索结果的展示宿主，但调用方向应为 sidebar ← large-file 注入。
 */
export interface LineSearchHit {
  line: number;
  offset: number;
  text: string;
  /** 大文件当前块的「块N」标记；缺省显示行号数字 */
  label?: string;
}
