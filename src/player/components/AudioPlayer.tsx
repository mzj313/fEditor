import { useRef, useEffect, useCallback } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { formatTime } from '@/utils/timeUtils';
import { Play, Pause, Volume2, VolumeX } from 'lucide-react';

// 阻止range输入框响应箭头键的处理器
const blockArrowKeys = (e: React.KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    e.stopPropagation();
  }
};

export function AudioPlayer() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const {
    files,
    playback,
    pdf,
    sync,
    dispatch,
  } = useAppStore();

  // 更新音频时间
  const handleTimeUpdate = useCallback(() => {
    if (audioRef.current) {
      dispatch({ type: 'SET_CURRENT_TIME', payload: audioRef.current.currentTime });
    }
  }, [dispatch]);

  // 更新音频时长
  const handleLoadedMetadata = useCallback(() => {
    if (audioRef.current) {
      dispatch({ type: 'SET_DURATION', payload: audioRef.current.duration });
    }
  }, [dispatch]);

  // 播放/暂停切换
  const togglePlay = useCallback(() => {
    if (audioRef.current) {
      if (playback.isPlaying) {
        audioRef.current.pause();
      } else {
        audioRef.current.play();
      }
      dispatch({ type: 'SET_PLAYING', payload: !playback.isPlaying });
    }
  }, [playback.isPlaying, dispatch]);

  // 进度条拖动
  const handleSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (audioRef.current && playback.duration > 0) {
      const progress = parseFloat(e.target.value) / 100;
      const newTime = progress * playback.duration;
      audioRef.current.currentTime = newTime;
      dispatch({ type: 'SET_CURRENT_TIME', payload: newTime });
    }
  }, [playback.duration, dispatch]);

  // 音量控制
  const handleVolumeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (audioRef.current) {
      const volume = parseFloat(e.target.value);
      audioRef.current.volume = volume;
      dispatch({ type: 'SET_VOLUME', payload: volume });
    }
  }, [dispatch]);

  // 播放速度控制
  const handlePlaybackRateChange = useCallback((rate: number) => {
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
      dispatch({ type: 'SET_PLAYBACK_RATE', payload: rate });
    }
  }, [dispatch]);

  // 快进/快退
  const handleSkip = useCallback((seconds: number) => {
    if (audioRef.current && playback.duration > 0) {
      const newTime = Math.min(Math.max(audioRef.current.currentTime + seconds, 0), playback.duration);
      audioRef.current.currentTime = newTime;
      dispatch({ type: 'SET_CURRENT_TIME', payload: newTime });
    }
  }, [playback.duration, dispatch]);

  // 监听音频播放结束
  const handleEnded = useCallback(() => {
    dispatch({ type: 'SET_PLAYING', payload: false });
  }, [dispatch]);

  // 同步音频时间到PDF页面
  useEffect(() => {
    if (sync.enabled && playback.duration > 0 && pdf.totalPages > 0) {
      // 这里会由同步控制器处理，暂时留空
    }
  }, [playback.currentTime, sync.enabled, playback.duration, pdf.totalPages]);

  // 设置音频源
  useEffect(() => {
    if (audioRef.current && files.audioUrl) {
      audioRef.current.src = files.audioUrl;
      audioRef.current.load();
    }
  }, [files.audioUrl]);

  // 同步音量
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = playback.volume;
    }
  }, []);

  const progress = playback.duration > 0 ? (playback.currentTime / playback.duration) * 100 : 0;

  return (
    <div className="bg-white rounded-lg shadow-md p-4 space-y-3 flex-initial">
      {/* 隐藏的音频元素 */}
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        onEnded={handleEnded}
      />

      {/* 播放控制 */}
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-2">
          <button
            onClick={() => handleSkip(-10)}
            className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
            title="后退10秒"
          >
            <span className="text-sm font-medium">-10s</span>
          </button>

          <button
            onClick={togglePlay}
            disabled={!files.audioFile}
            className="p-3 rounded-full bg-blue-600 text-white hover:bg-blue-700 disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors"
          >
            {playback.isPlaying ? <Pause size={24} /> : <Play size={24} />}
          </button>

          <button
            onClick={() => handleSkip(10)}
            className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
            title="快进10秒"
          >
            <span className="text-sm font-medium">+10s</span>
          </button>
        </div>

        {/* 播放速度 */}
        <div className="flex items-center space-x-2">
          <span className="text-sm text-gray-600">速度:</span>
          <select
            value={playback.playbackRate}
            onChange={(e) => handlePlaybackRateChange(parseFloat(e.target.value))}
            className="text-sm border rounded px-2 py-1"
          >
            <option value={0.5}>0.5x</option>
            <option value={0.75}>0.75x</option>
            <option value={1}>1x</option>
            <option value={1.25}>1.25x</option>
            <option value={1.5}>1.5x</option>
            <option value={2}>2x</option>
          </select>
        </div>
      </div>

      {/* 进度条 */}
      <div className="space-y-2">
        <input
          type="range"
          min="0"
          max="100"
          value={progress}
          onChange={handleSeek}
          onKeyDown={blockArrowKeys}
          disabled={!files.audioFile}
          className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer disabled:cursor-not-allowed"
        />
        <div className="flex justify-between text-sm text-gray-600">
          <span>{formatTime(playback.currentTime)}</span>
          <span>{formatTime(playback.duration)}</span>
        </div>
      </div>

      {/* 音量控制 */}
      <div className="flex items-center space-x-3">
        <button
          onClick={() => handleVolumeChange({ target: { value: playback.volume > 0 ? '0' : '1' } } as any)}
          className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
        >
          {playback.volume > 0 ? <Volume2 size={20} /> : <VolumeX size={20} />}
        </button>
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          value={playback.volume}
          onChange={handleVolumeChange}
          onKeyDown={blockArrowKeys}
          className="flex-1 h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer"
        />
      </div>
    </div>
  );
}
