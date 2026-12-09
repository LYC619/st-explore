// 首屏主题脚本：同步执行，在样式表和应用包加载前设置主题，避免闪屏。
// 从 index.html 内联脚本迁出，使主窗口 CSP 可锁死 script-src（不允许 'unsafe-inline'）。
(() => {
  const themes = ['cocoa', 'ink', 'midnight', 'cream'];
  let theme = 'cocoa';
  try {
    const saved = localStorage.getItem('ste-theme');
    if (saved && themes.includes(saved)) theme = saved;
  } catch {
    // 首屏脚本不能阻塞应用启动，异常时使用默认深色主题。
  }
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.classList.toggle('dark', theme !== 'cream');
  root.style.colorScheme = theme === 'cream' ? 'light' : 'dark';

  // 可选网页字体：代替原先的内联 onload="this.media='all'"（CSP 会拦截内联事件）。
  const enableFonts = () => {
    const link = document.getElementById('ste-web-fonts');
    if (!link) return;
    if (link.sheet) { link.media = 'all'; return; }
    link.addEventListener('load', () => { link.media = 'all'; }, { once: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enableFonts, { once: true });
  else enableFonts();
})();
