import { defineQuery } from 'types-mediawiki-params/define';
import type { ApiRawParams } from 'types-mediawiki-params';
import type { ApiQueryContinue, ApiQueryResponse, QueryPage } from 'types-mediawiki-response';

/** 仅包含本工具查询的分类及页面身份字段。 */
export type CategoryPage = QueryPage<'categories'>;

/** 由调用方提供请求实现，便于统一计数、报告错误和测试。 */
export type Query = (params: ApiRawParams) => Promise<ApiQueryResponse>;

/** 合并属性续传返回的同一页面，保留前几页的分类。 */
const mergePages = (pages: Map<string, CategoryPage>, entries: CategoryPage[]) => {
  for (const page of entries) {
    if (page.title === undefined) {
      continue;
    }
    const previous = pages.get(page.title);
    const categories = new Map(
      [...previous?.categories ?? [], ...page.categories ?? []].map((category) => [category.title, category]),
    );
    pages.set(page.title, { ...previous, ...page, categories: [...categories.values()] });
  }
};

/**
 * 用 recentchanges generator 一次取得新页面、存在性和直接分类。
 * 每批最多读取 500 条新建记录，普通用户也可通过续传查询至多 5000 条。
 * 属性未返回完整时沿用同一批的 grclimit 和全部游标，不能提前扣减额度。
 */
export const getNewPages = async (query: Query, days: number, limit: number): Promise<CategoryPage[]> => {
  const start = new Date();
  const end = new Date(start.getTime() - days * 86400000);
  const pages = new Map<string, CategoryPage>();
  let cursor: ApiQueryContinue | undefined;
  let remaining = limit;
  let batchLimit = Math.min(500, remaining);
  do {
    const response = await query(defineQuery({
      action: 'query',
      format: 'json',
      formatversion: '2',
      generator: 'recentchanges',
      grctype: 'new',
      grcnamespace: 0,
      grcshow: '!redirect',
      grcstart: start.toISOString(),
      grcend: end.toISOString(),
      grclimit: batchLimit,
      prop: 'categories',
      cllimit: 'max',
      ...cursor,
    }));
    // generator 零命中时 query 可以缺省；缺页则仍会带 missing 标记。
    mergePages(pages, response.query?.pages ?? []);
    if (response.batchcomplete) {
      remaining -= batchLimit;
      batchLimit = Math.min(500, remaining);
    }
    cursor = response.continue;
  } while (cursor && remaining > 0);
  return [...pages.values()];
};

/** 批量获取一组分类的父分类，完整传回属性续传游标。 */
const getParentCategories = async (query: Query, titles: string[]): Promise<CategoryPage[]> => {
  const pages = new Map<string, CategoryPage>();
  let cursor: ApiQueryContinue | undefined;
  do {
    const response = await query(defineQuery({
      action: 'query',
      format: 'json',
      formatversion: '2',
      titles,
      prop: 'categories',
      cllimit: 'max',
      ...cursor,
    }));
    if (!response.query?.pages) {
      throw new Error('接口未返回分类信息，请重试。');
    }
    mergePages(pages, response.query.pages);
    cursor = response.continue;
  } while (cursor);
  return [...pages.values()];
};

/**
 * 合并遍历所有条目的祖先分类，每个分类只查询一次，每批最多 50 个。
 * 保存父分类到子节点的反向边，将已命中的祖先向下传播；即使存在环，
 * 后发现的可达路径也能正确回填。已命中的分支不再向上查询。
 */
export const findCategoryMatches = async (query: Query, pages: CategoryPage[], target: string): Promise<string[]> => {
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, string[]>();
  const matched = new Set([target]);
  const visited = new Set([target]);
  const pending = new Set<string>();

  /** 沿反向边传播一次新命中，使用队列避免深层分类导致调用栈溢出。 */
  const markMatched = (title: string) => {
    const queue = [title];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index];
      if (matched.has(current)) {
        continue;
      }
      matched.add(current);
      queue.push(...children.get(current) ?? []);
    }
  };

  /** 合并一批父子关系，并排入尚未查询且尚未命中的父分类。 */
  const addPages = (entries: CategoryPage[]) => {
    for (const page of entries) {
      if (page.title === undefined) {
        continue;
      }
      parents.set(page.title, (page.categories ?? []).map((category) => category.title));
      for (const category of page.categories ?? []) {
        const descendants = children.get(category.title) ?? new Set<string>();
        descendants.add(page.title);
        children.set(category.title, descendants);
        if (matched.has(category.title)) {
          markMatched(page.title);
        } else if (!visited.has(category.title)) {
          pending.add(category.title);
        }
      }
    }
  };

  /** 只保留未命中条目仍可到达的分支，避免沿已命中条目的无关祖先继续请求。 */
  const getNeededCategories = () => {
    const needed = new Set<string>();
    const queue = pages.flatMap((page) => page.title !== undefined && !matched.has(page.title) ? [page.title] : []);
    for (let index = 0; index < queue.length; index++) {
      for (const parent of parents.get(queue[index]) ?? []) {
        if (!matched.has(parent) && !needed.has(parent)) {
          needed.add(parent);
          queue.push(parent);
        }
      }
    }
    return needed;
  };

  addPages(pages);
  while (pending.size) {
    const needed = getNeededCategories();
    const batch = [...pending].filter((title) => needed.has(title)).slice(0, 50);
    if (!batch.length) {
      break;
    }
    for (const title of batch) {
      pending.delete(title);
      visited.add(title);
    }
    addPages(await getParentCategories(query, batch));
  }
  return pages.flatMap((page) => page.title !== undefined && matched.has(page.title) ? [page.title] : []);
};
