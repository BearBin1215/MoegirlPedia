import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPurgeResults, request, runBatches } from './requests';

/** 创建由测试控制结算时机的请求，检查批次发送与完成等待是否独立。 */
const deferred = () => {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

/** 模拟 mw.Api 的多参数回调契约，仅控制响应，不模拟错误格式化逻辑。 */
const apiPromise = <T>() => {
  let done!: (data: T) => void;
  let fail!: (code: string, details: unknown) => void;
  const promise = {
    done(callback: typeof done) {
      done = callback;
      return promise;
    },
    fail(callback: typeof fail) {
      fail = callback;
      return promise;
    },
  };
  return {
    promise: promise as unknown as Pick<mw.Api.Promise, 'done' | 'fail'>,
    resolve: (data: T) => done(data),
    reject: (code: string, details: unknown) => fail(code, details),
  };
};

describe('runBatches', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('按固定间隔发送并允许重叠，最后一批发出后继续等待所有请求', async () => {
    const first = deferred();
    const second = deferred();
    const third = deferred();
    const send = vi.fn<(batch: string[]) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const finished = vi.fn();
    const titles = Array.from({ length: 11 }, (_, index) => `页面${index + 1}`);
    const action = runBatches(titles, 5, 2000, () => true, send).then(finished);

    expect(send).toHaveBeenCalledExactlyOnceWith(titles.slice(0, 5));
    await vi.advanceTimersByTimeAsync(1999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenNthCalledWith(2, titles.slice(5, 10));
    await vi.advanceTimersByTimeAsync(2000);
    expect(send).toHaveBeenNthCalledWith(3, titles.slice(10));
    expect(finished).not.toHaveBeenCalled();

    third.resolve();
    second.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).not.toHaveBeenCalled();
    first.resolve();
    await action;
    expect(finished).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('终止只停止后续发送，已发请求仍需结算', async () => {
    const inFlight = deferred();
    const send = vi.fn().mockReturnValue(inFlight.promise);
    const finished = vi.fn();
    let running = true;
    const action = runBatches(['甲', '乙', '丙'], 1, 1000, () => running, send).then(finished);

    running = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledExactlyOnceWith(['甲']);
    expect(finished).not.toHaveBeenCalled();
    inFlight.resolve();
    await action;
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it('首批提前失败仍发送后续批次，并在它们结算后报告原异常', async () => {
    const first = deferred();
    const second = deferred();
    const failure = new Error('首批失败');
    const send = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const settled = vi.fn();
    const action = runBatches(['甲', '乙'], 1, 1000, () => true, send).then(
      () => settled('成功'),
      (error: unknown) => settled(error),
    );

    first.reject(failure);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(settled).not.toHaveBeenCalled();
    second.resolve();
    await action;
    expect(settled).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('没有页面或发送前已经终止时不发送请求', async () => {
    const send = vi.fn();
    await runBatches([], 5, 2000, () => true, send);
    await runBatches(['甲'], 5, 2000, () => false, send);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('request', () => {
  it('返回成功响应', async () => {
    const source = apiPromise<{ purge: string[] }>();
    const response = { purge: ['甲'] };
    const result = request<{ purge: string[] }>(source.promise);
    source.resolve(response);
    await expect(result).resolves.toBe(response);
  });

  it.each([
    {
      name: 'HTTP 503',
      details: { xhr: { status: 503 }, textStatus: 'error', exception: 'Service Unavailable' },
      expected: '网络请求失败；HTTP 503；error；Service Unavailable',
    },
    {
      name: '请求超时',
      details: { xhr: { status: 0 }, textStatus: 'timeout', exception: 'timeout' },
      expected: '请求超时；timeout',
    },
    {
      name: 'JSON 解析失败',
      details: { xhr: { status: 200 }, textStatus: 'parsererror', exception: new SyntaxError('Unexpected token <') },
      expected: '响应不是有效的 JSON；HTTP 200；parsererror；Unexpected token <',
    },
  ])('保留第二拒绝参数中的 $name 详情', async ({ details, expected }) => {
    const source = apiPromise<unknown>();
    const assertion = expect(request(source.promise)).rejects.toThrow(expected);
    source.reject('http', details);
    await assertion;
  });

  it.each([
    { details: { error: { code: 'protectedpage', info: '该页面已被保护' } }, expected: 'protectedpage；该页面已被保护' },
    { details: { errors: [{ code: 'protectedpage', text: '该页面已被保护' }] }, expected: 'protectedpage；该页面已被保护' },
  ])('保留 API 错误码和服务端说明', async ({ details, expected }) => {
    const source = apiPromise<unknown>();
    const assertion = expect(request(source.promise)).rejects.toThrow(expected);
    source.reject('protectedpage', details);
    await assertion;
  });
});

describe('getPurgeResults', () => {
  it('按标题匹配乱序响应，并将归一化和语言转换结果回填原始标题', () => {
    expect(getPurgeResults(['test_page', '乙'], {
      normalized: [{ from: 'test_page', to: 'Test page' }],
      converted: [{ from: 'Test page', to: '测试页面' }],
      purge: [
        { title: '乙', purged: true, linkupdate: true },
        { title: '测试页面', purged: true, linkupdate: true },
      ],
    })).toEqual([
      { title: 'test_page', error: '' },
      { title: '乙', error: '' },
    ]);
  });

  it('逐项报告缺页、无效标题、响应缺项与链接表未更新', () => {
    const results = getPurgeResults(['缺页', '无效', '漏项', '部分完成', '未清除'], {
      purge: [
        { title: '部分完成', purged: true },
        { title: '无效', invalid: true },
        { title: '缺页', missing: true },
        { title: '未清除' },
      ],
    });
    expect(results).toEqual([
      { title: '缺页', error: '页面不存在' },
      { title: '无效', error: '页面标题无效' },
      { title: '漏项', error: '接口未返回该页面的处理结果' },
      { title: '部分完成', error: '缓存已清除，但未完成链接表更新' },
      { title: '未清除', error: '未完成缓存清除' },
    ]);
  });

  it.each([
    [{ code: 'ratelimited', text: '超过速率限制' }],
    { purge: { warnings: '超过速率限制' } },
  ])('仅向失败项附加 warning，成功项不受其他页面的警告影响', (warnings) => {
    expect(getPurgeResults(['成功', '限速'], {
      purge: [{ title: '限速' }, { title: '成功', purged: true, linkupdate: true }],
      warnings,
    })).toEqual([
      { title: '成功', error: '' },
      { title: '限速', error: '未完成缓存清除；超过速率限制' },
    ]);
  });
});
