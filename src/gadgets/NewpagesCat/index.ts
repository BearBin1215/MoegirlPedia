import '@/styles/theme';
import './index.css';

$(() => {
  if (mw.config.get('wgCanonicalSpecialPageName') !== 'Newpages') {
    return;
  }
  void mw.loader.using(['vue', '@wikimedia/codex', 'mediawiki.api', 'mediawiki.Title', 'mediawiki.util']).then(async (require) => {
    if (document.getElementById('new-page-in-cat')) {
      return;
    }
    window.Codex = require('@wikimedia/codex');
    // 站点提供 Vue 和 Codex；加载依赖后再求值组件，避免把框架打进产物。
    const { "default": App } = await import('./App.vue');
    const container = document.createElement('div');
    container.id = 'new-page-in-cat';
    const anchor = document.querySelector('.mw-htmlform-ooui-wrapper') ?? document.querySelector('form.mw-htmlform');
    if (anchor) {
      anchor.after(container);
    } else {
      document.getElementById('mw-content-text')?.prepend(container);
    }
    Vue.createApp(App).mount(container);
  });
});
