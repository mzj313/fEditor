import { invoke } from "@tauri-apps/api/core";
import { formatBytes } from "../tabs/tabs";

/** 与 Rust archive_service 的序列化结构一一对应 */
interface ArchiveEntry {
  index: number;
  name: string;
  dir: boolean;
  size: number;
  compressed: number;
  /** Unix 秒；条目没带时间时为 null */
  mtime: number | null;
}

interface ArchiveListing {
  format: string;
  entries: ArchiveEntry[];
}

interface TreeNode {
  name: string;
  /** 用 / 分隔的完整相对路径，也是展开状态的键 */
  path: string;
  dir: boolean;
  size: number;
  compressed: number;
  mtime: number | null;
  /** 目录节点没有对应条目时为 null */
  index: number | null;
  children: TreeNode[];
}

const HINT = "双击条目在当前窗口预览；文件会解压到系统临时目录，修改不会写回压缩包。";

function showStatus(host: HTMLElement, text: string, kind: "loading" | "error"): void {
  const box = document.createElement("div");
  box.className = `binary-${kind}`;
  box.textContent = text;
  host.replaceChildren(box);
}

function buildTree(entries: ArchiveEntry[]): TreeNode {
  const root: TreeNode = {
    name: "",
    path: "",
    dir: true,
    size: 0,
    compressed: 0,
    mtime: null,
    index: null,
    children: [],
  };
  const dirs = new Map<string, TreeNode>([["", root]]);

  for (const entry of entries) {
    const parts = entry.name.split("/").filter(Boolean);
    if (!parts.length) continue;
    let parent = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const key = parts.slice(0, i + 1).join("/");
      let node = dirs.get(key);
      if (!node) {
        node = {
          name: parts[i],
          path: key,
          dir: true,
          size: 0,
          compressed: 0,
          mtime: null,
          index: null,
          children: [],
        };
        dirs.set(key, node);
        parent.children.push(node);
      }
      parent = node;
    }
    const leafName = parts[parts.length - 1];
    const leafPath = parts.join("/");
    if (entry.dir) {
      // 目录条目本身：隐式目录已经建过时跳过，只补一条显式记录
      if (!dirs.has(leafPath)) {
        const node: TreeNode = {
          name: leafName,
          path: leafPath,
          dir: true,
          size: 0,
          compressed: 0,
          mtime: entry.mtime,
          index: entry.index,
          children: [],
        };
        dirs.set(leafPath, node);
        parent.children.push(node);
      }
      continue;
    }
    parent.children.push({
      name: leafName,
      path: leafPath,
      dir: false,
      size: entry.size,
      compressed: entry.compressed,
      mtime: entry.mtime,
      index: entry.index,
      children: [],
    });
  }

  rollUpSizes(root);
  sortTree(root);
  return root;
}

function rollUpSizes(node: TreeNode): number {
  if (!node.dir) return node.size;
  let total = 0;
  for (const child of node.children) total += rollUpSizes(child);
  node.size = total;
  return total;
}

function sortTree(node: TreeNode): void {
  node.children.sort((left, right) => {
    if (left.dir !== right.dir) return left.dir ? -1 : 1;
    return left.name.localeCompare(right.name, "zh-Hans-CN", {
      numeric: true,
      sensitivity: "base",
    });
  });
  for (const child of node.children) sortTree(child);
}

function walkDirs(node: TreeNode, visit: (dir: TreeNode) => void): void {
  for (const child of node.children) {
    if (!child.dir) continue;
    visit(child);
    walkDirs(child, visit);
  }
}

function collectFiles(node: TreeNode, keyword: string, out: TreeNode[]): void {
  for (const child of node.children) {
    if (child.dir) {
      collectFiles(child, keyword, out);
      continue;
    }
    if (child.path.toLowerCase().includes(keyword)) out.push(child);
  }
}

function formatMtime(seconds: number | null): string {
  if (seconds === null) return "—";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false });
}

export async function renderArchivePreview(
  host: HTMLElement,
  toolbar: HTMLElement,
  path: string,
  isCurrent: () => boolean,
): Promise<void> {
  showStatus(host, "正在读取压缩包目录…", "loading");

  let listing: ArchiveListing;
  try {
    listing = await invoke<ArchiveListing>("archive_list", { path });
  } catch (error) {
    if (!isCurrent()) return;
    showStatus(host, `无法读取压缩包：${String(error)}`, "error");
    return;
  }
  if (!isCurrent()) return;

  const root = buildTree(listing.entries);
  const fileCount = listing.entries.reduce((sum, entry) => sum + (entry.dir ? 0 : 1), 0);
  const totalSize = listing.entries.reduce(
    (sum, entry) => sum + (entry.dir ? 0 : entry.size),
    0,
  );

  const panel = document.createElement("div");
  panel.className = "archive-panel";

  const summary = document.createElement("div");
  summary.className = "archive-summary";
  summary.textContent = `${listing.format.toUpperCase()} · ${fileCount} 个文件 · 解压后 ${formatBytes(totalSize)}`;

  const table = document.createElement("div");
  table.className = "archive-table";

  const head = document.createElement("div");
  head.className = "archive-head";
  const headName = document.createElement("span");
  headName.className = "archive-name-cell";
  // 占位一个折叠箭头宽度，表头文字才能和下面条目对齐
  const headChevron = document.createElement("span");
  headChevron.className = "archive-chevron";
  headName.append(headChevron, document.createTextNode("名称"));
  const headSize = document.createElement("span");
  headSize.className = "archive-size";
  headSize.textContent = "大小";
  const headCompressed = document.createElement("span");
  headCompressed.className = "archive-compressed";
  headCompressed.textContent = "压缩后";
  const headMtime = document.createElement("span");
  headMtime.className = "archive-mtime";
  headMtime.textContent = "修改时间";
  head.append(headName, headSize, headCompressed, headMtime);

  const rows = document.createElement("div");
  rows.className = "archive-rows";
  table.append(head, rows);

  const hint = document.createElement("div");
  hint.className = "archive-hint";
  hint.textContent = HINT;

  panel.append(summary, table, hint);
  host.replaceChildren(panel);

  // 默认展开前两层，再深就要手动点开；几万条目的 jar 也不会一次铺满 DOM
  const expanded = new Set<string>();
  const expandInitial = (node: TreeNode, depth: number): void => {
    if (depth >= 2) return;
    for (const child of node.children) {
      if (!child.dir) continue;
      expanded.add(child.path);
      expandInitial(child, depth + 1);
    }
  };
  expandInitial(root, 0);

  let keyword = "";

  const openEntry = async (node: TreeNode): Promise<void> => {
    if (node.index === null) return;
    hint.classList.remove("error");
    hint.textContent = `正在解压 ${node.name}…`;
    try {
      const extracted = await invoke<string>("archive_extract", { path, index: node.index });
      if (!isCurrent()) return;
      hint.textContent = HINT;
      // 动态引入避开 binary-preview ←→ file-open 的静态循环依赖
      const { openPath } = await import("../files/file-open");
      await openPath(extracted);
    } catch (error) {
      if (!isCurrent()) return;
      hint.classList.add("error");
      hint.textContent = `打开失败：${String(error)}`;
    }
  };

  const makeRow = (node: TreeNode, depth: number, flat: boolean): HTMLElement => {
    const row = document.createElement("div");
    row.className = node.dir ? "archive-row dir" : "archive-row file";
    row.style.paddingLeft = `${12 + depth * 18}px`;
    row.title = node.path;

    const nameCell = document.createElement("span");
    nameCell.className = "archive-name-cell";

    const chevron = document.createElement("span");
    chevron.className = "archive-chevron";
    if (node.dir) chevron.textContent = expanded.has(node.path) ? "▾" : "▸";
    else chevron.textContent = "";

    const name = document.createElement("span");
    name.className = "archive-name";
    // 过滤视图里文件散落各处，显示完整路径才能定位
    name.textContent = flat ? node.path : node.name;

    nameCell.append(chevron, name);

    const size = document.createElement("span");
    size.className = "archive-size";
    size.textContent = node.dir ? "" : formatBytes(node.size);

    const compressed = document.createElement("span");
    compressed.className = "archive-compressed";
    // tar 不压缩，这一列对 tar 没有信息量
    compressed.textContent =
      node.dir || listing.format !== "zip" ? "" : formatBytes(node.compressed);

    const mtime = document.createElement("span");
    mtime.className = "archive-mtime";
    mtime.textContent = formatMtime(node.mtime);

    row.append(nameCell, size, compressed, mtime);

    if (node.dir) {
      row.addEventListener("click", () => {
        if (expanded.has(node.path)) expanded.delete(node.path);
        else expanded.add(node.path);
        draw();
      });
    } else {
      row.addEventListener("dblclick", () => {
        void openEntry(node);
      });
    }
    return row;
  };

  const appendChildren = (node: TreeNode, depth: number): void => {
    for (const child of node.children) {
      rows.append(makeRow(child, depth, false));
      if (child.dir && expanded.has(child.path)) appendChildren(child, depth + 1);
    }
  };

  const draw = (): void => {
    rows.replaceChildren();
    if (keyword) {
      const matched: TreeNode[] = [];
      collectFiles(root, keyword, matched);
      if (!matched.length) {
        const empty = document.createElement("div");
        empty.className = "archive-empty";
        empty.textContent = "没有匹配的文件。";
        rows.append(empty);
        return;
      }
      for (const node of matched) rows.append(makeRow(node, 0, true));
      return;
    }
    if (!root.children.length) {
      const empty = document.createElement("div");
      empty.className = "archive-empty";
      empty.textContent = "压缩包里没有文件。";
      rows.append(empty);
      return;
    }
    appendChildren(root, 0);
  };

  toolbar.hidden = false;
  const filter = document.createElement("input");
  filter.className = "archive-filter";
  filter.type = "search";
  filter.placeholder = "按文件名过滤…";
  filter.addEventListener("input", () => {
    keyword = filter.value.trim().toLowerCase();
    draw();
  });

  const expandAll = document.createElement("button");
  expandAll.textContent = "全部展开";
  expandAll.addEventListener("click", () => {
    walkDirs(root, (dir) => expanded.add(dir.path));
    draw();
  });

  const collapseAll = document.createElement("button");
  collapseAll.textContent = "全部折叠";
  collapseAll.addEventListener("click", () => {
    expanded.clear();
    draw();
  });

  const count = document.createElement("span");
  count.className = "archive-toolbar-info";
  count.textContent = `${fileCount} 个文件`;

  toolbar.replaceChildren(filter, expandAll, collapseAll, count);

  draw();
}
