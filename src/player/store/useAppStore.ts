import { create } from 'zustand';
import { AppState, AppAction } from '@/types';

// 初始状态
const initialState: AppState = {
  files: {
    audioFile: null,
    pdfFile: null,
    audioFileName: '',
    pdfFileName: '',
    audioUrl: null,
    pdfUrl: null,
  },
  playback: {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    volume: 1,
    playbackRate: 1,
  },
  pdf: {
    currentPage: 1,
    totalPages: 0,
    scale: 1.5,
    displayMode: 'single',
  },
  sync: {
    enabled: true,
    mode: 'simple',
    syncMap: {},
    progress: 0,
    pageOffset: 0,
  },
  ui: {
    isLoading: false,
    loadingMessage: '',
    errorMessage: null,
    isFullscreen: false,
  },
};

// Reducer函数
function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'SET_AUDIO_FILE':
      return {
        ...state,
        files: {
          ...state.files,
          audioFile: action.payload.file,
          audioFileName: action.payload.name || action.payload.file?.name || '',
          audioUrl: action.payload.url,
        },
      };

    case 'SET_PDF_FILE':
      return {
        ...state,
        files: {
          ...state.files,
          pdfFile: action.payload.file,
          pdfFileName: action.payload.name || action.payload.file?.name || '',
          pdfUrl: action.payload.url,
        },
      };

    case 'CLEAR_FILES':
      return {
        ...state,
        files: {
          audioFile: null,
          pdfFile: null,
          audioFileName: '',
          pdfFileName: '',
          audioUrl: null,
          pdfUrl: null,
        },
        playback: {
          ...state.playback,
          isPlaying: false,
          currentTime: 0,
          duration: 0,
        },
        pdf: {
          ...state.pdf,
          currentPage: 1,
          totalPages: 0,
        },
      };

    case 'SET_PLAYING':
      return {
        ...state,
        playback: {
          ...state.playback,
          isPlaying: action.payload,
        },
      };

    case 'SET_CURRENT_TIME':
      return {
        ...state,
        playback: {
          ...state.playback,
          currentTime: action.payload,
        },
      };

    case 'SET_DURATION':
      return {
        ...state,
        playback: {
          ...state.playback,
          duration: action.payload,
        },
      };

    case 'SET_VOLUME':
      return {
        ...state,
        playback: {
          ...state.playback,
          volume: action.payload,
        },
      };

    case 'SET_PLAYBACK_RATE':
      return {
        ...state,
        playback: {
          ...state.playback,
          playbackRate: action.payload,
        },
      };

    case 'SET_CURRENT_PAGE':
      return {
        ...state,
        pdf: {
          ...state.pdf,
          currentPage: action.payload,
        },
      };

    case 'SET_TOTAL_PAGES':
      return {
        ...state,
        pdf: {
          ...state.pdf,
          totalPages: action.payload,
        },
      };

    case 'SET_SCALE':
      return {
        ...state,
        pdf: {
          ...state.pdf,
          scale: action.payload,
        },
      };

    case 'SET_DISPLAY_MODE':
      return {
        ...state,
        pdf: {
          ...state.pdf,
          displayMode: action.payload,
        },
      };

    case 'TOGGLE_SYNC':
      return {
        ...state,
        sync: {
          ...state.sync,
          enabled: !state.sync.enabled,
        },
      };

    case 'SET_SYNC_MODE':
      return {
        ...state,
        sync: {
          ...state.sync,
          mode: action.payload,
        },
      };

    case 'SET_SYNC_MAP':
      return {
        ...state,
        sync: {
          ...state.sync,
          syncMap: action.payload,
        },
      };

    case 'SET_SYNC_PROGRESS':
      return {
        ...state,
        sync: {
          ...state.sync,
          progress: action.payload,
        },
      };

    case 'SET_PAGE_OFFSET':
      return {
        ...state,
        sync: {
          ...state.sync,
          pageOffset: action.payload,
        },
      };

    case 'RESET_PAGE_OFFSET':
      return {
        ...state,
        sync: {
          ...state.sync,
          pageOffset: 0,
        },
      };

    case 'SET_LOADING':
      return {
        ...state,
        ui: {
          ...state.ui,
          isLoading: action.payload.isLoading,
          loadingMessage: action.payload.message || '',
        },
      };

    case 'SET_ERROR':
      return {
        ...state,
        ui: {
          ...state.ui,
          errorMessage: action.payload,
        },
      };

    case 'TOGGLE_FULLSCREEN':
      return {
        ...state,
        ui: {
          ...state.ui,
          isFullscreen: !state.ui.isFullscreen,
        },
      };

    default:
      return state;
  }
}

// 创建store
export const useAppStore = create<AppState & { dispatch: (action: AppAction) => void }>(
  (set) => ({
    ...initialState,
    dispatch: (action) => set((state) => appReducer(state, action)),
  })
);
