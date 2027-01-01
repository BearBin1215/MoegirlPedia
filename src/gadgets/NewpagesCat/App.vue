<template>
  <section
    class='npic-panel'
    aria-labelledby='npic-heading'
    :aria-busy='running'
  >
    <h3 id='npic-heading'>
      按分类统计新条目
    </h3>
    <p class='npic-description'>
      查询主名字空间的新条目，包含所选分类的各级子分类。
    </p>
    <form
      class='npic-fields'
      novalidate
      @submit.prevent='submit'
    >
      <cdx-field
        class='npic-category'
        :disabled='running'
        :status='errors.category ? "error" : "default"'
        :messages='{ error: errors.category }'
      >
        <template #label>
          分类名
        </template>
        <cdx-text-input
          v-model='categoryInput'
          placeholder='可省略“分类:”前缀'
        />
      </cdx-field>
      <cdx-field
        :disabled='running'
        :status='errors.days ? "error" : "default"'
        :messages='{ error: errors.days }'
      >
        <template #label>
          过去（天）
        </template>
        <cdx-text-input
          v-model='daysInput'
          input-type='number'
          min='1'
          step='1'
        />
      </cdx-field>
      <cdx-field
        :disabled='running'
        :status='errors.limit ? "error" : "default"'
        :messages='{ error: errors.limit }'
      >
        <template #label>
          最多（条记录）
        </template>
        <cdx-text-input
          v-model='limitInput'
          input-type='number'
          min='1'
          max='5000'
          step='1'
        />
      </cdx-field>
      <cdx-button
        type='submit'
        action='progressive'
        weight='primary'
        :disabled='running'
      >
        {{ running ? '查询中…' : '查询' }}
      </cdx-button>
    </form>
    <div
      id='npic-result'
      aria-live='polite'
      aria-atomic='true'
    >
      <p v-if='running'>
        {{ stage }}，已发送 {{ requests }} 次请求…
      </p>
      <cdx-message
        v-else-if='errorMessage'
        type='error'
      >
        查询失败：{{ errorMessage }}
      </cdx-message>
      <div
        v-else-if='result'
        class='npic-summary'
      >
        <h4>查询结果</h4>
        <p>
          过去 {{ result.days }} 天最新的至多 {{ result.limit }} 条新建记录中，
          查询到 {{ result.sampled }} 个条目标题，其中 {{ result.existing }} 个目前仍然存在于主名字空间。
        </p>
        <p>
          其中 <strong>{{ result.matched }}</strong> 个属于
          <a :href='result.url'>{{ result.category }}</a>或其子分类。
        </p>
        <p class='npic-description'>
          共发送 {{ requests }} 次 API 请求。
        </p>
      </div>
    </div>
    <p class='npic-description npic-note'>
      排除重定向；按当前分类关系统计。统计范围受站点最近更改记录的保留时间限制。
    </p>
  </section>
</template>

<script setup lang='ts'>
import { CdxButton, CdxField, CdxMessage, CdxTextInput } from '@wikimedia/codex';
import { reactive, ref } from 'vue';
import type { ApiErrorResponse, ApiQueryResponse } from 'types-mediawiki-response';
import { findCategoryMatches, getNewPages, type Query } from './queries';

/** 固定本轮结果使用的输入值，避免表单修改后结果文字随之变化。 */
interface Result {
  category: string;
  url: string;
  days: number;
  limit: number;
  sampled: number;
  existing: number;
  matched: number;
}

const api = new mw.Api();
const categoryInput = ref('');
const daysInput = ref<string | number>('7');
const limitInput = ref<string | number>('200');
const errors = reactive({ category: '', days: '', limit: '' });
const running = ref(false);
const stage = ref('');
const requests = ref(0);
const errorMessage = ref('');
const result = ref<Result>();

/** 统一统计请求数；保留 API 错误和警告，避免把不完整数据作为查询成功。 */
const query: Query = (params) => new Promise((resolve, reject) => {
  requests.value++;
  api.post(params).done((data: ApiQueryResponse) => {
    const warnings = Array.isArray(data.warnings)
      ? data.warnings.map((warning) => warning.text ?? warning.code)
      : Object.values(data.warnings ?? {}).map((warning) => warning.warnings);
    if (warnings.length) {
      reject(new Error(warnings.join('；')));
    } else {
      resolve(data);
    }
  }).fail((code, details) => {
    const response = details as Partial<ApiErrorResponse> | undefined;
    const message = response && 'error' in response ? response.error?.info
      : response && 'errors' in response ? response.errors?.map((error) => error.text ?? error.code).join('；')
        : undefined;
    reject(new Error(message ?? (code === 'http' ? '网络请求失败，请检查网络后重试。' : `接口返回 ${ code }，请重试。`)));
  });
});

/** 验证输入并串行执行一轮查询；无论成功或失败都恢复表单。 */
const submit = async () => {
  if (running.value) {
    return;
  }
  const text = categoryInput.value.trim();
  const category = text ? mw.Title.newFromText(text, 14) : null;
  const days = Number(daysInput.value);
  const limit = Number(limitInput.value);
  errors.category = !category || category.getNamespaceId() !== 14 || category.getFragment()
    ? '请输入有效的分类名，可省略分类名字空间前缀。' : '';
  errors.days = !Number.isSafeInteger(days) || days < 1 || days > Math.floor(Date.now() / 86400000)
    ? '请输入有效的正整数天数。' : '';
  errors.limit = !Number.isSafeInteger(limit) || limit < 1 || limit > 5000
    ? '请输入 1 至 5000 之间的整数。' : '';
  if (Object.values(errors).some(Boolean) || !category) {
    return;
  }
  running.value = true;
  requests.value = 0;
  errorMessage.value = '';
  result.value = undefined;
  try {
    stage.value = '正在获取新条目及其分类';
    const sampled = await getNewPages(query, days, limit);
    const pages = sampled.filter((page) => page.pageid !== undefined && !page.missing && !page.invalid && page.ns === 0);
    stage.value = '正在检查上级分类';
    const matches = await findCategoryMatches(query, pages, category.getPrefixedText());
    result.value = {
      category: category.getPrefixedText(),
      url: mw.util.getUrl(category.getPrefixedDb()),
      days,
      limit,
      sampled: sampled.length,
      existing: pages.length,
      matched: matches.length,
    };
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    running.value = false;
  }
};
</script>
