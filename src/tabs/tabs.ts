import type { Tab } from "../core/tab-model";

/**
 * 标签运行时状态：id 生成、未命名计数、Tab 工厂与 TabStore。
 * Tab 的结构定义在 core/tab-model，纯函数分类在 core/file-kind，
 * 这里只保留有状态的部分，避免全项目为了取个 basename 就依赖本模块。
 */

let seq = 0;
let untitled = 0;

export function tabId(): string {
  seq += 1;
  return `t${seq}`;
}

export function nextUntitledTitle(): string {
  untitled += 1;
  return `未命名-${untitled}`;
}

/** 恢复会话时同步计数器，避免新标签与已有「未命名-N」重名 */
export function noteUntitledTitle(title: string): void {
  // 画板等带扩展名的草稿（未命名-3.svg）同样要占号，否则重启后会重名
  const matched = /^未命名-(\d+)(\.[^.]+)?$/.exec(title);
  if (matched) untitled = Math.max(untitled, Number(matched[1]));
}

export function createTab(partial: Partial<Tab> = {}): Tab {
  return {
    id: partial.id ?? tabId(),
    path: partial.path ?? null,
    title: partial.title ?? nextUntitledTitle(),
    dirty: partial.dirty ?? false,
    encoding: partial.encoding ?? "UTF-8",
    eol: partial.eol ?? "LF",
    hasBom: partial.hasBom ?? false,
    mtime: partial.mtime ?? 0,
    size: partial.size ?? 0,
    savedText: partial.savedText ?? "",
    state: partial.state ?? null,
    loaded: partial.loaded ?? false,
    scrollTop: partial.scrollTop ?? 0,
    previewScrollTop: partial.previewScrollTop ?? 0,
    preview: partial.preview ?? false,
    error: partial.error ?? null,
    langApplied: partial.langApplied ?? false,
    pendingCursor: partial.pendingCursor ?? null,
    binary: partial.binary,
    large: partial.large,
    canvas: partial.canvas,
    diff: partial.diff,
  };
}

export class TabStore {
  tabs: Tab[] = [];
  activeId: string | null = null;

  add(tab: Tab): void {
    // 会话恢复会沿用上次的 id（t1、t2…），而 tabId() 的计数每次启动从 0 开始，
    // 重名会让 get() 命中旧标签，导致切换标签时显示成另一个文件的内容
    let guard = 0;
    while (this.get(tab.id) && guard < 1000) {
      tab.id = tabId();
      guard += 1;
    }
    this.tabs.push(tab);
  }

  get(id: string | null): Tab | null {
    if (!id) return null;
    return this.tabs.find((tab) => tab.id === id) ?? null;
  }

  get active(): Tab | null {
    return this.get(this.activeId);
  }

  setActive(id: string): void {
    if (this.get(id)) this.activeId = id;
  }

  remove(id: string): void {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    this.tabs.splice(index, 1);
    if (this.activeId === id) {
      const next = this.tabs[index] ?? this.tabs[index - 1] ?? null;
      this.activeId = next ? next.id : null;
    }
  }
}
