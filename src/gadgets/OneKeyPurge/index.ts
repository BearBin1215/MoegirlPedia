import { defineAction, defineActionWithToken } from 'types-mediawiki-params/define';
import type { ApiEditResponse, ApiPurgeResponse } from 'types-mediawiki-response';
import Snake from '@/components/Snake';
import { linkList, includeList, categoryMembers } from '@/utils/api';
import { getPurgeResults, request, runBatches } from './requests';
import './index.css';

$(() => (async () => {
  if (
    mw.config.get('wgNamespaceNumber') < 0 &&
    mw.config.get('wgRelevantPageName') === mw.config.get('wgPageName')
  ) {
    return;
  }
  await mw.loader.using([
    'mediawiki.api',
    'mediawiki.user',
    'mediawiki.notification',
    'mediawiki.util',
    'oojs-ui',
  ]);
  const api = new mw.Api();
  let noratelimit = false;
  try {
    noratelimit = (await mw.user.getRights()).includes('noratelimit');
  } catch (_error) {
    mw.notify('获取用户权限失败，将使用普通用户的请求间隔。', { type: 'warn' });
  }
  const PAGENAME = mw.config.get('wgNamespaceNumber') === -1
    ? mw.config.get('wgRelevantPageName')
    : mw.config.get('wgPageName');

  class OKPWindow extends OO.ui.Dialog {
    /** 操作失败的页面 */
    failList: string[] = [];

    /** 代码产生意外变化的页面 */
    changeList: string[] = [];

    /** 进度条 */
    progressBar = new Snake();

    /** 是否继续发送新请求；终止后仍需等待已发请求 */
    running = false;

    /** 整轮任务锁，包含获取列表和等待在途请求的阶段 */
    active = false;

    /** 本轮操作类型，在执行期间保持不变 */
    operation: 'purge' | 'nulledit' = 'purge';

    /** 顶部按钮和标题 */
    $header = $('<header class="okp-header"></header>');
    $body!: JQuery<HTMLElement>;
    closeButton!: OO.ui.ButtonWidget;
    stopButton!: OO.ui.ButtonWidget;
    actionButton!: OO.ui.ButtonWidget;
    typeSelectInput!: OO.ui.CheckboxMultiselectInputWidget;
    optionRadioSelect!: OO.ui.RadioSelectWidget;

    static static = {
      ...super.static,
      tagName: 'div',
      name: 'one-key-purge',
    };

    initialize() {
      super.initialize();

      // 主体选择区
      const panelLayout = new OO.ui.PanelLayout({
        scrollable: false,
        expanded: false,
        padded: true,
      });

      this.closeButton = new OO.ui.ButtonWidget({
        label: '取消',
        flags: [
          'destructive',
        ],
      });

      this.stopButton = new OO.ui.ButtonWidget({
        label: '终止',
        flags: [
          'primary',
          'destructive',
        ],
      });
      this.stopButton.$element.hide();

      this.actionButton = new OO.ui.ButtonWidget({
        label: '执行',
        flags: [
          'primary',
          'progressive',
        ],
      });

      // 选择要获取的页面类型，可都选
      this.typeSelectInput = new OO.ui.CheckboxMultiselectInputWidget({
        options: [
          { data: 'link', label: '链接' },
          { data: 'include', label: '嵌入' },
          ...(mw.config.get('wgNamespaceNumber') === 14 ? [{ data: 'category', label: '分类成员' }] : []),
        ],
      });
      const typeFiled = new OO.ui.FieldLayout(this.typeSelectInput, {
        label: '页面类型',
      });

      // 帮助
      const helpButton = new OO.ui.ButtonWidget({
        label: '帮助',
        icon: 'help',
      });

      // 选择要进行的操作，单选
      const purgeOption = new OO.ui.RadioOptionWidget({ data: 'purge', label: '清除缓存（Purge）' });
      const nullEditOption = new OO.ui.RadioOptionWidget({ data: 'nulledit', label: '零编辑（Null Edit）' });
      this.optionRadioSelect = new OO.ui.RadioSelectWidget({
        items: [
          purgeOption,
          nullEditOption,
        ],
      });
      this.optionRadioSelect.selectItem(purgeOption);
      const optionFiled = new OO.ui.FieldLayout(this.optionRadioSelect, {
        label: '操作类型',
      });

      // 根据用户权限提示
      const noteText = noratelimit ?
        '<b>提醒</b>：在被大量嵌入/链入的页面此工具将会向服务器发送<b>大量请求</b>，请慎重使用！'
        :
        '<b>提醒</b>：您未持有<code>noratelimit</code>权限，清除缓存和零编辑的速率将被分别限制为<u>30次/min</u>和<u>10次/min</u>，请耐心等待。';

      /** 添加事件 */
      this.closeButton.on('click', this.close.bind(this));

      this.stopButton.on('click', () => {
        this.stopButton.setDisabled(true);
        this.running = false;
      });

      helpButton.on('click', () => {
        OO.ui.alert($('<ul id="one-key-purge-help"></ul>').append(
          '<li><b>清除缓存</b>：通常在需要刷新页面内容时使用，例如模板编辑后刷新嵌入了此模板的页面。</li>',
          $('<li>').append(
            $('<b>').text('零编辑'),
            '：通常在需要刷新',
            $('<a>').attr('href', mw.util.getUrl(`Special:WhatLinksHere/${PAGENAME}`)).text('链入/嵌入页面列表'),
            '时使用，例如页面移动后清理链入。',
          ),
        ), {
          title: '帮助',
          size: 'medium',
        });
      });

      this.actionButton.on('click', this.action.bind(this));

      /** 将元素添加到窗口 */
      this.$body.append(
        this.$header.append(
          $('<div class="okp-button okp-cancel-button"/>').append(
            this.closeButton.$element,
            this.stopButton.$element,
          ),
          $('<div class="okp-header-text">批量清除页面缓存</div>'),
          $('<div class="okp-button okp-action-button"/>').append(
            this.actionButton.$element,
          ),
        ),
        panelLayout.$element.append(
          `<div class="okp-note">${noteText}</div>`,
          typeFiled.$element,
          optionFiled.$element,
          this.progressBar.element,
        ),
        $('<footer class="okp-footer">').append(
          $('<div class="okp-button okp-help-button"/>').append(
            helpButton.$element,
          ),
        ),
      );
      return this;
    }

    /** 根据本轮选项获取完整页面列表；任一来源失败时中止本轮。 */
    async getList(types: string[]) {
      const pageList: string[] = [];
      if (types.includes('link')) {
        const result = await linkList(PAGENAME);
        if (result.length > 0) {
          mw.notify(`获取链接到【${PAGENAME}】的页面列表成功。`);
        } else {
          mw.notify(`没有页面链接到【${PAGENAME}】。`);
        }
        pageList.push(...result);
      }
      if (types.includes('include')) {
        const result = await includeList(PAGENAME);
        if (result.length > 0) {
          mw.notify(`获取嵌入【${PAGENAME}】的页面列表成功。`);
        } else {
          mw.notify(`没有页面嵌入【${PAGENAME}】。`);
        }
        pageList.push(...result);
      }
      if (types.includes('category')) {
        const result = await categoryMembers(PAGENAME, ['page']);
        if (result.length > 0) {
          mw.notify(`获取【${PAGENAME}】的分类成员成功。`);
        } else {
          mw.notify(`【${PAGENAME}】内没有成员。`);
        }
        pageList.push(...result);
      }
      return [...new Set(pageList)];
    }

    /**
     * 根据输入的标题和操作情况，更改进度条样式来显示进度
     * @param title 页面标题
     * @param result 操作结果（success/warn/fail）
     * @param err （可选）错误/警告消息
     */
    progressChange(title: string, result: 'success' | 'warn' | 'fail', err = '') {
      const optionText = this.operation === 'nulledit' ? '零编辑' : '清除缓存';
      this.progressBar.crawl(title, result);
      switch (result) {
        case 'warn': // 成功但出现意外，目前仅用于编辑产生意外的源代码变动
          this.changeList.push(title);
          break;
        case 'fail': // 失败
          this.failList.push(title);
          mw.notify(`页面【${title}】${optionText}失败${err ? `：${err}` : ''}。`, { type: 'warn' });
          break;
      }
    }

    /** 零编辑：保持逐页发送的间隔，全部已发请求结算后返回。 */
    async nullEdit(titles: string[]) {
      await runBatches(titles, 1, noratelimit ? 1000 : 6000, () => this.running, async ([title]) => {
        this.progressBar.crawl(title, 'ongoing');
        try {
          const data = await request<ApiEditResponse>(api.postWithToken('csrf', defineActionWithToken({
            format: 'json',
            formatversion: '2',
            errorformat: 'plaintext',
            action: 'edit',
            appendtext: '',
            watchlist: 'nochange',
            nocreate: true,
            title,
          })));
          if (data.edit?.result === 'Success') {
            this.progressChange(title, data.edit.nochange === true ? 'success' : 'warn');
          } else {
            this.progressChange(title, 'fail', data.edit?.info || data.edit?.code || '接口未确认编辑成功');
          }
        } catch (error) {
          this.progressChange(title, 'fail', error instanceof Error ? error.message : String(error));
        }
      });
    }

    /**
     * 清除缓存（action=purge）
     * @param pageList 页面列表
     */
    async purge(pageList: string[]) {
      await runBatches(pageList, 5, noratelimit ? 1000 : 2000, () => this.running, async (pages) => {
        for (const title of pages) {
          this.progressBar.crawl(title, 'ongoing');
        }
        try {
          const data = await request<ApiPurgeResponse>(api.post(defineAction({
            format: 'json',
            formatversion: '2',
            errorformat: 'plaintext',
            action: 'purge',
            titles: pages,
            forcelinkupdate: true,
          }), { timeout: 60000 }));
          for (const { title, error } of getPurgeResults(pages, data)) {
            this.progressChange(title, error ? 'fail' : 'success', error);
          }
        } catch (error) {
          for (const title of pages) {
            this.progressChange(title, 'fail', error instanceof Error ? error.message : String(error));
          }
        }
      });
    }

    /** 锁定本轮参数，等待已发请求结算后汇总，并在所有退出路径恢复界面。 */
    async action() {
      if (this.active) {
        return;
      }
      const types = [...this.typeSelectInput.getValue()];
      if (types.length === 0) {
        mw.notify('请选择页面类型。');
        return;
      }
      const selected = this.optionRadioSelect.findSelectedItem() as OO.ui.OptionWidget;
      this.operation = selected?.getData() === 'nulledit' ? 'nulledit' : 'purge';
      this.progressBar.clear();
      this.failList = [];
      this.changeList = [];
      this.running = true;
      this.active = true;

      // 元素控制
      this.$header.addClass('oo-ui-pendingElement-pending');
      this.actionButton.setDisabled(true);
      this.typeSelectInput.setDisabled(true);
      this.optionRadioSelect.setDisabled(true);
      this.stopButton.setDisabled(false);
      this.closeButton.$element.hide();
      this.stopButton.$element.show();

      try {
        const pageList = await this.getList(types);
        if (!this.running) {
          return;
        }

        if (pageList.length > 0) {
          mw.notify(`共${pageList.length}个页面，开始执行${this.operation === 'nulledit' ? '零编辑' : '清除缓存'}……`);
        }
        // 添加进度条格子
        for (const item of pageList) {
          this.progressBar.addScale(item);
        }
        this.updateSize();

        // 执行操作
        if (this.operation === 'nulledit') {
          await this.nullEdit(pageList);
        } else {
          await this.purge(pageList);
        }

        const $summary = $('<div>');
        if (this.changeList.length > 0) {
          $summary.append($('<p>').text(`${this.changeList.join('、')}：以上页面被意外更改，请手动撤回或回退。`));
        }
        if (this.failList.length > 0) {
          $summary.append($('<p>').text(`${this.failList.join('、')}：以上页面操作失败或未完整完成，请根据错误提示检查；网络超时时服务器仍可能已经执行。`));
        }
        if (this.failList.length > 0 || this.changeList.length > 0) {
          OO.ui.alert($summary, { title: this.changeList.length > 0 ? '警告' : '提示', size: 'medium' });
        }
      } catch (error) {
        mw.notify(`本轮操作中止：${error instanceof Error ? error.message : String(error)}。`, { type: 'error' });
      } finally {
        this.running = false;
        this.active = false;
        this.$header.removeClass('oo-ui-pendingElement-pending');
        this.actionButton.setDisabled(false);
        this.typeSelectInput.setDisabled(false);
        this.optionRadioSelect.setDisabled(false);
        this.closeButton.$element.show();
        this.stopButton.$element.hide();
      }
    }
  }

  // 将窗口添加至body
  const $body = $(document.body);
  const windowManager = new OO.ui.WindowManager({
    id: 'one-key-purge',
  });
  $body.append(windowManager.$element);
  const OKPDialog = new OKPWindow({
    size: 'large',
  });
  windowManager.addWindows([OKPDialog]);

  // 添加入口
  $(mw.util.addPortletLink('p-cactions', 'javascript:void(0)', '批量清除缓存', 'ca-okp')!).on('click', () => {
    $('#mw-notification-area').appendTo('body'); // 使提醒在窗口上层
    windowManager.openWindow(OKPDialog);
    $body.css('overflow', 'auto');
  });
})());
