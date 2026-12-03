//! 日志文件（.log）的行内着色：时间戳、日志级别、URL、路径、异常类名。
//! 只做单行流式扫描，不依赖任何语言包；配色由 editor.ts 的主题提供。

import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { Tag } from "@lezer/highlight";

/** 日志专用标签：与普通语法的 keyword/string 配色区分开 */
export const logTags = {
  timestamp: Tag.define(),
  error: Tag.define(),
  warn: Tag.define(),
  info: Tag.define(),
  debug: Tag.define(),
  path: Tag.define(),
};

/** 时间戳：ISO 日期时间、[12:00:00] 形式、syslog 的「Jan  1 12:00:00」 */
const TIMESTAMP = [
  /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)?/,
  // log4j 常见写法：[2024-01-01 12:00:00,123]
  /^\[\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,6})?\]/,
  /^\[\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,6})?\]/,
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}/,
];

const logParser: StreamParser<null> = {
  name: "log",
  startState: () => null,
  token(stream) {
    if (stream.eatSpace()) return null;

    if (TIMESTAMP.some((pattern) => stream.match(pattern))) return "log-time";

    // 级别按严重程度分组；\b 保证 ERROR 不会命中 ERRORS 这类单词
    if (stream.match(/^(?:ERROR|FATAL|CRITICAL|CRIT|SEVERE|PANIC)\b/i)) return "log-error";
    if (stream.match(/^WARN(?:ING)?\b/i)) return "log-warn";
    if (stream.match(/^(?:INFO|NOTICE)\b/i)) return "log-info";
    if (stream.match(/^(?:DEBUG|TRACE|VERBOSE)\b/i)) return "log-debug";

    if (stream.match(/^https?:\/\/[^\s"'<>\]]+/)) return "url";

    // Windows 盘符路径与至少两段的 POSIX 路径；单斜杠交给标点，避免误伤除号
    if (stream.match(/^(?:[A-Za-z]:\\[^\s"'<>|,;]+|\/(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]*)/)) {
      return "log-path";
    }

    if (stream.match(/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/)) return "number";

    // NullPointerException / TimeoutError 之类，裸的 Error 不算，避免和级别字样打架
    if (stream.match(/^\w+(?:Exception|Error|Throwable)\b/)) return "type";

    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return "string";

    // 带单位的时长/容量；纯数字不着色，日志里数字太多会显得很花
    if (stream.match(/^\d+(?:\.\d+)?(?:ms|us|ns|sec|min|[kKmMgGtT]?[bB]|[smh])\b/)) return "number";

    stream.next();
    return null;
  },
  tokenTable: {
    "log-time": logTags.timestamp,
    "log-error": logTags.error,
    "log-warn": logTags.warn,
    "log-info": logTags.info,
    "log-debug": logTags.debug,
    "log-path": logTags.path,
  },
};

export const logLanguage = StreamLanguage.define(logParser);
