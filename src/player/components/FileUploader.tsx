import { useCallback, useRef } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { validateFileType, createFileURL, revokeFileURL } from '@/utils/fileUtils';

/**
 * 文件上传组件 - 支持文件选择与拖拽
 */
export function FileUploader() {
  const {
    files,
    dispatch,
  } = useAppStore();

  const audioInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);

  // 处理音频文件上传
  const handleAudioUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!validateFileType(file, 'audio')) {
      dispatch({ type: 'SET_ERROR', payload: '请选择有效的音频文件（MP3, WAV, OGG, M4A, AAC）' });
      return;
    }

    // 释放旧的URL
    if (files.audioUrl) {
      revokeFileURL(files.audioUrl);
    }

    const url = createFileURL(file);
    dispatch({ type: 'SET_AUDIO_FILE', payload: { file, url } });
    dispatch({ type: 'SET_ERROR', payload: null });
  }, [files.audioUrl, dispatch]);

  // 处理PDF文件上传
  const handlePDFUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!validateFileType(file, 'pdf')) {
      dispatch({ type: 'SET_ERROR', payload: '请选择有效的PDF文件' });
      return;
    }

    // 释放旧的URL
    if (files.pdfUrl) {
      revokeFileURL(files.pdfUrl);
    }

    const url = createFileURL(file);
    dispatch({ type: 'SET_PDF_FILE', payload: { file, url } });
    dispatch({ type: 'SET_ERROR', payload: null });
  }, [files.pdfUrl, dispatch]);

  // 处理拖拽上传
  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();

    const droppedFiles = Array.from(e.dataTransfer.files);

    const audioFile = droppedFiles.find((file) => validateFileType(file, 'audio'));
    const pdfFile = droppedFiles.find((file) => validateFileType(file, 'pdf'));

    if (audioFile) {
      if (files.audioUrl) {
        revokeFileURL(files.audioUrl);
      }
      const url = createFileURL(audioFile);
      dispatch({ type: 'SET_AUDIO_FILE', payload: { file: audioFile, url } });
    }

    if (pdfFile) {
      if (files.pdfUrl) {
        revokeFileURL(files.pdfUrl);
      }
      const url = createFileURL(pdfFile);
      dispatch({ type: 'SET_PDF_FILE', payload: { file: pdfFile, url } });
    }

    if (!audioFile && !pdfFile) {
      dispatch({ type: 'SET_ERROR', payload: '请上传有效的音频或PDF文件' });
    } else {
      dispatch({ type: 'SET_ERROR', payload: null });
    }
  }, [files.audioUrl, files.pdfUrl, dispatch]);

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  // 清除文件
  const clearFiles = useCallback(() => {
    if (files.audioUrl) {
      revokeFileURL(files.audioUrl);
    }
    if (files.pdfUrl) {
      revokeFileURL(files.pdfUrl);
    }
    dispatch({ type: 'CLEAR_FILES' });
  }, [files.audioUrl, files.pdfUrl, dispatch]);

  return (
    <div
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      className="bg-white rounded-lg shadow-md p-4 flex-initial"
    >
      <div className="space-y-3">
        {/* 音频文件上传 */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">
            音频文件 (MP3, WAV, OGG, M4A, AAC)
          </label>
          <div className="flex items-center gap-2">
            <input
              ref={audioInputRef}
              type="file"
              accept=".mp3,.wav,.ogg,.m4a,.aac,audio/*"
              onChange={handleAudioUpload}
              className="hidden"
            />
            <button
              onClick={() => audioInputRef.current?.click()}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              选择音频
            </button>
            {files.audioFileName && (
              <span className="text-sm text-gray-600 flex-1 truncate">
                {files.audioFileName}
              </span>
            )}
          </div>
        </div>

        {/* PDF文件上传 */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">
            PDF文件
          </label>
          <div className="flex items-center gap-2">
            <input
              ref={pdfInputRef}
              type="file"
              accept=".pdf,application/pdf"
              onChange={handlePDFUpload}
              className="hidden"
            />
            <button
              onClick={() => pdfInputRef.current?.click()}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              选择PDF
            </button>
            {files.pdfFileName && (
              <span className="text-sm text-gray-600 flex-1 truncate">
                {files.pdfFileName}
              </span>
            )}
          </div>
        </div>

        {/* 清除按钮 */}
        {(files.audioFile || files.pdfFile) && (
          <button
            onClick={clearFiles}
            className="w-full px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
          >
            清除所有文件
          </button>
        )}
      </div>
    </div>
  );
}
