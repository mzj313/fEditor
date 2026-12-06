import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { basename } from "../../core/format";
import { decodeBase64, samePath } from "./shared";
import { buildSyncPdfPanel, disposeSyncPdf, disposeSyncPdfForPath } from "./sync-pdf";

/**
 * 按路径缓存媒体元素：切标签只是把它摘下再挂回，播放不中断。
 * src 走自定义协议，服务端按 Range 分片返回；视频单次最多 4 MB。
 */
const mediaCache = new Map<string, HTMLMediaElement>();
const PLAY_RATES = [0.75, 1, 1.25, 1.5];
/** 倍速全局生效：换歌后沿用同一速度，不必每次重选 */
const RATE_KEY = "fEditor.mediaPlaybackRate";

function getPlaybackRate(): number {
  const raw = Number.parseFloat(localStorage.getItem(RATE_KEY) ?? "");
  return PLAY_RATES.includes(raw) ? raw : 1;
}

function savePlaybackRate(rate: number): void {
  localStorage.setItem(RATE_KEY, String(rate));
}

/* ---- 歌词 ---- */

interface LyricLine {
  /** 秒；-1 表示没有时间轴的静态歌词 */
  time: number;
  text: string;
}

/** 按音频路径缓存解析结果：目录扫描 + 读文件只用做一次 */
const lyricCache = new Map<string, LyricLine[]>();
const LRC_TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** 当前展示的歌词行与高亮状态；换歌或重渲染时重置 */
let lyricView: {
  box: HTMLElement;
  nodes: HTMLElement[];
  times: number[];
  active: number;
} | null = null;

/** 解析 LRC：支持一行多个时间标签；纯文本歌词退化为静态展示 */
function parseLrc(raw: string): LyricLine[] {
  const timed: LyricLine[] = [];
  const plain: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // [ar:歌手] / [ti:歌名] 之类的元信息不显示
    if (/^\[(ar|ti|al|by|offset|re|ve|length|au|kana):/i.test(trimmed)) continue;

    LRC_TIME_TAG.lastIndex = 0;
    const times: number[] = [];
    let end = 0;
    let match: RegExpExecArray | null;
    while ((match = LRC_TIME_TAG.exec(trimmed))) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ? Number(`0.${match[3]}`) : 0;
      times.push(minutes * 60 + seconds + fraction);
      end = LRC_TIME_TAG.lastIndex;
    }
    const text = trimmed.slice(end).trim();
    if (!times.length) {
      if (text) plain.push(text);
      continue;
    }
    for (const time of times) timed.push({ time, text });
  }

  timed.sort((a, b) => a.time - b.time);
  if (timed.length === 0) return plain.map((text) => ({ time: -1, text }));
  return timed;
}

/** 把当前歌词推到桌面歌词窗口；空串表示无歌词，窗口随之清空 */
function publishLyrics(current: string, next: string): void {
  void emit("desktop-lyric", { current, next }).catch(() => {
    // 桌面歌词未开启时没有接收方，忽略即可
  });
}

async function attachLyrics(
  media: HTMLMediaElement,
  box: HTMLElement,
  path: string,
): Promise<void> {
  let lines = lyricCache.get(path);
  if (!lines) {
    try {
      const payload = await invoke<{ path: string; content: string } | null>("find_lyrics", {
        path,
      });
      lines = payload ? parseLrc(payload.content) : [];
    } catch {
      // 查找失败按「没有歌词」处理，不影响播放
      lines = [];
    }
    lyricCache.set(path, lines);
  }
  // 异步返回时可能已换歌：旧卡片已移出文档就不再渲染
  if (!box.isConnected) return;
  if (lines.length === 0) {
    publishLyrics("", "");
    return;
  }

  const nodes: HTMLElement[] = [];
  box.replaceChildren();
  for (const line of lines) {
    const item = document.createElement("div");
    item.className = "lyric-line";
    // 间奏行经常是空文本，用音符占位而不是留白
    item.textContent = line.text || "♪";
    box.append(item);
    nodes.push(item);
  }
  box.hidden = false;

  if (lines[0].time < 0) {
    lyricView = null;
    // 纯文本歌词没有时间轴，桌面歌词只静态显示前两句
    publishLyrics(nodes[0]?.textContent ?? "", nodes[1]?.textContent ?? "");
    return;
  }
  lyricView = { box, nodes, times: lines.map((line) => line.time), active: -1 };
  syncLyrics(media.currentTime);
}

/** 按当前播放时间切换高亮行，并让该行停在歌词框中间 */
function syncLyrics(currentTime: number): void {
  const view = lyricView;
  if (!view) return;
  let index = -1;
  for (let i = 0; i < view.times.length; i += 1) {
    if (view.times[i] > currentTime + 0.15) break;
    index = i;
  }
  if (index === view.active) return;
  if (view.active >= 0) view.nodes[view.active]?.classList.remove("active");
  view.active = index;
  if (index < 0) {
    publishLyrics("", view.nodes[0]?.textContent ?? "");
    return;
  }
  const node = view.nodes[index];
  node.classList.add("active");
  publishLyrics(node.textContent ?? "", view.nodes[index + 1]?.textContent ?? "");
  // 用相对矩形计算偏移：offsetTop 依赖 offsetParent，歌词框不是定位元素时
  // 会指向更外层容器，导致滚动位置整体跑偏、高亮行滚出可视区
  const boxRect = view.box.getBoundingClientRect();
  const nodeRect = node.getBoundingClientRect();
  const delta = nodeRect.top - boxRect.top;
  view.box.scrollTop += delta - view.box.clientHeight / 2 + nodeRect.height / 2;
}

/** 兜底方案会把文件读进内存，超过这个体积就不再尝试 */
const MEDIA_FALLBACK_LIMIT = 100 * 1024 * 1024;

/**
 * 常驻媒体容器：面板隐藏（display:none）或元素被移出文档时，
 * WebView2 会中止媒体网络请求并抛 MEDIA_ERR_ABORTED，播放随之中断。
 * 切标签时先把元素迁移到这里，元素始终留在文档里，只做位置搬家。
 */
const mediaSink = (() => {
  const sink = document.createElement("div");
  sink.id = "media-sink";
  document.body.append(sink);
  return sink;
})();

/** 把缓存的音视频元素挪进常驻容器，保证切标签时不被断流 */
export function parkActiveMedia(): void {
  for (const media of mediaCache.values()) {
    if (media.parentElement !== mediaSink) mediaSink.append(media);
  }
}

/* ---- 播放模式 ---- */

export type PlayMode = "once" | "repeat-one" | "sequential" | "repeat-all";

const PLAY_MODE_KEY = "fEditor.mediaPlayMode";
const PLAY_MODES: PlayMode[] = ["once", "repeat-one", "sequential", "repeat-all"];
const PLAY_MODE_LABELS: Record<PlayMode, string> = {
  once: "单曲播放",
  "repeat-one": "单曲循环",
  sequential: "顺序播放",
  "repeat-all": "列表循环",
};

/** 播放模式全局生效并持久化：切换标签后新播放的媒体沿用同一模式 */
function getPlayMode(): PlayMode {
  const saved = localStorage.getItem(PLAY_MODE_KEY) as PlayMode | null;
  return saved && PLAY_MODES.includes(saved) ? saved : "once";
}

function setPlayMode(mode: PlayMode): void {
  localStorage.setItem(PLAY_MODE_KEY, mode);
}

/** 顺序/列表循环需要打开下一个文件，由 preview-panel 注入 openPath */
let navigateTo: ((path: string) => Promise<void>) | null = null;
/** 自动切歌后待播放的路径：渲染到该文件时自动开始播放 */
let autoplayPath: string | null = null;

/** 双击文件树中的音频：提前标记自动播放目标，渲染完成后立刻开始播放 */
export function setAutoplay(path: string): void {
  autoplayPath = path;
}

export function setMediaNavigator(fn: (path: string) => Promise<void>): void {
  navigateTo = fn;
}

/** 播放结束：按模式决定重播、切下一首还是停下 */
async function handleMediaEnded(media: HTMLMediaElement, path: string): Promise<void> {
  const mode = getPlayMode();
  if (mode === "repeat-one") {
    // 原生 loop 在个别 WebView 的分片流上不生效，这里显式重播兜底
    media.currentTime = 0;
    void media.play().catch(() => undefined);
    return;
  }
  if (mode === "once" || !navigateTo) return;
  try {
    const files = await invoke<string[]>("list_audio_siblings", { path });
    if (files.length === 0) return;
    const index = files.findIndex((item) => samePath(item, path));
    if (index < 0) return;
    const next =
      mode === "repeat-all"
        ? files[(index + 1) % files.length]
        : files[index + 1];
    if (!next || samePath(next, path)) return;
    autoplayPath = next;
    await navigateTo(next);
  } catch {
    // 目录读不到时静默停止，不影响当前播放器状态
  }
}

/* ---- 桌面歌词窗控制：上一首 / 下一首 / 音量 ---- */

const VOLUME_KEY = "fEditor.mediaVolume";
/** 当前正在展示的音频；切到文本标签后仍保留，桌面歌词才能继续控制 */
let activeAudio: HTMLAudioElement | null = null;
let activeAudioPath: string | null = null;

/** 当前正在播放的音频路径；切歌时据此复用原来的音频标签 */
export function getActiveAudioPath(): string | null {
  return activeAudioPath;
}

function getMediaVolume(): number {
  const raw = Number.parseFloat(localStorage.getItem(VOLUME_KEY) ?? "");
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
}

/** 把播放器状态推给桌面歌词窗：没有媒体时隐藏控制条 */
function publishPlayerState(): void {
  void emit("desktop-lyric-state", {
    hasMedia: activeAudioPath !== null,
    volume: Math.round(getMediaVolume() * 100),
  }).catch(() => {
    // 桌面歌词未开启时没有接收方，忽略即可
  });
}

export function setMediaVolume(volume: number): void {
  const next = Math.min(1, Math.max(0, volume));
  localStorage.setItem(VOLUME_KEY, String(next));
  if (activeAudio) activeAudio.volume = next;
  publishPlayerState();
}

/** 上一首 / 下一首：复用目录内音频列表，到头后循环 */
export async function skipMedia(direction: -1 | 1): Promise<void> {
  const path = activeAudioPath;
  if (!path || !navigateTo) return;
  try {
    const files = await invoke<string[]>("list_audio_siblings", { path });
    if (files.length === 0) return;
    const index = files.findIndex((item) => samePath(item, path));
    if (index < 0) return;
    const target = files[(index + direction + files.length) % files.length];
    if (!target || samePath(target, path)) return;
    autoplayPath = target;
    await navigateTo(target);
  } catch {
    // 目录读不到时不处理，保持当前播放
  }
}

// 桌面歌词窗发来的控制命令
void listen<{ action: string; value?: number }>("desktop-lyric-command", (event) => {
  const { action, value } = event.payload;
  if (action === "prev") void skipMedia(-1);
  else if (action === "next") void skipMedia(1);
  else if (action === "volume" && typeof value === "number") setMediaVolume(value / 100);
});

// 桌面歌词窗刚打开时主动要一份当前状态，否则要等下次变化才知道有没有媒体
void listen("desktop-lyric-state-request", () => publishPlayerState());

function mediaMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".aac")) return "audio/aac";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  return "audio/mpeg";
}

async function fallbackToBlob(
  media: HTMLMediaElement,
  path: string,
  meta: HTMLElement,
): Promise<void> {
  // 兜底会重建 src 并 load()，必须记录播放状态，否则会从头开始
  const wasPlaying = !media.paused;
  const position = media.currentTime;
  try {
    const base64 = await invoke<string>("read_file_base64", {
      path,
      limit: MEDIA_FALLBACK_LIMIT,
    });
    const bytes = decodeBase64(base64);
    const blob = new Blob([bytes], { type: mediaMime(path) });
    media.src = URL.createObjectURL(blob);
    media.load();
    media.addEventListener(
      "loadedmetadata",
      () => {
        media.currentTime = position;
        if (wasPlaying) void media.play().catch(() => undefined);
      },
      { once: true },
    );
  } catch {
    meta.textContent = "无法播放：读取文件失败，文件可能超过 100 MB。";
    meta.classList.add("media-error");
  }
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function mediaErrorReason(code: number): string {
  if (code === 1) return "播放被中断";
  if (code === 2) return "读取文件失败";
  if (code === 3) return "解码失败";
  if (code === 4) return "系统不支持这个音视频编码";
  return "未知错误";
}

/** 顶部媒体工具栏的原位置：有 PDF 时临时移到左侧音频栏 */
let mediaToolbarHome: { parent: Node; next: Node | null } | null = null;

export function prepareMediaToolbar(toolbar: HTMLElement): void {
  if (!mediaToolbarHome && toolbar.parentElement) {
    mediaToolbarHome = { parent: toolbar.parentElement, next: toolbar.nextSibling };
  }
  if (mediaToolbarHome && toolbar.parentElement !== mediaToolbarHome.parent) {
    mediaToolbarHome.parent.insertBefore(toolbar, mediaToolbarHome.next);
  }
}

/** 关闭标签时释放该文件对应的媒体元素与同步 PDF */
export function disposeMediaPath(path: string | null): void {
  if (!path) return;
  disposeSyncPdfForPath(path);
  const media = mediaCache.get(path);
  if (!media) return;
  // 先解绑监听再清 src：清空 src 会触发 onerror，旧代码会走 base64 兜底
  // 把整个文件重读一遍（大文件尤其慢），还会重设 src 干扰换歌
  media.onerror = null;
  media.onended = null;
  media.ontimeupdate = null;
  media.onloadedmetadata = null;
  media.pause();
  media.removeAttribute("src");
  mediaCache.delete(path);
  // 关闭/替换音频时同步清空桌面歌词，避免残留上一首
  publishLyrics("", "");
  if (activeAudioPath && samePath(activeAudioPath, path)) {
    activeAudio = null;
    activeAudioPath = null;
    publishPlayerState();
  }
}

export async function renderAudio(
  host: HTMLElement,
  toolbar: HTMLElement,
  path: string,
): Promise<void> {
  disposeSyncPdf();
  lyricView = null;
  let audio = mediaCache.get(path) as HTMLAudioElement | undefined;
  if (!audio) {
    // 用自带协议的流式地址：asset:// 在部分 WKWebView 上播不了媒体
    audio = new Audio(convertFileSrc(path, "feditor-media"));
    audio.preload = "metadata";
    audio.controls = true;
    mediaCache.set(path, audio);
  }
  // 重新挂回 DOM 时保留 src，避免每次切标签都从头加载
  audio.style.width = "100%";
  audio.loop = getPlayMode() === "repeat-one";
  audio.playbackRate = getPlaybackRate();
  audio.volume = getMediaVolume();
  // 记录当前音频：桌面歌词窗的上一首/下一首与音量都作用在它身上
  activeAudio = audio;
  activeAudioPath = path;

  const card = document.createElement("div");
  card.className = "audio-card";

  const title = document.createElement("div");
  title.className = "media-title";
  title.textContent = basename(path);

  const meta = document.createElement("div");
  meta.className = "media-meta";
  meta.textContent = "本地文件，切换标签不会中断播放";

  const player = document.createElement("div");
  player.className = "audio-player";
  player.appendChild(audio);

  // 歌词区域默认隐藏，找到同名 .lrc 后再显示
  const lyrics = document.createElement("div");
  lyrics.className = "media-lyrics";
  lyrics.hidden = true;

  const main = document.createElement("div");
  main.className = "audio-main";
  main.append(title, meta, player, lyrics);
  card.append(main);
  host.replaceChildren(card);
  const syncReady = buildSyncPdfPanel(card, audio, path, toolbar);

  let fellBack = false;
  audio.onerror = () => {
    const code = audio?.error?.code ?? 0;
    // 错误码 1 是「播放被中止」：切标签迁移元素时可能触发，
    // 属预期中断，不能走 base64 兜底（那会整篇重读并从头播放）
    if (code === 1) return;
    // 自定义协议在个别 WebView 上会被拦，退一步用 base64 + blob 兜底
    if (!fellBack) {
      fellBack = true;
      void fallbackToBlob(audio as HTMLAudioElement, path, meta);
      return;
    }
    meta.textContent = `无法播放：${mediaErrorReason(code)}（错误码 ${code}）。建议转成 mp3 或 m4a。`;
    meta.classList.add("media-error");
  };

  buildMediaToolbar(toolbar, audio, path);

  // 歌词异步查找，不阻塞播放器出现
  void attachLyrics(audio, lyrics, path);

  // 顺序/列表循环自动切过来的文件：渲染完成即开始播放
  if (autoplayPath && samePath(autoplayPath, path)) {
    autoplayPath = null;
    void audio.play().catch(() => undefined);
  }
  // 通知桌面歌词窗：有音频了，显示控制条并同步音量
  publishPlayerState();
  // 等同名 PDF 查找结束再返回：启动恢复时宿主据此决定是否自动打开底部终端
  await syncReady;
}

export function renderVideo(host: HTMLElement, toolbar: HTMLElement, path: string): void {
  let video = mediaCache.get(path) as HTMLVideoElement | undefined;
  if (!video) {
    video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.src = convertFileSrc(path, "feditor-media");
    mediaCache.set(path, video);
  }
  video.style.width = "100%";
  video.loop = getPlayMode() === "repeat-one";
  video.playbackRate = getPlaybackRate();

  const card = document.createElement("div");
  card.className = "video-card";

  const title = document.createElement("div");
  title.className = "media-title";
  title.textContent = basename(path);

  const meta = document.createElement("div");
  meta.className = "media-meta";
  meta.textContent = "支持 MP4（H.264/AAC）与 WebM，切换标签不会中断播放";

  const player = document.createElement("div");
  player.className = "video-player";
  player.appendChild(video);

  card.append(title, meta, player);
  host.replaceChildren(card);

  let fellBack = false;
  video.onerror = () => {
    const code = video?.error?.code ?? 0;
    // 同音频：错误码 1 是元素迁移引起的预期中止，不触发兜底
    if (code === 1) return;
    if (!fellBack) {
      fellBack = true;
      void fallbackToBlob(video as HTMLVideoElement, path, meta);
      return;
    }
    meta.textContent = `无法播放：${mediaErrorReason(code)}（错误码 ${code}）。建议使用 MP4（H.264/AAC）或 WebM。`;
    meta.classList.add("media-error");
  };

  buildMediaToolbar(toolbar, video, path);
}

function buildMediaToolbar(toolbar: HTMLElement, media: HTMLMediaElement, path: string): void {
  toolbar.hidden = false;
  media.volume = getMediaVolume();

  const rateLabel = document.createElement("span");
  rateLabel.className = "media-label";
  rateLabel.textContent = "倍速";

  const rateButtons = PLAY_RATES.map((rate) => {
    const button = document.createElement("button");
    button.textContent = `${rate}×`;
    button.title = `播放速度 ${rate} 倍`;
    button.classList.toggle("on", Math.abs(media.playbackRate - rate) < 0.01);
    button.addEventListener("click", () => {
      media.playbackRate = rate;
      media.defaultPlaybackRate = rate;
      savePlaybackRate(rate);
      rateButtons.forEach((item, index) =>
        item.classList.toggle("on", Math.abs(media.playbackRate - PLAY_RATES[index]) < 0.01),
      );
    });
    return button;
  });

  // 播放模式按钮：点一次切到下一种，全局持久化，后续打开的媒体沿用
  const modeButton = document.createElement("button");
  modeButton.className = "media-mode";
  modeButton.textContent = PLAY_MODE_LABELS[getPlayMode()];
  modeButton.title = "播放模式：单曲播放 / 单曲循环 / 顺序播放 / 列表循环";
  modeButton.addEventListener("click", () => {
    const current = getPlayMode();
    const nextMode = PLAY_MODES[(PLAY_MODES.indexOf(current) + 1) % PLAY_MODES.length];
    setPlayMode(nextMode);
    media.loop = nextMode === "repeat-one";
    modeButton.textContent = PLAY_MODE_LABELS[nextMode];
  });

  // 桌面歌词只对音频有意义：视频没有歌词轨道，工具栏里不出现这个按钮
  const lyricsButton = document.createElement("button");
  lyricsButton.textContent = "桌面歌词";
  lyricsButton.title = "显示或隐藏桌面歌词";
  lyricsButton.addEventListener("click", () => {
    void invoke<boolean>("toggle_desktop_lyrics").catch((error) => {
      console.error("[lyrics] 切换桌面歌词失败", error);
    });
  });
  const lyricsEntry = media instanceof HTMLAudioElement ? [lyricsButton] : [];

  // 原生 controls 在窄容器或 WKWebView 下会隐藏音量，这里补一个始终可见的滑块
  const volumeLabel = document.createElement("span");
  volumeLabel.className = "media-label";
  volumeLabel.textContent = "音量";
  const volume = document.createElement("input");
  volume.type = "range";
  volume.className = "media-volume";
  volume.min = "0";
  volume.max = "100";
  volume.step = "1";
  volume.value = String(Math.round(getMediaVolume() * 100));
  volume.title = "音量";
  volume.addEventListener("input", () => {
    const next = Number(volume.value) / 100;
    media.volume = next;
    setMediaVolume(next);
  });

  const time = document.createElement("span");
  time.className = "media-time";
  const updateTime = (): void => {
    time.textContent = `${formatTime(media.currentTime)} / ${formatTime(media.duration)}`;
    syncLyrics(media.currentTime);
  };
  updateTime();
  // 用 on* 赋值而不是 addEventListener，重复渲染时不会叠加监听
  media.ontimeupdate = updateTime;
  media.onloadedmetadata = updateTime;
  media.onended = () => {
    void handleMediaEnded(media, path);
  };

  toolbar.replaceChildren(rateLabel, ...rateButtons, modeButton, ...lyricsEntry, volumeLabel, volume, time);
}
