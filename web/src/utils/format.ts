export function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatDuration(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * 确定性语种占比检测（零延迟、零模型消耗）：
 * 将每个英文单词和每个汉字分别计为 1 个语义单位，判断该句是否“以英文为主”或“以中文为主”。
 * 当默认目标语言为中文时，仅在英文占比 >= 45%（或英文词数 >= 6 且占比 >= 35%）时触发翻译，
 * 避免中文夹杂个别英文缩写（如 SLO / API）也出现两段中文重复占位。
 */
export function shouldTranslateSegment(text: string, targetLanguage: 'zh' | 'en' = 'zh'): boolean {
  const cjkMatches = text.match(/[\u4e00-\u9fff]/g) ?? [];
  const englishWordMatches = text.match(/[A-Za-z]{2,}/g) ?? [];

  const cjkUnits = cjkMatches.length;
  const enUnits = englishWordMatches.length;
  const total = cjkUnits + enUnits;
  if (total === 0) return false;

  const enRatio = enUnits / total;

  if (targetLanguage === 'zh') {
    return enRatio >= 0.45 || (enUnits >= 6 && enRatio >= 0.32);
  }
  // 目标语言为英文时，以中文为主则翻译
  return 1 - enRatio >= 0.45;
}
