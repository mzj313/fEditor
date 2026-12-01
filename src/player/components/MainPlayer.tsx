import { AudioPlayer } from '@/components/AudioPlayer';
import { PDFViewer } from '@/components/PDFViewer';
import { FileUploader } from '@/components/FileUploader';
import { SyncControlPanel } from '@/components/SyncControlPanel';
import { useSyncController } from '@/hooks/useSyncController';
import { useAppStore } from '@/store/useAppStore';
import { AlertCircle, X, HelpCircle } from 'lucide-react';

export function MainPlayer() {
  const { ui, dispatch } = useAppStore();

  // 启用同步控制器
  useSyncController();

  // 清除错误消息
  const clearError = () => {
    dispatch({ type: 'SET_ERROR', payload: null });
  };

  return (
    <div className="h-screen flex flex-col bg-gray-100 overflow-hidden">
      {/* 顶部标题栏 */}
      <header className="bg-white shadow-sm border-b flex-shrink-0">
        <div className="max-w-full mx-auto px-4 py-2">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-lg font-bold text-gray-900">
                MP3-PDF 同步播放器
              </h1>
            </div>
            
            {/* 帮助提示 */}
            <div className="relative group">
              <button className="p-1.5 rounded-full hover:bg-gray-100 transition-colors">
                <HelpCircle size={20} className="text-gray-500" />
              </button>
              <div className="absolute right-0 top-full mt-2 w-80 bg-white rounded-lg shadow-xl p-4 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-50">
                <h3 className="text-sm font-medium text-gray-800 mb-3">使用方式</h3>
                <ul className="text-xs text-gray-600 space-y-2">
                  <li className="flex items-start">
                    <span className="text-blue-500 mr-2">📤</span>
                    <span>选择文件：分别选择音频和 PDF 文件</span>
                  </li>
                  <li className="flex items-start">
                    <span className="text-orange-500 mr-2">🖱️</span>
                    <span>拖拽上传：直接将文件拖到页面上</span>
                  </li>
                  <li className="flex items-start">
                    <span className="text-green-500 mr-2">▶️</span>
                    <span>播放音频时 PDF 自动翻到对应页；手动翻页后会以新页码继续同步</span>
                  </li>
                  <li className="flex items-start">
                    <span className="text-gray-500 mr-2">⌨️</span>
                    <span>左右方向键翻页，可缩放 PDF 或适应窗口宽度</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </header>

      {/* 错误提示 */}
      {ui.errorMessage && (
        <div className="max-w-full mx-auto px-4 py-1.5 flex-shrink-0">
          <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <AlertCircle className="text-red-600" size={18} />
              <span className="text-red-800 text-sm">{ui.errorMessage}</span>
            </div>
            <button
              onClick={clearError}
              className="text-red-600 hover:text-red-800 transition-colors"
            >
              <X size={18} />
            </button>
          </div>
        </div>
      )}

      {/* 加载提示 */}
      {ui.isLoading && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 shadow-xl">
            <div className="flex items-center space-x-3">
              <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
              <span className="text-gray-700">{ui.loadingMessage || '加载中...'}</span>
            </div>
          </div>
        </div>
      )}

      {/* 主内容区 */}
      <main className="flex-1 flex overflow-hidden">
        <div className="flex-1 flex p-2 gap-2 overflow-hidden">
          {/* 左侧：PDF显示区 */}
          <div className="flex-1 min-w-0">
            <div className="h-full">
              <PDFViewer />
            </div>
          </div>

          {/* 右侧：控制面板 */}
          <div className="w-96 flex-shrink-0 flex flex-col gap-4 overflow-y-auto overflow-x-hidden">
            {/* 文件上传 */}
            <div className="flex-shrink-0">
              <FileUploader />
            </div>

            {/* 音频播放器 */}
            <div className="flex-shrink-0">
              <AudioPlayer />
            </div>

            {/* 同步控制 */}
            <div className="flex-shrink-0">
              <SyncControlPanel />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
