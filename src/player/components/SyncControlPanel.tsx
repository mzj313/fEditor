import { useAppStore } from '@/store/useAppStore';
import { SyncMode } from '@/types';
import { ToggleLeft, ToggleRight } from 'lucide-react';

/**
 * 同步控制面板
 */
export function SyncControlPanel() {
  const {
    sync,
    pdf,
    playback,
    dispatch,
  } = useAppStore();

  // 切换同步开关
  const toggleSync = () => {
    dispatch({ type: 'TOGGLE_SYNC' });
  };

  // 切换同步模式
  const handleModeChange = (mode: SyncMode) => {
    dispatch({ type: 'SET_SYNC_MODE', payload: mode });
  };

  // 同步模式选项
  const syncModes: Array<{ value: SyncMode; label: string; description: string }> = [
    {
      value: 'simple',
      label: '简单比例',
      description: '音频进度与PDF页码按比例对应',
    },
    {
      value: 'timestamp',
      label: '时间戳映射',
      description: '根据预设的时间戳映射关系同步',
    },
    {
      value: 'smart',
      label: '智能同步',
      description: '自动检测内容转折点（开发中）',
    },
  ];

  return (
    <div className="bg-white rounded-lg shadow-md p-4 space-y-3 flex-initial">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold text-gray-800">同步控制</h3>
        <button
          onClick={toggleSync}
          className="p-2 rounded hover:bg-gray-100 transition-colors"
        >
          {sync.enabled ? (
            <ToggleRight size={32} className="text-blue-600" />
          ) : (
            <ToggleLeft size={32} className="text-gray-400" />
          )}
        </button>
      </div>

      {/* 同步模式选择 */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-2">
          同步模式
        </label>
        <div className="grid grid-cols-3 gap-2">
          {syncModes.map((mode) => (
            <button
              key={mode.value}
              onClick={() => handleModeChange(mode.value)}
              className={`px-3 py-2 rounded-lg text-sm transition-colors ${
                sync.mode === mode.value
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
              title={mode.description}
            >
              {mode.label}
            </button>
          ))}
        </div>
      </div>

      {/* 同步状态信息 */}
      <div className="grid grid-cols-3 gap-3 text-center text-sm">
        <div>
          <div className="text-gray-500">当前进度</div>
          <div className="font-medium">{Math.round(sync.progress * 100)}%</div>
        </div>
        <div>
          <div className="text-gray-500">当前页码</div>
          <div className="font-medium">{pdf.currentPage}/{pdf.totalPages}</div>
        </div>
        <div>
          <div className="text-gray-500">播放时间</div>
          <div className="font-medium">{Math.round(playback.currentTime)}s</div>
        </div>
      </div>

      {/* 同步状态指示 */}
      <div
        className={`text-center py-2 rounded-lg text-sm ${
          sync.enabled
            ? 'bg-green-100 text-green-800'
            : 'bg-gray-100 text-gray-600'
        }`}
      >
        {sync.enabled ? '✓ 同步已启用' : '✗ 同步已禁用'}
      </div>
    </div>
  );
}
