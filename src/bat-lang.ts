//! Windows 批处理（bat / cmd）语法高亮：官方没有对应语言包，
//! 这里用流式词法覆盖关键字、注释、变量、标签、开关与重定向等常用结构。

import { StreamLanguage, type StreamParser } from "@codemirror/language";

/** 命令与判断词统一小写存放，匹配时转小写比较，实现大小写不敏感 */
const KEYWORDS = new Set([
  "echo",
  "set",
  "setlocal",
  "endlocal",
  "if",
  "else",
  "for",
  "goto",
  "call",
  "exit",
  "cd",
  "chdir",
  "pause",
  "start",
  "del",
  "erase",
  "copy",
  "move",
  "ren",
  "rename",
  "mkdir",
  "md",
  "rmdir",
  "rd",
  "cls",
  "type",
  "find",
  "findstr",
  "sort",
  "title",
  "color",
  "shift",
  "pushd",
  "popd",
  "dir",
  "attrib",
  "chcp",
  "ver",
  "verify",
  "vol",
  "label",
  "path",
  "prompt",
  "not",
  "exist",
  "errorlevel",
  "defined",
  "equ",
  "neq",
  "lss",
  "leq",
  "gtr",
  "geq",
  "in",
  "do",
  "off",
  "on",
  "setx",
  "robocopy",
  "xcopy",
  "where",
  "timeout",
  "choice",
  "net",
  "sc",
  "reg",
  "wmic",
  "cmd",
  "powershell",
]);

const batParser: StreamParser<null> = {
  name: "batch",
  startState: () => null,
  token(stream) {
    if (stream.eatSpace()) return null;

    // @ 前缀：@echo off 这类静默执行写法
    if (stream.eat("@")) return "punctuation";

    // rem 与 :: 注释；出现在行内时同样吞到行尾
    if (stream.match(/^rem\b/i) || stream.match(/^::/)) {
      stream.skipToEnd();
      return "comment";
    }

    // 行首冒号开头的是跳转标签
    if (stream.sol() && stream.match(/^:[^\s]+/)) return "labelName";

    // 变量：%VAR%、!VAR!、%1、%~dp0、%%i（for 循环变量）
    if (
      stream.match(/^%[^%\s]+%/) ||
      stream.match(/^![^!\s]+!/) ||
      stream.match(/^%[*~]*[0-9A-Za-z]+/) ||
      stream.match(/^%%[A-Za-z]/)
    ) {
      return "variableName";
    }

    // 双引号字符串：bat 的引号不跨行，读到行尾或下一个引号
    if (stream.eat('"')) {
      while (!stream.eol() && !stream.eat('"')) stream.next();
      return "string";
    }

    // 开关参数：/s /q /?
    if (stream.match(/^\/[A-Za-z?][\w?]*/)) return "atom";

    // 数字
    if (stream.match(/^\d+/)) return "number";

    // 重定向与管道：> >> 2>&1 | || &&
    if (stream.match(/^(?:2>&1|\d?>>?|\|\||&&|[|<>])/)) return "operator";

    // 普通单词：只有命令与判断词上色，其余保持默认色
    if (stream.match(/^[A-Za-z_][\w-]*/)) {
      // match 的返回值可能是 true，取实际文本要用 current()
      return KEYWORDS.has(stream.current().toLowerCase()) ? "keyword" : null;
    }

    stream.next();
    return null;
  },
};

export const batLanguage = StreamLanguage.define(batParser);
