/**
 * 文件树节点模型。
 * 单独成文件是为了打断 file-tree ↔ file-info 的循环依赖：
 * file-info 只需要这个类型，不应该反向依赖整个树组件。
 */
export interface TreeEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: number;
}
