// Book-source categories are derived from Legado's free-form bookSourceGroup
// field. Many imported collections pack several groups into that string
// ("小说 书源", "女频,爽文"), so expose each useful token as a category.

import { ErrorCode, ReadingError } from './errors.js';

export const UNCATEGORIZED = '未分类';
const GENERIC_GROUPS = new Set(['书源']);
const MAX_SOURCE_CATEGORIES = 8;
const MAX_FILTER_CATEGORIES = 20;
const MAX_CATEGORY_CHARS = 48;

function cleanCategory(value) {
  return String(value ?? '').replace(/\u0000/g, '').trim().replace(/\s+/g, ' ');
}

export function sourceCategories(source) {
  const raw = cleanCategory(source?.sourceGroup ?? source?.bookSourceGroup ?? '');
  if (!raw) return [UNCATEGORIZED];
  const parts = raw.replace(/[\/\\|,，、;；]+/g, ' ').split(/\s+/u);
  const result = [];
  const seen = new Set();
  for (const part of parts) {
    const tag = cleanCategory(part).slice(0, MAX_CATEGORY_CHARS);
    if (!tag || GENERIC_GROUPS.has(tag) || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= MAX_SOURCE_CATEGORIES) break;
  }
  return result.length ? result : [UNCATEGORIZED];
}

export function normalizeCategoryFilter(value) {
  if (value === undefined || value === null) return [];
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list)) {
    throw new ReadingError(ErrorCode.BAD_REQUEST, 'categories 必须是分类名称数组');
  }
  if (list.length > MAX_FILTER_CATEGORIES) {
    throw new ReadingError(ErrorCode.BAD_REQUEST, `一次最多按 ${MAX_FILTER_CATEGORIES} 个分类筛选`);
  }
  const result = [];
  const seen = new Set();
  for (const raw of list) {
    const name = cleanCategory(raw);
    if (!name) throw new ReadingError(ErrorCode.BAD_REQUEST, '分类名称不能为空');
    if (name.length > MAX_CATEGORY_CHARS) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, `分类名称过长（最多 ${MAX_CATEGORY_CHARS} 字）：${name.slice(0, 20)}…`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

export function sourceMatchesAnyCategory(source, categories) {
  if (!Array.isArray(categories) || categories.length === 0) return true;
  const wanted = new Set(categories);
  return sourceCategories(source).some((name) => wanted.has(name));
}

export function countSourceCategories(sources) {
  const counts = new Map();
  for (const source of sources || []) {
    for (const name of sourceCategories(source)) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
}
