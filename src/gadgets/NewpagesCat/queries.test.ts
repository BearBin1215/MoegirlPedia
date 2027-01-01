import { describe, expect, it, vi } from 'vitest';
import type { ApiQueryResponse } from 'types-mediawiki-response';
import { findCategoryMatches, getNewPages, type CategoryPage, type Query } from './queries';

/** 构造带分类关系的最小 API 页面响应。 */
const page = (title: string, parents: string[] = []): CategoryPage => ({
  title,
  ns: title.startsWith('Category:') ? 14 : 0,
  pageid: 1,
  categories: parents.map((parent) => ({ ns: 14, title: `Category:${parent}` })),
});

describe('getNewPages', () => {
  it('一次 generator 请求取得分类和存在性，达到上限后不读取下一批', async () => {
    const entries = [page('条目', ['目标']), { title: '已删除', ns: 0, missing: true as const }];
    const query = vi.fn<Query>().mockResolvedValue({
      batchcomplete: true,
      "continue": { "continue": 'grccontinue||', grccontinue: '下一批' },
      query: { pages: entries },
    });
    expect(await getNewPages(query, 7, 200)).toEqual([
      entries[0],
      { ...entries[1], categories: [] },
    ]);
    expect(query).toHaveBeenCalledOnce();
    const params = query.mock.calls[0][0];
    expect(params).toMatchObject({
      generator: 'recentchanges', prop: 'categories', grctype: 'new', grcnamespace: 0,
      grcshow: '!redirect', grclimit: 200, cllimit: 'max', formatversion: '2',
    });
    expect(new Date(params.grcstart as string).getTime() - new Date(params.grcend as string).getTime()).toBe(7 * 86400000);
    expect(params).not.toHaveProperty('list');
    expect(params).not.toHaveProperty('titles');
  });

  it('完整传回分类属性游标，合并重复页面，保留同一批的查询额度和时间范围', async () => {
    const cursor = { "continue": '||', clcontinue: '分类下一页', grccontinue: '本批起点' };
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({ query: { pages: [page('条目', ['甲'])] }, "continue": cursor })
      .mockResolvedValueOnce({
        query: { pages: [page('条目', ['乙'])] }, batchcomplete: true,
        "continue": { "continue": 'grccontinue||', grccontinue: '不应读取' },
      });
    expect((await getNewPages(query, 1, 200))[0].categories?.map(({ title }) => title)).toEqual(['Category:甲', 'Category:乙']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toMatchObject({ ...query.mock.calls[0][0], ...cursor });
  });

  it('按新建记录额度分页，缺页或重复标题不会导致额外读取超出上限的记录', async () => {
    const cursor = { "continue": 'grccontinue||', grccontinue: '第二批' };
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({ query: { pages: [page('条目')] }, batchcomplete: true, "continue": cursor })
      .mockResolvedValueOnce({
        query: { pages: [page('条目'), page('新条目')] }, batchcomplete: true,
        "continue": { "continue": 'grccontinue||', grccontinue: '第三批' },
      });
    expect((await getNewPages(query, 7, 501)).map(({ title }) => title)).toEqual(['条目', '新条目']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0].grclimit).toBe(500);
    expect(query.mock.calls[1][0]).toMatchObject({ grclimit: 1, ...cursor });
  });

  it('最后一批仍然完成属性续传，看到 batchcomplete 后才停止', async () => {
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({
        batchcomplete: true, query: { pages: [page('甲')] },
        "continue": { "continue": 'grccontinue||', grccontinue: '第二批' },
      })
      .mockResolvedValueOnce({
        query: { pages: [page('乙', ['甲'])] },
        "continue": { "continue": '||', grccontinue: '第二批', clcontinue: '剩余分类' },
      })
      .mockResolvedValueOnce({ batchcomplete: true, query: { pages: [page('乙', ['目标'])] } });
    const result = await getNewPages(query, 7, 501);
    expect(query.mock.calls.map(([params]) => params.grclimit)).toEqual([500, 1, 1]);
    expect(result[1].categories?.map(({ title }) => title)).toEqual(['Category:甲', 'Category:目标']);
  });

  it('generator 零命中、query 缺省时正常返回空列表', async () => {
    const query = vi.fn<Query>().mockResolvedValue({ batchcomplete: true });
    expect(await getNewPages(query, 7, 200)).toEqual([]);
    expect(query).toHaveBeenCalledOnce();
  });

  it('请求失败时终止查询，不返回不完整结果', async () => {
    const query = vi.fn<Query>().mockRejectedValue(new Error('网络中断'));
    await expect(getNewPages(query, 7, 200)).rejects.toThrow('网络中断');
    expect(query).toHaveBeenCalledOnce();
  });
});

describe('findCategoryMatches', () => {
  it('直接命中、无分类或无条目时无需请求', async () => {
    const query = vi.fn<Query>();
    expect(await findCategoryMatches(query, [page('直接', ['目标']), page('无分类')], 'Category:目标')).toEqual(['直接']);
    expect(await findCategoryMatches(query, [], 'Category:目标')).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('200 个条目共享两层祖先时只需 3 次请求（包括 generator）', async () => {
    const entries = Array.from({ length: 200 }, (_, index) => page(`条目${index}`, ['子分类']));
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({ batchcomplete: true, query: { pages: entries } })
      .mockResolvedValueOnce({ query: { pages: [page('Category:子分类', ['父分类'])] } })
      .mockResolvedValueOnce({ query: { pages: [page('Category:父分类', ['目标'])] } });
    const matches = await findCategoryMatches(query, await getNewPages(query, 7, 200), 'Category:目标');
    expect(matches).toEqual(entries.map(({ title }) => title));
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls.slice(1).map(([params]) => params.titles)).toEqual([['Category:子分类'], ['Category:父分类']]);
  });

  it('多个父分类打包请求，属性分页中的后续分类也能命中', async () => {
    const cursor = { "continue": '||', clcontinue: '后续分类' };
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({ query: { pages: [page('Category:甲'), page('Category:乙')] }, "continue": cursor })
      .mockResolvedValueOnce({ query: { pages: [page('Category:乙', ['目标'])] } });
    expect(await findCategoryMatches(query, [page('条目甲', ['甲']), page('条目乙', ['乙'])], 'Category:目标')).toEqual(['条目乙']);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0].titles).toEqual(['Category:甲', 'Category:乙']);
    expect(query.mock.calls[1][0]).toMatchObject({ titles: ['Category:甲', 'Category:乙'], ...cursor });
  });

  it('共享祖先和循环分类仅查询一次，后发现的命中路径能回填整个环', async () => {
    const query = vi.fn<Query>()
      .mockResolvedValueOnce({ query: { pages: [page('Category:甲', ['乙']), page('Category:乙', ['甲', '丙'])] } })
      .mockResolvedValueOnce({ query: { pages: [page('Category:丙', ['目标'])] } });
    expect(await findCategoryMatches(query, [page('条目甲', ['甲']), page('条目乙', ['乙'])], 'Category:目标')).toEqual(['条目甲', '条目乙']);
    expect(query.mock.calls.map(([params]) => params.titles)).toEqual([['Category:甲', 'Category:乙'], ['Category:丙']]);
  });

  it('不通向目标的自环和多节点环会结束', async () => {
    const query = vi.fn<Query>().mockResolvedValue({
      query: { pages: [page('Category:甲', ['甲', '乙']), page('Category:乙', ['甲'])] },
    });
    expect(await findCategoryMatches(query, [page('条目甲', ['甲']), page('条目乙', ['乙'])], 'Category:目标')).toEqual([]);
    expect(query).toHaveBeenCalledOnce();
  });

  it('命中目标后停止向上请求，目标分类本身无需创建分类页面', async () => {
    const query = vi.fn<Query>().mockResolvedValue({ query: { pages: [page('Category:甲', ['目标', '无关祖先'])] } });
    expect(await findCategoryMatches(query, [page('条目', ['甲'])], 'Category:目标')).toEqual(['条目']);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ titles: ['Category:甲'] }));
  });

  it('每批不超过 50 个分类，所有网络请求串行执行', async () => {
    let active = 0;
    let maxActive = 0;
    const query = vi.fn<Query>(async (params) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      return { query: { pages: (params.titles as string[]).map((title) => page(title)) } };
    });
    const entries = Array.from({ length: 121 }, (_, index) => page(`条目${index}`, [`分类${index}`]));
    expect(await findCategoryMatches(query, entries, 'Category:目标')).toEqual([]);
    expect(query.mock.calls.map(([params]) => (params.titles as string[]).length)).toEqual([50, 50, 21]);
    expect(maxActive).toBe(1);
  });

  it('仍有未命中条目时，也剪去已命中条目的其他祖先分支', async () => {
    const query = vi.fn<Query>().mockResolvedValue({
      query: { pages: [page('Category:甲', ['无关祖先', '目标']), page('Category:乙', ['乙'])] },
    });
    expect(await findCategoryMatches(query, [
      page('直接', ['无关分类', '目标']), page('间接', ['甲']), page('死环', ['乙']), page('无分类'),
    ], 'Category:目标')).toEqual(['直接', '间接']);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ titles: ['Category:甲', 'Category:乙'] }));
  });

  it('分类请求失败或响应缺项时抛出错误，不假装统计成功', async () => {
    const query = vi.fn<Query>().mockResolvedValue({} satisfies ApiQueryResponse);
    await expect(findCategoryMatches(query, [page('条目', ['甲'])], 'Category:目标')).rejects.toThrow('接口未返回分类信息');
  });
});
