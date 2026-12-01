/**
 * 根据文件名匹配音频和PDF文件
 * 例如：audio.mp3 和 audio.pdf 会被匹配
 */
export function matchFiles(
  audioFiles: File[],
  pdfFiles: File[]
): Array<{ audio: File; pdf: File }> {
  const matches: Array<{ audio: File; pdf: File }> = [];

  for (const audioFile of audioFiles) {
    const audioBaseName = getBaseName(audioFile.name);
    const matchingPdf = pdfFiles.find(
      (pdfFile) => getBaseName(pdfFile.name) === audioBaseName
    );

    if (matchingPdf) {
      matches.push({ audio: audioFile, pdf: matchingPdf });
    }
  }

  return matches;
}

/**
 * 智能匹配文件对（单个匹配）
 * 优先按完全相同的基础名称匹配，其次按相似度匹配
 */
export function matchFilesByName(
  audioFiles: File[],
  pdfFiles: File[]
): { audioFile: File | null; pdfFile: File | null } {
  // 如果只有一个音频和一个PDF，直接返回
  if (audioFiles.length === 1 && pdfFiles.length === 1) {
    return { audioFile: audioFiles[0], pdfFile: pdfFiles[0] };
  }

  // 优先找完全匹配的文件对
  for (const audioFile of audioFiles) {
    const audioBaseName = normalizeFileName(audioFile.name);
    const matchingPdf = pdfFiles.find((pdfFile) => {
      const pdfBaseName = normalizeFileName(pdfFile.name);
      return audioBaseName === pdfBaseName;
    });

    if (matchingPdf) {
      return { audioFile, pdfFile: matchingPdf };
    }
  }

  // 如果没有完全匹配，找相似度最高的
  let bestMatch: { audioFile: File; pdfFile: File; score: number } | null = null;

  for (const audioFile of audioFiles) {
    const audioBaseName = normalizeFileName(audioFile.name);
    for (const pdfFile of pdfFiles) {
      const pdfBaseName = normalizeFileName(pdfFile.name);
      const score = calculateSimilarity(audioBaseName, pdfBaseName);

      if (!bestMatch || score > bestMatch.score) {
        bestMatch = { audioFile, pdfFile, score };
      }
    }
  }

  // 只返回相似度大于50%的匹配
  if (bestMatch && bestMatch.score > 0.5) {
    return { audioFile: bestMatch.audioFile, pdfFile: bestMatch.pdfFile };
  }

  // 如果没有找到匹配，返回第一个音频和第一个PDF
  return {
    audioFile: audioFiles[0] || null,
    pdfFile: pdfFiles[0] || null,
  };
}

/**
 * 归一化文件名（去除扩展名、空格、特殊字符，转为小写）
 */
export function normalizeFileName(filename: string): string {
  // 去除扩展名
  const baseName = getBaseName(filename);
  // 去除空格和特殊字符，转为小写
  return baseName
    .toLowerCase()
    .replace(/[\s\-_]+/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * 计算两个字符串的相似度（Levenshtein距离）
 */
export function calculateSimilarity(str1: string, str2: string): number {
  if (str1 === str2) return 1.0;
  if (str1.length === 0 || str2.length === 0) return 0.0;

  const matrix: number[][] = [];

  // 初始化矩阵
  for (let i = 0; i <= str1.length; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= str2.length; j++) {
    matrix[0][j] = j;
  }

  // 填充矩阵
  for (let i = 1; i <= str1.length; i++) {
    for (let j = 1; j <= str2.length; j++) {
      const cost = str1[i - 1] === str2[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,     // 删除
        matrix[i][j - 1] + 1,     // 插入
        matrix[i - 1][j - 1] + cost // 替换
      );
    }
  }

  const maxLength = Math.max(str1.length, str2.length);
  return 1 - matrix[str1.length][str2.length] / maxLength;
}

/**
 * 获取文件基本名称（去除扩展名）
 */
export function getBaseName(filename: string): string {
  const lastDotIndex = filename.lastIndexOf('.');
  return lastDotIndex > 0 ? filename.substring(0, lastDotIndex) : filename;
}

/**
 * 获取文件扩展名
 */
export function getExtension(filename: string): string {
  const lastDotIndex = filename.lastIndexOf('.');
  return lastDotIndex > 0 ? filename.substring(lastDotIndex + 1).toLowerCase() : '';
}

/**
 * 验证文件类型
 */
export function validateFileType(file: File, expectedType: 'audio' | 'pdf'): boolean {
  const extension = getExtension(file.name);

  if (expectedType === 'audio') {
    return ['mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(extension);
  }

  if (expectedType === 'pdf') {
    return extension === 'pdf';
  }

  return false;
}

/**
 * 创建文件URL
 */
export function createFileURL(file: File): string {
  return URL.createObjectURL(file);
}

/**
 * 释放文件URL
 */
export function revokeFileURL(url: string): void {
  URL.revokeObjectURL(url);
}

/**
 * 格式化文件大小
 */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}
