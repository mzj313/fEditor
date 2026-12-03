//! 插件注册表：新增插件只需在 PLUGINS 里加一行，
//! 菜单分发、快捷键列表都从这里读取，主程序不需要逐个维护。

import diffPlugin from "./diff/index";
import httpPlugin from "./http-client/index";
import encodingPlugin from "./encoding/index";
import regexPlugin from "./regex/index";
import colorPlugin from "./color/index";
import timestampPlugin from "./timestamp/index";
import jwtPlugin from "./jwt/index";
import convertPlugin from "./convert/index";
import diskPlugin from "./disk/index";
import type { ToolPlugin } from "./types";

export const PLUGINS: ToolPlugin[] = [
  timestampPlugin,
  jwtPlugin,
  convertPlugin,
  encodingPlugin,
  diffPlugin,
  httpPlugin,
  regexPlugin,
  colorPlugin,
  diskPlugin,
];

/** 按原生菜单 id 查插件；未命中返回 null，交回主程序处理 */
export function findPluginByMenuId(menuId: string): ToolPlugin | null {
  return PLUGINS.find((plugin) => plugin.menuId === menuId) ?? null;
}
