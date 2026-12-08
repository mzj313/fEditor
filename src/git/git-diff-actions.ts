//! 文件树 Git 菜单背后的动作：与 HEAD / 历史版本对比、撤销修改、加入暂存区。
//! 对比结果打开在独立标签页（diff-tab），本模块只负责取数据、弹确认框。

import { invoke } from "@tauri-apps/api/core";
import { app } from "../app/app-context";
import { ask, closeModal, makeDialogMovable, message } from "../ui/dialogs";
import { openGitDiff } from "./diff-tab";
import { activeText } from "../app/session-state";
import { showTransientStatus } from "../ui/statusbar";
import { reloadTab } from "../tabs/tab-save";
import { basename, normalizePath } from "../core/format";

interface GitBlob {
  exists: boolean;
  content: string;
  encoding: string;
  binary: boolean;
}

interface GitCommit {
  hash: string;
  short: string;
  date: string;
  author: string;
  subject: string;
}

/** 某个版本里的文件内容：该版本没有这个路径时返回 null */
export async function readRevision(path: string, rev: string): Promise<string | null> {
  const blob = await invoke<GitBlob>("git_show", { path, rev });
  if (!blob.exists) return null;
  if (blob.binary) throw new Error("该版本是二进制文件，无法对比");
  return blob.content;
}

/**
 * 工作区内容：文件已在标签里打开时用编辑器缓冲（含未保存修改），
 * 与 IDEA 的「当前版本」行为一致；否则读磁盘。文件已删除时返回 null。
 */
export async function readWorking(path: string): Promise<string | null> {
  const target = normalizePath(path);
  const tab = app.store.tabs.find(
    (item) => item.path && !item.diff && normalizePath(item.path) === target,
  );
  // 大文件标签只加载了当前块，缓冲区不完整，只能退回磁盘快照
  if (tab && tab.loaded && !tab.large && !tab.error) {
    return activeText(tab);
  }
  try {
    const payload = await invoke<{ content: string }>("read_file", { path, allowLarge: false });
    return payload.content;
  } catch (error) {
    if (String(error).startsWith("FILE_TOO_LARGE:")) throw new Error("文件超过 100 MB，无法对比");
    return null;
  }
}

/** invoke 的错误是字符串，本地抛出的错误是 Error，统一取可读文本 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 同一文件、同一对版本只复用一个对比标签 */
function diffKey(path: string, leftLabel: string, rightLabel: string): string {
  return `${normalizePath(path)}|${leftLabel}|${rightLabel}`;
}

async function openPair(
  path: string,
  leftLabel: string,
  leftText: string | null,
  rightLabel: string,
  rightText: string | null,
): Promise<void> {
  await openGitDiff(path, {
    key: diffKey(path, leftLabel, rightLabel),
    title: `${basename(path)}（${leftLabel} ↔ ${rightLabel}）`,
    leftLabel,
    rightLabel,
    leftText,
    rightText,
  });
}

/** 与 HEAD 比较：右侧是工作区当前内容 */
export async function compareWithHead(path: string): Promise<void> {
  try {
    const [head, working] = await Promise.all([readRevision(path, "HEAD"), readWorking(path)]);
    await openPair(path, "HEAD", head, "工作区", working);
  } catch (error) {
    await message(`无法获取对比内容：\n${errorText(error)}`);
  }
}

async function compareRevisionWithWork(path: string, commit: GitCommit): Promise<void> {
  try {
    const [old, working] = await Promise.all([
      readRevision(path, commit.hash),
      readWorking(path),
    ]);
    await openPair(path, commit.short, old, "工作区", working);
  } catch (error) {
    await message(`无法获取对比内容：\n${errorText(error)}`);
  }
}

async function compareRevisions(
  path: string,
  older: GitCommit,
  newer: GitCommit,
): Promise<void> {
  try {
    const [left, right] = await Promise.all([
      readRevision(path, older.hash),
      readRevision(path, newer.hash),
    ]);
    await openPair(path, older.short, left, newer.short, right);
  } catch (error) {
    await message(`无法获取对比内容：\n${errorText(error)}`);
  }
}

/** 提交历史弹窗：单击选择（最多两项），双击 = 直接与工作区比较；边缘可拖拽改大小，标题栏可拖动位置 */
async function showHistoryDialog(path: string, commits: GitCommit[]): Promise<void> {
  const wrap = document.createElement("div");
  // 纵向 flex：列表区域随弹窗拉伸伸缩，按钮行始终贴底
  wrap.style.cssText = "width:100%;min-height:0;display:flex;flex-direction:column;text-align:left;";

  // 标题栏既展示文件名也是拖动位置的手柄；× 提供与底部按钮等效的关闭
  const titlebar = document.createElement("div");
  titlebar.className = "history-titlebar";
  const title = document.createElement("span");
  title.className = "history-title";
  title.textContent = `提交历史 — ${basename(path)}`;
  title.title = path;
  const closeButton = document.createElement("button");
  closeButton.textContent = "×";
  closeButton.title = "关闭";
  closeButton.addEventListener("click", () => closeModal("close"));
  titlebar.append(title, closeButton);
  wrap.append(titlebar);

  const tip = document.createElement("div");
  tip.style.cssText = "margin-bottom:6px;color:var(--text-dim);font-size:12px;";
  tip.textContent = "单击选择版本（最多两项），双击某项可立即与工作区比较";
  wrap.append(tip);

  const list = document.createElement("div");
  list.style.cssText =
    "flex:1;min-height:0;overflow-y:auto;font-size:12px;line-height:1.7;" +
    "border-top:1px solid var(--border);border-bottom:1px solid var(--border);";
  wrap.append(list);

  const actions = document.createElement("div");
  actions.style.cssText =
    "display:flex;gap:8px;margin-top:10px;justify-content:flex-end;";

  const compareWork = document.createElement("button");
  compareWork.textContent = "与工作区比较";
  const compareTwo = document.createElement("button");
  compareTwo.textContent = "比较所选两个版本";
  actions.append(compareWork, compareTwo);
  wrap.append(actions);

  const selected = new Set<number>();
  const rows: HTMLDivElement[] = [];

  const sync = (): void => {
    rows.forEach((row, index) => {
      row.style.background = selected.has(index) ? "var(--selection)" : "";
    });
    compareWork.disabled = selected.size !== 1;
    compareTwo.disabled = selected.size !== 2;
  };

  const runWithWork = (index: number): void => {
    closeModal();
    void compareRevisionWithWork(path, commits[index]);
  };

  const runTwo = (): void => {
    const picked = [...selected].sort((a, b) => a - b);
    if (picked.length !== 2) return;
    // 列表里最新的在前，索引大的更旧，作为对比的左侧
    closeModal();
    void compareRevisions(path, commits[picked[1]], commits[picked[0]]);
  };

  commits.forEach((commit, index) => {
    const row = document.createElement("div");
    row.style.cssText = "padding:2px 6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    row.title = `${commit.hash}\n${commit.date} ${commit.author}\n${commit.subject}`;
    const hash = document.createElement("span");
    hash.textContent = commit.short;
    hash.style.cssText = "color:var(--accent);font-family:Consolas,monospace;margin-right:8px;";
    const meta = document.createElement("span");
    meta.textContent = `${commit.date}  ${commit.author}  `;
    meta.style.color = "var(--text-dim)";
    row.append(hash, meta, document.createTextNode(commit.subject));

    row.addEventListener("click", () => {
      if (selected.has(index)) {
        selected.delete(index);
      } else {
        // 只保留最近点选的两项，避免选择状态无限累积
        if (selected.size >= 2) selected.delete([...selected][0]);
        selected.add(index);
      }
      sync();
    });
    row.addEventListener("dblclick", () => runWithWork(index));

    list.append(row);
    rows.push(row);
  });

  compareWork.addEventListener("click", () => {
    const index = [...selected][0];
    if (index !== undefined) runWithWork(index);
  });
  compareTwo.addEventListener("click", runTwo);
  sync();

  // 弹窗卡片在 ask() 之后才挂进 DOM，拖动手柄里惰性查找
  makeDialogMovable(titlebar, () => titlebar.closest(".modal-card") as HTMLElement | null);
  await ask(wrap, [{ label: "关闭", value: "close" }], { resizable: true });
}

/** 查看单个文件的提交历史；选中版本后打开对比标签 */
export async function showFileHistory(path: string): Promise<void> {
  let commits: GitCommit[];
  try {
    commits = await invoke<GitCommit[]>("git_file_log", { path, limit: 80 });
  } catch (error) {
    await message(`读取提交历史失败：\n${error}`);
    return;
  }
  if (!commits.length) {
    await message("该文件还没有提交记录（可能是新文件）。");
    return;
  }
  await showHistoryDialog(path, commits);
}

/** 撤销工作区修改：覆盖前二次确认，成功后重新读取已打开的标签 */
export async function restoreFile(path: string): Promise<void> {
  const choice = await ask(
    `确定撤销对“${basename(path)}”的修改，恢复到版本库内容吗？\n工作区里的未保存改动会被覆盖。`,
    [
      { label: "撤销修改", value: "restore", primary: true },
      { label: "取消", value: "cancel" },
    ],
  );
  if (choice !== "restore") return;
  try {
    await invoke("git_restore", { path });
  } catch (error) {
    await message(`撤销修改失败：\n${error}`);
    return;
  }
  void app.tree.refresh();
  const target = normalizePath(path);
  for (const tab of app.store.tabs) {
    if (tab.path && !tab.diff && normalizePath(tab.path) === target) {
      tab.langApplied = false;
      await reloadTab(tab);
    }
  }
  showTransientStatus("已撤销修改");
}

/** 把文件加入暂存区 */
export async function stageFile(path: string): Promise<void> {
  try {
    await invoke("git_add", { path });
  } catch (error) {
    await message(`添加到暂存区失败：\n${error}`);
    return;
  }
  void app.tree.refresh();
  showTransientStatus("已添加到暂存区");
}
