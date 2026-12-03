// 二进制预览入口：具体实现按格式拆到 preview/binary/ 下，
// 这里只保留对外 API 的转发，外部 `import ... from "./binary-preview"` 无需改动。
export {
  disposeBinaryPreview,
  disposeBinaryTab,
  renderBinaryPreview,
  getActiveAudioPath,
  parkActiveMedia,
  setAutoplay,
  setMediaNavigator,
  setMediaVolume,
  skipMedia,
} from "./binary/index";
export type { PlayMode } from "./binary/index";
