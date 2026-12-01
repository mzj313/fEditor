import { useRef, useEffect, useState, useCallback } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { useAppStore } from '@/store/useAppStore';
import { useSyncController } from '@/hooks/useSyncController';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, Maximize2, FileText, Eye, EyeOff } from 'lucide-react';
import { getPageSummary, extractAllPageTexts } from '@/utils/pdfTextExtractor';
import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

if (typeof window !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
}

export function PDFViewer() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pageText, setPageText] = useState<string>('');
  const [allPageTexts, setAllPageTexts] = useState<string[]>([]);
  const [showTextPanel, setShowTextPanel] = useState(false);
  
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);

  const {
    files,
    pdf,
    dispatch,
  } = useAppStore();
  
  const { handleManualPageChange } = useSyncController();

  // 渲染PDF页面
  const renderPage = useCallback(async (pageNumber: number) => {
    if (!pdfDoc || !canvasRef.current) {
      return;
    }

    setRendering(true);
    setError(null);

    if (renderTaskRef.current) {
      renderTaskRef.current.cancel();
      renderTaskRef.current = null;
    }

    const timeoutId = setTimeout(() => {
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }
      setRendering(false);
      setError('渲染超时，请尝试刷新页面或重新加载文件');
    }, 10000);

    try {
      const page = await pdfDoc.getPage(pageNumber);
      const canvas = canvasRef.current;
      const context = canvas.getContext('2d');

      if (!context) {
        clearTimeout(timeoutId);
        setRendering(false);
        setError('无法获取canvas上下文');
        return;
      }

      const viewport = page.getViewport({ scale: pdf.scale });
      canvas.height = viewport.height;
      canvas.width = viewport.width;

      const renderContext = {
        canvasContext: context,
        canvas,
        viewport: viewport,
      };

      renderTaskRef.current = page.render(renderContext);
      await renderTaskRef.current.promise;
      renderTaskRef.current = null;
      
      clearTimeout(timeoutId);
    } catch (error) {
      clearTimeout(timeoutId);
      renderTaskRef.current = null;
      const errorMsg = error instanceof Error ? error.message : '渲染页面失败';
      // 取消渲染不算错误
      if (errorMsg.includes('cancelled')) return;
      setError(errorMsg);
    } finally {
      clearTimeout(timeoutId);
      renderTaskRef.current = null;
      setRendering(false);
    }
  }, [pdfDoc, pdf.scale]);

  // 加载PDF文档
  useEffect(() => {
    const loadPDF = async () => {
      if (!files.pdfUrl) {
        setPdfDoc(null);
        setError(null);
        dispatch({ type: 'SET_TOTAL_PAGES', payload: 0 });
        return;
      }

      try {
        setError(null);
        dispatch({ type: 'SET_LOADING', payload: { isLoading: true, message: '加载PDF...' } });
        dispatch({ type: 'SET_ERROR', payload: null });

        console.log('开始加载PDF:', files.pdfUrl);

        let loadingTask;
        
        if (files.pdfFile && files.pdfFile.size > 0) {
          const arrayBuffer = await files.pdfFile.arrayBuffer();
          loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
        } else {
          loadingTask = pdfjsLib.getDocument({ url: files.pdfUrl });
        }

        const doc = await loadingTask.promise;
        console.log('PDF加载成功，页数:', doc.numPages);

        setPdfDoc(doc);
        dispatch({ type: 'SET_TOTAL_PAGES', payload: doc.numPages });
        dispatch({ type: 'SET_CURRENT_PAGE', payload: 1 });

        setTimeout(async () => {
          try {
            const texts = await extractAllPageTexts(doc);
            setAllPageTexts(texts);
          } catch (textError) {
            console.error('文本提取失败:', textError);
          }
        }, 100);

        dispatch({ type: 'SET_LOADING', payload: { isLoading: false } });
      } catch (error) {
        console.error('加载PDF失败:', error);
        const errorMsg = error instanceof Error ? error.message : '加载PDF失败，请检查文件是否有效';
        setError(errorMsg);
        dispatch({ type: 'SET_ERROR', payload: errorMsg });
        dispatch({ type: 'SET_LOADING', payload: { isLoading: false } });
      }
    };

    loadPDF();
  }, [files.pdfUrl, files.pdfFile, dispatch]);

  // 渲染当前页
  useEffect(() => {
    if (pdfDoc && pdf.currentPage > 0) {
      renderPage(pdf.currentPage);
      
      if (pdf.currentPage > 0 && pdf.currentPage <= allPageTexts.length) {
        setPageText(allPageTexts[pdf.currentPage - 1]);
      } else if (pdfDoc) {
        getPageSummary(pdfDoc, pdf.currentPage, 200).then(text => {
          setPageText(text);
        });
      }
    }
  }, [pdfDoc, pdf.currentPage, renderPage, allPageTexts]);

  // 翻页控制
  const goToPage = useCallback((pageNumber: number) => {
    if (pageNumber >= 1 && pageNumber <= pdf.totalPages) {
      dispatch({ type: 'SET_CURRENT_PAGE', payload: pageNumber });
      handleManualPageChange(pageNumber);
    }
  }, [pdf.totalPages, dispatch, handleManualPageChange]);

  const prevPage = useCallback(() => {
    goToPage(pdf.currentPage - 1);
  }, [pdf.currentPage, goToPage]);

  const nextPage = useCallback(() => {
    goToPage(pdf.currentPage + 1);
  }, [pdf.currentPage, goToPage]);

  // PDF进度条拖动
  const handlePdfSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const page = parseInt(e.target.value);
    if (page >= 1 && page <= pdf.totalPages) {
      dispatch({ type: 'SET_CURRENT_PAGE', payload: page });
      handleManualPageChange(page);
    }
  }, [pdf.totalPages, dispatch, handleManualPageChange]);

  // 缩放控制
  const handleZoomIn = useCallback(() => {
    dispatch({ type: 'SET_SCALE', payload: Math.min(pdf.scale + 0.25, 3) });
  }, [pdf.scale, dispatch]);

  const handleZoomOut = useCallback(() => {
    dispatch({ type: 'SET_SCALE', payload: Math.max(pdf.scale - 0.25, 0.5) });
  }, [pdf.scale, dispatch]);

  // 适应宽度
  const fitWidth = useCallback(async () => {
    if (!pdfDoc || !canvasRef.current) return;

    try {
      const page = await pdfDoc.getPage(pdf.currentPage);
      const viewport = page.getViewport({ scale: 1 });
      const containerWidth = canvasRef.current.parentElement?.clientWidth || 800;
      const scale = containerWidth / viewport.width;

      dispatch({ type: 'SET_SCALE', payload: scale });
    } catch (error) {
      console.error('适应宽度失败:', error);
    }
  }, [pdfDoc, pdf.currentPage, dispatch]);

  // 全屏切换：直接切换独立窗口的全屏状态，退出全屏后再按一次按钮即可
  const toggleFullscreen = useCallback(() => {
    void (async () => {
      try {
        const win = getCurrentWindow();
        const next = !(await win.isFullscreen());
        await win.setFullscreen(next);
        dispatch({ type: 'TOGGLE_FULLSCREEN' });
      } catch (error) {
        console.error('切换全屏失败:', error);
      }
    })();
  }, [dispatch]);

  // 用ref存储最新值，保证全局键盘监听器稳定不重建
  const currentPageRef = useRef(pdf.currentPage);
  const totalPagesRef = useRef(pdf.totalPages);
  const handleManualPageChangeRef = useRef(handleManualPageChange);

  useEffect(() => { currentPageRef.current = pdf.currentPage; }, [pdf.currentPage]);
  useEffect(() => { totalPagesRef.current = pdf.totalPages; }, [pdf.totalPages]);
  useEffect(() => { handleManualPageChangeRef.current = handleManualPageChange; }, [handleManualPageChange]);

  // 全局键盘控制 - 左右箭头始终控制PDF翻页，拦截range/audio等元素的默认行为
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;

      const target = e.target as HTMLElement;
      // 只放行文本/数字输入框（用户可能正在输入）
      if (
        target instanceof HTMLInputElement &&
        (target.type === 'text' || target.type === 'number' || target.type === 'search')
      ) {
        return;
      }
      if (target instanceof HTMLTextAreaElement) {
        return;
      }

      // 拦截所有其他元素的箭头键（包括range进度条、audio元素等）
      e.preventDefault();
      e.stopImmediatePropagation();

      if (e.key === 'ArrowLeft') {
        const newPage = Math.max(1, currentPageRef.current - 1);
        dispatch({ type: 'SET_CURRENT_PAGE', payload: newPage });
        handleManualPageChangeRef.current(newPage);
      } else {
        const newPage = Math.min(totalPagesRef.current, currentPageRef.current + 1);
        dispatch({ type: 'SET_CURRENT_PAGE', payload: newPage });
        handleManualPageChangeRef.current(newPage);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [dispatch]);

  if (!files.pdfFile && !files.pdfUrl) {
    return (
      <div className="flex items-center justify-center h-full bg-gray-100 rounded-lg">
        <div className="text-center text-gray-500">
          <p className="text-lg mb-2">请上传PDF文件</p>
          <p className="text-sm">支持拖拽上传或点击选择文件</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-full bg-gray-100 rounded-lg">
        <div className="text-center text-red-600 p-4">
          <p className="text-lg mb-2">PDF加载失败</p>
          <p className="text-sm mb-4">{error}</p>
          <div className="space-x-2">
            <button
              onClick={() => {
                setError(null);
                if (pdfDoc && pdf.currentPage) {
                  renderPage(pdf.currentPage);
                }
              }}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm"
            >
              重试渲染
            </button>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition-colors text-sm"
            >
              刷新页面
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-white rounded-lg shadow-md overflow-hidden">
      {/* 工具栏 */}
      <div className="flex items-center justify-between px-2 py-1.5 border-b bg-gray-50">
        <div className="flex items-center space-x-1">
          <button
            onClick={prevPage}
            disabled={pdf.currentPage <= 1}
            className="p-1 rounded hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            title="上一页"
          >
            <ChevronLeft size={16} />
          </button>

          <span className="text-xs">
            {pdf.currentPage} / {pdf.totalPages}
          </span>

          <button
            onClick={nextPage}
            disabled={pdf.currentPage >= pdf.totalPages}
            className="p-1 rounded hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            title="下一页"
          >
            <ChevronRight size={16} />
          </button>
        </div>

        <div className="flex items-center space-x-1">
          <button
            onClick={handleZoomOut}
            disabled={pdf.scale <= 0.5}
            className="p-1 rounded hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            title="缩小"
          >
            <ZoomOut size={16} />
          </button>

          <span className="text-xs w-12 text-center">
            {Math.round(pdf.scale * 100)}%
          </span>

          <button
            onClick={handleZoomIn}
            disabled={pdf.scale >= 3}
            className="p-1 rounded hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            title="放大"
          >
            <ZoomIn size={16} />
          </button>

          <button
            onClick={fitWidth}
            className="p-1 rounded hover:bg-gray-200 transition-colors text-xs"
            title="适应宽度"
          >
            适应
          </button>

          <button
            onClick={toggleFullscreen}
            className="p-1 rounded hover:bg-gray-200 transition-colors"
            title="全屏"
          >
            <Maximize2 size={16} />
          </button>

          <button
            onClick={() => setShowTextPanel(!showTextPanel)}
            className={`p-1 rounded hover:bg-gray-200 transition-colors ${showTextPanel ? 'bg-blue-100 text-blue-600' : ''}`}
            title="显示/隐藏文本"
          >
            {showTextPanel ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
      </div>

      {/* PDF显示区域 */}
      <div className="flex-1 overflow-auto flex items-center justify-center bg-gray-200 p-4 relative">
        {rendering && (
          <div className="absolute inset-0 flex items-center justify-center bg-white bg-opacity-75 z-10">
            <div className="text-gray-600">渲染中...</div>
          </div>
        )}
        <canvas
          ref={canvasRef}
          className="shadow-lg"
          style={{ maxWidth: '100%', height: 'auto' }}
        />
      </div>

      {/* 文本面板 */}
      {showTextPanel && (
        <div className="border-t bg-gray-50 max-h-48 overflow-auto">
          <div className="p-3">
            <div className="flex items-center space-x-2 mb-2">
              <FileText size={16} className="text-blue-600" />
              <span className="text-sm font-medium text-gray-700">第 {pdf.currentPage} 页文本</span>
            </div>
            <p className="text-sm text-gray-600 whitespace-pre-wrap break-words">
              {pageText || '加载中...'}
            </p>
          </div>
        </div>
      )}

      {/* PDF进度条 - 独立控制PDF翻页 */}
      <div className="px-3 py-2 border-t bg-gray-50">
        <div className="flex items-center space-x-2">
          <span className="text-xs text-gray-500 whitespace-nowrap">PDF</span>
          <input
            type="range"
            min="1"
            max={pdf.totalPages || 1}
            value={pdf.currentPage}
            onChange={handlePdfSeek}
            disabled={pdf.totalPages === 0}
            className="flex-1 h-2 bg-blue-200 rounded-lg appearance-none cursor-pointer disabled:cursor-not-allowed"
          />
          <span className="text-xs text-gray-600 whitespace-nowrap">
            {pdf.currentPage}/{pdf.totalPages}
          </span>
        </div>
      </div>
    </div>
  );
}
