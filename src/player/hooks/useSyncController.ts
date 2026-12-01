import { useEffect, useRef, useCallback } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { syncToPage } from '@/utils/syncAlgorithms';

/**
 * 同步控制器Hook
 * 负责音频播放进度与PDF页面的同步
 */
export function useSyncController() {
  const {
    playback,
    pdf,
    sync,
    dispatch,
  } = useAppStore();

  const lastPageRef = useRef<number>(1);
  const lastAudioTimeRef = useRef<number>(0);
  // 标记是否正在手动翻页，防止同步控制器覆盖
  const manualPageChangeRef = useRef<boolean>(false);

  // 同步音频进度到PDF页面（应用页面偏移量）
  useEffect(() => {
    if (!sync.enabled || playback.duration === 0 || pdf.totalPages === 0) {
      return;
    }

    // 如果正在手动翻页，跳过本次同步
    if (manualPageChangeRef.current) {
      manualPageChangeRef.current = false;
      lastAudioTimeRef.current = playback.currentTime;
      return;
    }

    // 检测是否是音频主动变化
    const isAudioChange = Math.abs(playback.currentTime - lastAudioTimeRef.current) > 0.1;
    
    if (isAudioChange) {
      let targetPage = syncToPage(
        playback.currentTime,
        playback.duration,
        pdf.totalPages,
        sync.mode,
        sync.syncMap
      );

      // 应用手动调整的页面偏移量
      targetPage += sync.pageOffset;
      targetPage = Math.min(Math.max(targetPage, 1), pdf.totalPages);

      if (targetPage !== lastPageRef.current && targetPage !== pdf.currentPage) {
        lastPageRef.current = targetPage;
        dispatch({ type: 'SET_CURRENT_PAGE', payload: targetPage });
      }

      const progress = playback.duration > 0 ? playback.currentTime / playback.duration : 0;
      dispatch({ type: 'SET_SYNC_PROGRESS', payload: progress });
    }

    lastAudioTimeRef.current = playback.currentTime;

  }, [playback.currentTime, playback.duration, pdf.totalPages, sync.enabled, sync.mode, sync.syncMap, sync.pageOffset, pdf.currentPage, dispatch]);

  // 手动翻页时计算并保存偏移量（用useCallback包裹，避免依赖变化导致事件监听器重建）
  const handleManualPageChange = useCallback((pageNumber: number) => {
    if (!sync.enabled || playback.duration === 0 || pdf.totalPages === 0) {
      return;
    }

    // 标记正在手动翻页
    manualPageChangeRef.current = true;

    const expectedPage = syncToPage(
      playback.currentTime,
      playback.duration,
      pdf.totalPages,
      sync.mode,
      sync.syncMap
    );

    const newOffset = pageNumber - expectedPage;
    dispatch({ type: 'SET_PAGE_OFFSET', payload: newOffset });
    lastPageRef.current = pageNumber;
  }, [sync.enabled, playback.currentTime, playback.duration, pdf.totalPages, sync.mode, sync.syncMap, dispatch]);

  const resetPageOffset = useCallback(() => {
    dispatch({ type: 'RESET_PAGE_OFFSET' });
  }, [dispatch]);

  return {
    handleManualPageChange,
    resetPageOffset,
  };
}
