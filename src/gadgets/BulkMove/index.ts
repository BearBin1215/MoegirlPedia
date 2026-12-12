/**
 * @description 批量移动页面（Vue + Codex）
 */
import './index.css';

$(() => {
  // 非目标页时添加工具入口链接
  if (mw.config.get('wgTitle') !== 'BulkMove' || mw.config.get('wgNamespaceNumber') !== -1) {
    void mw.loader.using(['mediawiki.util']).then(() => {
      mw.util.addPortletLink('p-tb', '/Special:BulkMove', '批量移动', 't-bulkmove');
    });
    return;
  }

  void mw.loader.using(['vue', '@wikimedia/codex', 'mediawiki.api', 'mediawiki.user']).then((require) => {
    // Codex组件运行时由window.Codex提供（rspack externals），与BatchSend相同的模式
    window.Codex = require('@wikimedia/codex');

    // 假Special页处理（作用于Vue挂载根之外的元素）
    mw.config.set('wgCanonicalSpecialPageName', 'BulkMove');
    document.title = '批量移动 - 萌娘百科_万物皆可萌的百科全书';
    document.querySelector('.mw-invalidspecialpage')?.classList.remove('mw-invalidspecialpage');
    document.getElementById('firstHeading')!.innerHTML = '批量移动页面<div>By BearBin</div>';
    document.getElementById('contentSub')?.remove();

    // 用异步形式引入，否则在声明组件的时候找不到vue就会报错
    import('./App.vue').then(({ 'default': App }) => {
      Vue.createApp(App).mount('#mw-content-text');
    });
  });
});
