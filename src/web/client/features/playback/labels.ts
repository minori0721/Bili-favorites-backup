import type { Part } from './queue.js';

export function playbackQualityLabel(part: Part | null) {
  if (!part) return '';
  const labels = [];
  if (part.bilibiliQuality) labels.push('B站' + String(part.bilibiliQuality));
  const actualQuality = String(part.actualQuality || part.quality || '');
  labels.push(actualQuality ? '实际' + actualQuality : '实际画质未知');
  const width = Math.round(Number(part.actualWidth || 0));
  const height = Math.round(Number(part.actualHeight || 0));
  if (width > 0 && height > 0) {
    const orientation = height > width ? '竖屏' : (width > height ? '横屏' : '方形');
    labels.push(width + '×' + height + ' ' + orientation);
  }
  return labels.join(' · ');
}

export function playbackCodecLabel(part: Part | null) {
  if (!part) return '';
  return part.codec ? String(part.codec) : '';
}
