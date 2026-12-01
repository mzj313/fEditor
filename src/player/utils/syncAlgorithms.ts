import { SyncMode, SyncMap } from '@/types';

/**
 * 简单比例同步
 * 根据音频播放进度百分比计算对应的PDF页码
 */
export function simpleSync(
  currentTime: number,
  duration: number,
  totalPages: number
): number {
  if (duration === 0 || totalPages === 0) return 1;
  const progress = currentTime / duration;
  const page = Math.ceil(progress * totalPages);
  return Math.min(Math.max(page, 1), totalPages);
}

/**
 * 时间戳映射同步
 * 根据预设的时间戳与页码映射关系计算当前时间对应的页码
 */
export function timestampSync(
  currentTime: number,
  syncMap: SyncMap,
  totalPages: number
): number {
  if (Object.keys(syncMap).length === 0) return 1;

  const timestamps = Object.keys(syncMap)
    .map(Number)
    .sort((a, b) => a - b);

  // 找到当前时间对应的页码
  for (let i = timestamps.length - 1; i >= 0; i--) {
    if (currentTime >= timestamps[i]) {
      const page = syncMap[timestamps[i]];
      return Math.min(Math.max(page, 1), totalPages);
    }
  }

  return 1; // 默认返回第一页
}

/**
 * 智能同步（预留接口）
 * 未来可以使用语音识别或其他智能算法
 */
export function smartSync(
  currentTime: number,
  duration: number,
  totalPages: number,
  syncMap?: SyncMap
): number {
  // 目前先使用简单同步，未来可以扩展
  return simpleSync(currentTime, duration, totalPages);
}

/**
 * 统一同步函数
 * 根据同步模式选择对应的同步算法
 */
export function syncToPage(
  currentTime: number,
  duration: number,
  totalPages: number,
  syncMode: SyncMode,
  syncMap?: SyncMap
): number {
  switch (syncMode) {
    case 'simple':
      return simpleSync(currentTime, duration, totalPages);
    case 'timestamp':
      return timestampSync(currentTime, syncMap || {}, totalPages);
    case 'smart':
      return smartSync(currentTime, duration, totalPages, syncMap);
    default:
      return simpleSync(currentTime, duration, totalPages);
  }
}

/**
 * 反向同步（手动翻页时）
 * 根据目标页码计算对应的音频时间
 */
export function reverseSync(
  targetPage: number,
  totalPages: number,
  duration: number,
  syncMode: SyncMode,
  syncMap?: SyncMap
): number {
  if (duration === 0 || totalPages === 0) return 0;

  if (syncMode === 'simple') {
    return (targetPage / totalPages) * duration;
  }

  if (syncMode === 'timestamp' && syncMap) {
    // 找到对应的时间戳
    for (const [timestamp, page] of Object.entries(syncMap)) {
      if (page === targetPage) {
        return Number(timestamp);
      }
    }
    // 如果没有找到精确匹配，使用插值
    const timestamps = Object.keys(syncMap)
      .map(Number)
      .sort((a, b) => a - b);

    for (let i = 0; i < timestamps.length - 1; i++) {
      const t1 = timestamps[i];
      const t2 = timestamps[i + 1];
      const p1 = syncMap[t1];
      const p2 = syncMap[t2];

      if (targetPage >= p1 && targetPage <= p2) {
        // 线性插值
        const ratio = (targetPage - p1) / (p2 - p1);
        return t1 + ratio * (t2 - t1);
      }
    }
  }

  // 默认使用简单比例
  return (targetPage / totalPages) * duration;
}
