import type { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { EditorController } from "../editor/editor";
import type { FileTree } from "../files/file-tree";
import type { LineSearchHit } from "../core/line-search-types";
import type { TerminalPanel } from "../ui/terminal";
import type { TabStore } from "../tabs/tabs";
import type { Tab } from "../core/tab-model";

/**
 * 主窗口的全局共享对象。
 * main.ts 作为装配根创建这些对象后一次性注入，各业务模块只读使用，
 * 避免模块间互相 import 形成环（与 session-state 的 init 注入同一思路）。
 */
export interface AppContext {
  appWindow: WebviewWindow;
  store: TabStore;
  editor: EditorController;
  tree: FileTree;
  terminal: TerminalPanel;
  /** 当前主题；设置面板切换时由 main.ts 更新 */
  theme: "light" | "dark";
  /** 自动换行开关；设置面板切换时由 main.ts 更新 */
  wrapEnabled: boolean;
  /** 展开侧栏；由 main.ts 注入，避免 file-open 反向 import sidebar 形成环 */
  expandSidebar(): void;
  /** 把整文件搜索命中渲染到侧栏；由 main.ts 注入，避免 large-file 反向依赖 sidebar */
  showLineSearchResults(
    title: string,
    hits: LineSearchHit[],
    onPick: (hit: LineSearchHit) => void,
  ): void;
  /** 在主编辑区打开文件；由 main.ts 注入，预览模块不必反向依赖 file-open */
  openFile(path: string): Promise<void>;
  /** 保存后刷新文件树的 Git 颜色；由 main.ts 注入，tabs 层不必知道 git 存在 */
  refreshGitStatus(): void;
  /** Git 对比标签的显示与隐藏；由 main.ts 注入，方向为 git → tabs 单向 */
  hideDiff(): void;
  renderDiffTab(tab: Tab): void;
}

export const app = {} as AppContext;

export function initAppContext(ctx: AppContext): void {
  Object.assign(app, ctx);
}
