import type { ApiPurgeResponse } from 'types-mediawiki-response';
import waitInterval from '@/utils/wait';

/** 将接口错误中的对象收窄，避免假定网络错误和 API 错误具有相同结构。 */
const asRecord = (value: unknown): Record<string, unknown> => (
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
);

/** 保留 mw.Api 的第二拒绝参数，区分超时、HTTP 错误、解析错误和 API 错误。 */
const formatApiError = (code: string, details: unknown): string => {
  const data = asRecord(details);
  if (code === 'http') {
    const xhr = asRecord(data.xhr);
    const reason = data.textStatus === 'timeout' ? '请求超时'
      : data.textStatus === 'parsererror' ? '响应不是有效的 JSON'
        : '网络请求失败';
    return [...new Set([
      reason,
      typeof xhr.status === 'number' && xhr.status > 0 ? `HTTP ${xhr.status}` : '',
      data.textStatus,
      data.exception instanceof Error ? data.exception.message : data.exception,
    ].filter((part) => typeof part === 'string' && part))].join('；');
  }
  const messages = Array.isArray(data.errors)
    ? data.errors.map((error) => asRecord(error).text).filter((text) => typeof text === 'string')
    : [asRecord(data.error).info];
  return [code, ...messages, typeof details === 'string' ? details : '']
    .filter((part) => typeof part === 'string' && part).join('；');
};

/** 将 jQuery 多参数拒绝转换为带完整错误说明的原生 Promise。 */
export const request = <T>(promise: Pick<mw.Api.Promise, 'done' | 'fail'>): Promise<T> => (
  new Promise((resolve, reject) => {
    promise.done((data) => resolve(data as T));
    promise.fail((code, details) => reject(new Error(formatApiError(code, details))));
  })
);

/**
 * 按固定间隔发送批次，允许请求重叠；停止发送后仍等待全部在途请求结算。
 * runBatch 的异常立即被接收，并在全部已发批次结算后抛出。
 */
export const runBatches = async (
  titles: string[],
  batchSize: number,
  interval: number,
  shouldContinue: () => boolean,
  runBatch: (batch: string[]) => Promise<void>,
): Promise<void> => {
  const pending: Promise<void>[] = [];
  const errors: unknown[] = [];
  try {
    for (let index = 0; index < titles.length && shouldContinue(); index += batchSize) {
      pending.push(runBatch(titles.slice(index, index + batchSize)).catch((error: unknown) => {
        errors.push(error);
      }));
      if (index + batchSize < titles.length) {
        await waitInterval(interval);
      }
    }
  } finally {
    await Promise.all(pending);
  }
  if (errors.length > 0) {
    throw errors[0];
  }
};

/** 按原始标题匹配逐页 purge 结果，兼容响应乱序、标题归一化和语言转换。 */
export const getPurgeResults = (titles: string[], response: ApiPurgeResponse) => {
  const warnings = Array.isArray(response.warnings)
    ? response.warnings.map(({ text, code }) => text || code).join('；')
    : Object.values(response.warnings ?? {}).map(({ warnings: text }) => text).join('；');
  const entries = new Map((response.purge ?? []).map((entry) => [entry.title, entry]));
  return titles.map((title) => {
    let normalized = title;
    for (const mappings of [response.normalized, response.converted]) {
      const currentTitle = normalized;
      normalized = mappings?.find(({ from }) => from === currentTitle)?.to ?? normalized;
    }
    const entry = entries.get(normalized);
    let error = '';
    if (!entry) {
      error = '接口未返回该页面的处理结果';
    } else if (entry.missing === true) {
      error = '页面不存在';
    } else if (entry.invalid === true) {
      error = '页面标题无效';
    } else if (entry.purged !== true) {
      error = '未完成缓存清除';
    } else if (entry.linkupdate !== true) {
      error = '缓存已清除，但未完成链接表更新';
    }
    return { title, error: [error, error ? warnings : ''].filter(Boolean).join('；') };
  });
};
