// 同步模式类型
export type SyncMode = 'simple' | 'timestamp' | 'smart';

// 时间戳映射类型
export interface SyncMap {
  [timestamp: number]: number; // 时间戳(秒) -> 页码
}

// 文件状态
export interface FileState {
  audioFile: File | null;
  pdfFile: File | null;
  audioFileName: string;
  pdfFileName: string;
  audioUrl: string | null;
  pdfUrl: string | null;
}

// 播放状态
export interface PlaybackState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playbackRate: number;
}

// PDF状态
export interface PDFState {
  currentPage: number;
  totalPages: number;
  scale: number;
  displayMode: 'single' | 'double';
}

// 同步状态
export interface SyncState {
  enabled: boolean;
  mode: SyncMode;
  syncMap: SyncMap;
  progress: number; // 0-1
  pageOffset: number; // 手动调整的页面偏移量
}

// UI状态
export interface UIState {
  isLoading: boolean;
  loadingMessage: string;
  errorMessage: string | null;
  isFullscreen: boolean;
}

// 应用状态
export interface AppState {
  files: FileState;
  playback: PlaybackState;
  pdf: PDFState;
  sync: SyncState;
  ui: UIState;
}

// Action类型
export type AppAction =
  | { type: 'SET_AUDIO_FILE'; payload: { file: File | null; url: string; name?: string } }
  | { type: 'SET_PDF_FILE'; payload: { file: File | null; url: string; name?: string } }
  | { type: 'CLEAR_FILES' }
  | { type: 'SET_PLAYING'; payload: boolean }
  | { type: 'SET_CURRENT_TIME'; payload: number }
  | { type: 'SET_DURATION'; payload: number }
  | { type: 'SET_VOLUME'; payload: number }
  | { type: 'SET_PLAYBACK_RATE'; payload: number }
  | { type: 'SET_CURRENT_PAGE'; payload: number }
  | { type: 'SET_TOTAL_PAGES'; payload: number }
  | { type: 'SET_SCALE'; payload: number }
  | { type: 'SET_DISPLAY_MODE'; payload: 'single' | 'double' }
  | { type: 'TOGGLE_SYNC' }
  | { type: 'SET_SYNC_MODE'; payload: SyncMode }
  | { type: 'SET_SYNC_MAP'; payload: SyncMap }
  | { type: 'SET_SYNC_PROGRESS'; payload: number }
  | { type: 'SET_PAGE_OFFSET'; payload: number }
  | { type: 'RESET_PAGE_OFFSET' }
  | { type: 'SET_LOADING'; payload: { isLoading: boolean; message?: string } }
  | { type: 'SET_ERROR'; payload: string | null }
  | { type: 'TOGGLE_FULLSCREEN' };
