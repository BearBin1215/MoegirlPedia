<template>
  <div class='bulk-move'>
    <h3>页面列表</h3>
    <table id='bm-page-list-table'>
      <thead>
        <tr>
          <th />
          <th>源页面</th>
          <th>目标页面</th>
          <th>
            <cdx-button
              id='bm-add-row'
              weight='quiet'
              aria-label='新增一行'
              :disabled='running'
              @click='addRowDialogOpen = true'
            >
              <cdx-icon :icon='ADD_ICON' />
            </cdx-button>
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for='(row, index) in rows'
          :key='row.id'
        >
          <td>
            <input
              v-model='row.from'
              type='text'
              :aria-label='`第${index + 1}行源页面`'
              :disabled='running'
              @paste='onPaste($event, index, 0)'
            >
          </td>
          <td>
            <input
              v-model='row.to'
              type='text'
              :aria-label='`第${index + 1}行目标页面`'
              :disabled='running'
              @paste='onPaste($event, index, 1)'
            >
          </td>
          <td>
            <cdx-button
              class='remove-row'
              weight='quiet'
              aria-label='删除此行'
              :disabled='running'
              @click='removeRow(row.id)'
            >
              <cdx-icon :icon='SUBTRACT_ICON' />
            </cdx-button>
          </td>
        </tr>
      </tbody>
    </table>
    <ul class='bm-notelist'>
      <li>请输入要移动的页面列表及目标页面，一一对应。</li>
      <li>点击右上角“+”添加更多行。</li>
      <li>可直接从Excel复制多行多列粘贴到表格中（部分浏览器可能不支持）。</li>
    </ul>
    <div id='bm-option'>
      <cdx-checkbox
        v-model='moveTalk'
        :disabled='running'
      >
        移动关联的讨论页
      </cdx-checkbox>
      <cdx-checkbox
        v-model='keepRedirect'
        :disabled='running || !canSuppressRedirect'
      >
        保留重定向
      </cdx-checkbox>
      <cdx-checkbox
        v-model='watchPages'
        :disabled='running'
      >
        监视源页面和目标页面
      </cdx-checkbox>
      <cdx-checkbox
        v-model='moveSubpages'
        :disabled='running'
      >
        移动子页面
      </cdx-checkbox>
    </div>
    <div id='bm-submit-panel'>
      <cdx-button
        action='progressive'
        weight='primary'
        :disabled='running'
        @click='submitDialogOpen = true'
      >
        提交
      </cdx-button>
      <cdx-text-input
        v-model='interval'
        input-type='number'
        placeholder='操作间隔'
        class='interval-input'
        :disabled='running'
      />
      <cdx-text-input
        v-model='reason'
        placeholder='附加摘要'
        class='reason-input'
        :disabled='running'
      />
    </div>
    <ul class='bm-notelist'>
      <li>操作间隔单位为秒（s），不填默认为0。不包含本身移动页面所用的服务器响应时间。</li>
      <li>
        请注意<a
          target='_blank'
          href='/萌娘百科:机器用户'
        >机器用户方针</a>所规定的速率和<a
          target='_blank'
          href='/api.php?action=query&meta=userinfo&uiprop=ratelimits'
        >ratelimit限制</a>并自行设置间隔，或申请机器用户权限。
      </li>
    </ul>
    <!-- Loger组件元素，在onMounted中挂入，v-once防止Vue重渲染时清除其内部DOM -->
    <div
      v-once
      ref='logRef'
    />
    <cdx-dialog
      v-model:open='addRowDialogOpen'
      title='增加行'
      close-button-label='关闭'
      :primary-action='{ label: "确定", actionType: "progressive", disabled: !addRowCountValid }'
      :default-action='{ label: "取消" }'
      @primary='confirmAddRows'
      @default='addRowDialogOpen = false'
    >
      <cdx-text-input
        v-model='addRowCount'
        input-type='number'
        placeholder='行数'
      />
      <p>请输入要增加的行数（1 - {{ MAX_ADD_ROWS }}）。</p>
    </cdx-dialog>
    <cdx-dialog
      v-model:open='submitDialogOpen'
      title='提醒'
      close-button-label='关闭'
      :primary-action='{ label: "确定", actionType: "progressive" }'
      :default-action='{ label: "取消" }'
      @primary='runMoves'
      @default='submitDialogOpen = false'
    >
      <p>请确认您的移动是否有误。若因输入不当而产生错误，请自行<ruby><rb>承担后果</rb><rp>(</rp><rt>料理后事</rt><rp>)</rp></ruby>。</p>
    </cdx-dialog>
  </div>
</template>

<script setup lang='ts'>
// Codex组件运行时由window.Codex提供（rspack externals），IDE类型提示来自npm包
import { CdxButton, CdxCheckbox, CdxDialog, CdxIcon, CdxTextInput } from '@wikimedia/codex';
import { computed, onMounted, ref, watch } from 'vue';
import { defineActionWithToken } from 'types-mediawiki-params/define';
import type { ApiMoveResponse, ApiMoveResult } from 'types-mediawiki-response';
import Loger from '@/components/Loger';
import waitInterval from '@/utils/wait';

/** 一行移动任务 */
interface MoveRow {
  /** 行唯一标识，作为渲染key */
  id: number;
  /** 源页面 */
  from: string;
  /** 目标页面 */
  to: string;
}

/** 新增行图标路径 */
const ADD_ICON = { path: 'M11 9V4H9v5H4v2h5v5h2v-5h5V9z' };
/** 删除行图标路径 */
const SUBTRACT_ICON = { path: 'M3 9h14v2H3z' };
/** 单次可新增的最大行数，避免误输入导致页面卡死 */
const MAX_ADD_ROWS = 500;
/** HTML特殊字符转义表 */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
/** 移动日志标签，机器用户使用Bot标签 */
const tags = mw.config.get('wgUserGroups')!.includes('bot') ? 'Bot' : 'Automation tool';

const api = new mw.Api();

/** 日志组件（DOM版Loger，通过ref挂载到Vue树内，保留清空与类型筛选能力） */
const loger = new Loger();
/** 日志容器 */
const logRef = ref<HTMLElement>();

/** 行id计数器 */
let nextRowId = 0;

/** 创建一行空任务 */
const createRow = (): MoveRow => ({ id: nextRowId++, from: '', to: '' });

/** 页面列表，初始十行 */
const rows = ref<MoveRow[]>(Array.from({ length: 10 }, createRow));

/** 移动关联的讨论页 */
const moveTalk = ref(true);
/** 保留重定向 */
const keepRedirect = ref(false);
/** 监视源页面和目标页面 */
const watchPages = ref(false);
/** 移动子页面 */
const moveSubpages = ref(false);
/** 是否有权不留重定向 */
const canSuppressRedirect = ref(true);
/** 操作间隔（秒） */
const interval = ref('');
/** 附加摘要 */
const reason = ref('');

/** 新增行对话框是否打开 */
const addRowDialogOpen = ref(false);
/** 新增行对话框中输入的行数 */
const addRowCount = ref('1');
/** 提交确认对话框是否打开 */
const submitDialogOpen = ref(false);
/** 是否正在批量移动 */
const running = ref(false);

/** 新增行数是否合法 */
const addRowCountValid = computed(() => {
  const count = Number(addRowCount.value);
  return Number.isInteger(count) && count >= 1 && count <= MAX_ADD_ROWS;
});

/** 移动摘要 */
const summary = computed(() => {
  const extra = reason.value.trim();
  return extra
    ? `[[User:BearBin/js#批量移动页面|BulkMove]]：${extra}`
    : '[[User:BearBin/js#批量移动页面|BulkMove]]';
});

/** 在列表末尾追加一行 */
const appendRow = () => {
  rows.value.push(createRow());
};

/**
 * 删除指定行
 * @param id 行唯一标识
 */
const removeRow = (id: number) => {
  rows.value = rows.value.filter((row) => row.id !== id);
};

/** 按对话框输入追加行 */
const confirmAddRows = () => {
  const count = Number(addRowCount.value);
  for (let i = 0; i < count; i++) {
    appendRow();
  }
  addRowDialogOpen.value = false;
};

/**
 * 处理表格内的粘贴：识别制表符、换行分隔的多格文本，从当前单元格起按行列填充，行数不足时自动追加。
 * @param event 粘贴事件
 * @param rowIndex 粘贴起始行下标
 * @param colIndex 粘贴起始列下标，0为源页面，1为目标页面
 */
const onPaste = (event: ClipboardEvent, rowIndex: number, colIndex: number) => {
  const text = event.clipboardData?.getData('text/plain') ?? '';
  // 单格文本走浏览器默认粘贴
  if (!text.includes('\t') && !text.includes('\n')) {
    return;
  }
  event.preventDefault();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // 末尾换行会产生一个空行，去掉
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  lines.forEach((line, lineIndex) => {
    // 从当前列起最多填两列，多余的列无处安放
    line.split('\t').slice(0, 2 - colIndex).forEach((cell, cellIndex) => {
      const value = cell.trim();
      if (!value) {
        return;
      }
      const targetIndex = rowIndex + lineIndex;
      if (!rows.value[targetIndex]) {
        appendRow();
      }
      const target = rows.value[targetIndex];
      if (colIndex + cellIndex === 0) {
        target.from = value;
      } else {
        target.to = value;
      }
    });
  });
};

/**
 * 转义HTML特殊字符，避免页面标题破坏日志结构
 * @param text 原始文本
 * @returns 转义后的文本
 */
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

/**
 * 生成页面链接，标题中的斜杠是子页面分隔符，不编码
 * @param title 页面标题
 * @param query 追加的查询参数
 * @param className 链接类名
 * @returns 链接HTML
 */
const pageLink = (title: string, query = '', className = ''): string => {
  const href = `/${encodeURIComponent(title).replace(/%2F/g, '/')}${query}`;
  const classAttr = className ? ` class="${className}"` : '';
  return `<a href="${href}"${classAttr}>${escapeHtml(title)}</a>`;
};

/**
 * 提取API消息的可读文本，兼容errorformat消息与内嵌消息规格
 * @param messages API返回的消息列表
 * @returns 可读文本
 */
const messageText = (messages: { code?: string; text?: string; message?: string }[]): string =>
  messages.map(({ code, text, message }) => text ?? message ?? code ?? '').filter(Boolean).join('；');

/**
 * 汇总主页面移动成功、但讨论页或子页面移动失败的情况
 * @param move 移动结果
 * @returns 失败描述列表
 */
const describePartialFailures = (move: ApiMoveResult): string[] => {
  const failures: string[] = [];
  const talkErrors = move['talkmove-errors'];
  if (talkErrors?.length) {
    failures.push(`讨论页移动失败：${messageText(talkErrors)}`);
  }
  const subpageGroups = [
    ['子页面', move.subpages],
    ['讨论页子页面', move['subpages-talk']],
  ] as const;
  for (const [label, subpages] of subpageGroups) {
    if (!subpages) {
      continue;
    }
    if (!Array.isArray(subpages)) {
      if (subpages.errors?.length) {
        failures.push(`${label}移动失败：${messageText(subpages.errors)}`);
      }
      continue;
    }
    const failed = subpages.filter((subpage) => subpage.errors?.length);
    if (failed.length > 0) {
      const detail = failed.map(({ from, errors }) => `${from ?? '?'}（${messageText(errors!)}）`).join('、');
      failures.push(`${label}移动失败：${detail}`);
    }
  }
  return failures;
};

/**
 * 将API错误转换为可读文本
 * @param error mw.Api拒绝时携带的错误
 * @returns 可读文本
 */
const errorText = (error: unknown): string => {
  switch (error) {
    case 'missingtitle':
      return '源页面不存在';
    case 'articleexists':
      return '目标页面已存在';
    case 'http':
      return '网络连接出错';
    default:
      return String(error);
  }
};

/**
 * 移动单个页面并记录日志
 * @param from 源页面
 * @param to 目标页面
 */
const movePage = async (from: string, to: string) => {
  const noredirect = !keepRedirect.value;
  const fromLink = pageLink(from, noredirect ? '' : '?redirect=no', noredirect ? '' : 'mw-redirect');
  const toLink = pageLink(to);
  try {
    const result = await api.postWithToken('csrf', defineActionWithToken({
      action: 'move',
      formatversion: '2',
      from,
      to,
      movetalk: moveTalk.value,
      movesubpages: moveSubpages.value,
      noredirect,
      watchlist: watchPages.value ? 'watch' : 'nochange',
      reason: summary.value,
      tags,
    })) as ApiMoveResponse;
    loger.record(`移动【${fromLink}】→【${toLink}】成功。`, 'success');
    for (const failure of describePartialFailures(result.move)) {
      loger.record(`移动【${fromLink}】→【${toLink}】${failure}`, 'warn');
    }
  } catch (e) {
    if (e === 'moderation-move-queued') {
      loger.record(`移动【${fromLink}】→【${toLink}】成功请求已发出，等待审核中。`, 'success');
      return;
    }
    loger.record(`移动【${fromLink}】→【${toLink}】失败：${errorText(e)}。`, 'error');
  }
};

/** 确认后执行批量移动 */
const runMoves = async () => {
  submitDialogOpen.value = false;
  const tasks = rows.value
    .map(({ from, to }) => ({ from: from.trim(), to: to.trim() }))
    .filter(({ from, to }) => from !== '' && to !== '');
  const incompleteCount = rows.value.filter(({ from, to }) => (from.trim() !== '') !== (to.trim() !== '')).length;
  if (incompleteCount > 0) {
    loger.record(`有${incompleteCount}行只填写了源页面或目标页面，已跳过。`, 'warn');
  }
  if (tasks.length === 0) {
    loger.record('没有要移动的页面。');
    return;
  }
  loger.record(`共${tasks.length}个页面，即将开始移动。`);
  running.value = true;
  const intervalMs = Number(interval.value) * 1000;
  try {
    for (const [index, { from, to }] of tasks.entries()) {
      await movePage(from, to);
      // 失败请求同样占用速率配额，最后一次请求后无需再等待
      if (index < tasks.length - 1) {
        await waitInterval(intervalMs);
      }
    }
  } finally {
    running.value = false;
    loger.record('移动完毕。');
  }
};

// 移动过程中拦截关闭页面
watch(running, (value) => {
  window.onbeforeunload = value ? () => true : null;
});

onMounted(() => {
  logRef.value?.append(loger.element);
  // 无suppressredirect权限时无法不留重定向，强制保留重定向
  mw.user.getRights((rights) => {
    if (!rights.includes('suppressredirect')) {
      canSuppressRedirect.value = false;
      keepRedirect.value = true;
    }
  });
});
</script>

<style scoped>
h3 {
  margin-bottom: 0;
}

.bm-notelist {
  margin: 0.4em 0 0 1.6em;
}

#bm-page-list-table {
  border-collapse: collapse;
  width: 100%;
  max-width: 900px;

  tbody {
    counter-reset: row-counter;

    tr {
      counter-increment: row-counter;

      &::before {
        content: counter(row-counter);
        display: table-cell;
        width: 0;
        padding-right: 0.3em;
        text-align: center;
        vertical-align: middle;
      }

      td {
        padding: 0;
        border: 1px solid var(--bb-border-base);
        background-color: var(--bb-background-base);

        &:last-child {
          border: none;
          width: 32px;
          background-color: transparent;
        }
      }
    }
  }

  input[type="text"] {
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    padding: 0.4em;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--bb-color-base) !important; /* 覆盖萌皮对普通输入框的固定颜色。 */

    &:focus {
      outline: 2px solid var(--bb-color-progressive);
      outline-offset: -2px;
      background-color: var(--bb-background-subtle);
    }
  }
}

@media (pointer: coarse) {
  #bm-page-list-table .cdx-button {
    min-width: 44px;
    min-height: 44px;
  }
}

#bm-option {
  margin-top: 0.8em;
}

#bm-submit-panel {
  display: flex;
  gap: 0.1rem;
  margin-top: 0.8em;

  .interval-input {
    flex: 0 0 5.5em;
    min-width: 0;
  }

  .reason-input {
    flex: 1;
    min-width: 0;
    max-width: unset;
  }
}
</style>
