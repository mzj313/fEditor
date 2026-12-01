/**
 * PDF文本提取工具
 * 用于提取PDF每页的文本内容，支持智能同步功能
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * 从PDF文档提取所有页面的文本
 * @param pdfDoc PDF文档对象
 * @returns 每页文本的数组，索引从0开始对应第1页
 */
export async function extractAllPageTexts(
  pdfDoc: pdfjsLib.PDFDocumentProxy
): Promise<string[]> {
  const texts: string[] = [];
  const totalPages = pdfDoc.numPages;

  for (let i = 1; i <= totalPages; i++) {
    const text = await extractTextFromPage(pdfDoc, i);
    texts.push(text);
  }

  return texts;
}

/**
 * 从指定页面提取文本
 * @param pdfDoc PDF文档对象
 * @param pageNumber 页码（从1开始）
 * @returns 该页的文本内容
 */
export async function extractTextFromPage(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number
): Promise<string> {
  try {
    const page = await pdfDoc.getPage(pageNumber);
    const textContent = await page.getTextContent();
    
    // 提取文本并合并
    const text = textContent.items
      .map((item) => {
        if (typeof (item as any).str === 'string') {
          return (item as any).str;
        }
        return '';
      })
      .join(' ');

    return text.trim();
  } catch (error) {
    console.error(`提取第${pageNumber}页文本失败:`, error);
    return '';
  }
}

/**
 * 提取页面文本并按段落分组
 * @param pdfDoc PDF文档对象
 * @param pageNumber 页码
 * @returns 段落数组
 */
export async function extractParagraphsFromPage(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number
): Promise<string[]> {
  try {
    const page = await pdfDoc.getPage(pageNumber);
    const textContent = await page.getTextContent();
    
    const paragraphs: string[] = [];
    let currentParagraph = '';
    let lastY = null;

    // 按垂直位置分组，识别段落
    for (const item of textContent.items) {
      const transform = (item as any).transform;
      const y = transform ? transform[5] : 0;
      
      // 如果y坐标变化超过一定阈值，认为是新段落
      if (lastY !== null && Math.abs(y - lastY) > 15) {
        if (currentParagraph.trim()) {
          paragraphs.push(currentParagraph.trim());
        }
        currentParagraph = '';
      }
      
      if (typeof (item as any).str === 'string') {
        currentParagraph += (item as any).str + ' ';
      }
      
      lastY = y;
    }

    if (currentParagraph.trim()) {
      paragraphs.push(currentParagraph.trim());
    }

    return paragraphs;
  } catch (error) {
    console.error(`提取第${pageNumber}页段落失败:`, error);
    return [];
  }
}

/**
 * 获取页面摘要
 * @param pdfDoc PDF文档对象
 * @param pageNumber 页码
 * @param maxLength 最大长度
 * @returns 页面摘要
 */
export async function getPageSummary(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  maxLength: number = 100
): Promise<string> {
  const text = await extractTextFromPage(pdfDoc, pageNumber);
  
  if (text.length <= maxLength) {
    return text;
  }
  
  // 截取并添加省略号
  return text.substring(0, maxLength) + '...';
}

/**
 * 搜索文本在PDF中的位置
 * @param pdfDoc PDF文档对象
 * @param searchText 搜索文本
 * @returns 匹配的页码数组
 */
export async function searchTextInPDF(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  searchText: string
): Promise<number[]> {
  const matchedPages: number[] = [];
  const totalPages = pdfDoc.numPages;
  const lowerSearchText = searchText.toLowerCase();

  for (let i = 1; i <= totalPages; i++) {
    const text = await extractTextFromPage(pdfDoc, i);
    if (text.toLowerCase().includes(lowerSearchText)) {
      matchedPages.push(i);
    }
  }

  return matchedPages;
}

/**
 * 计算两个文本的相似度（简单实现）
 * @param text1 文本1
 * @param text2 文本2
 * @returns 相似度分数（0-1）
 */
export function calculateTextSimilarity(text1: string, text2: string): number {
  const t1 = text1.toLowerCase().trim();
  const t2 = text2.toLowerCase().trim();

  if (!t1 || !t2) return 0;
  if (t1 === t2) return 1;

  // 使用Jaccard相似度
  const set1 = new Set(t1.split(' ').filter(w => w.length > 2));
  const set2 = new Set(t2.split(' ').filter(w => w.length > 2));

  if (set1.size === 0 && set2.size === 0) return 1;
  if (set1.size === 0 || set2.size === 0) return 0;

  let intersection = 0;
  for (const word of set1) {
    if (set2.has(word)) {
      intersection++;
    }
  }

  const union = set1.size + set2.size - intersection;
  return intersection / union;
}

/**
 * 找到最匹配的页面
 * @param pdfDoc PDF文档对象
 * @param searchText 搜索文本
 * @returns 最匹配的页码和相似度分数
 */
export async function findBestMatchingPage(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  searchText: string
): Promise<{ pageNumber: number; similarity: number }> {
  const totalPages = pdfDoc.numPages;
  let bestPage = 1;
  let bestSimilarity = 0;

  for (let i = 1; i <= totalPages; i++) {
    const pageText = await extractTextFromPage(pdfDoc, i);
    const similarity = calculateTextSimilarity(pageText, searchText);
    
    if (similarity > bestSimilarity) {
      bestSimilarity = similarity;
      bestPage = i;
    }
  }

  return { pageNumber: bestPage, similarity: bestSimilarity };
}
