// The host page cannot fetch. Navigate its existing sandboxed iframe directly
// to the plugin service; magpie.service supplies a proxy URL for Magpie Web.
//
// The bridge handshake and options call go through the magpie window. When
// that window is busy, restarting its plugin host, or answering slowly, the
// promises never settle and this guide page would wait forever. Give both a
// short budget, then open the service with the declared default port.
(async () => {
  const DEFAULT_PORT = 3491;
  const READY_BUDGET_MS = 1200;
  const OPTIONS_BUDGET_MS = 1500;
  let theme = '';
  let lang = String(globalThis.navigator?.language || 'en');
  let port = DEFAULT_PORT;
  let service = null;

  const bounded = (promise, ms) => {
    if (!promise || typeof promise.then !== 'function') return Promise.resolve(promise);
    return new Promise(resolve => {
      let done = false;
      let timer = null;
      const finish = value => {
        if (done) return;
        done = true;
        if (timer != null && typeof clearTimeout === 'function') clearTimeout(timer);
        resolve(value);
      };
      // A host that answers synchronously needs no timer; one without a timer
      // (a minimal bridge stub) still settles through the promise itself.
      timer = typeof setTimeout === 'function'
        ? setTimeout(() => finish(undefined), ms) : null;
      promise.then(finish, () => finish(undefined));
    });
  };

  const ready = await bounded(window.magpie?.ready, READY_BUDGET_MS);
  if (typeof ready?.dark === 'boolean') theme = ready.dark ? 'dark' : 'light';
  if (typeof ready?.lang === 'string' && ready.lang) lang = ready.lang;

  const chinese = /^zh(?:-|$)/i.test(lang);
  if (document.documentElement) document.documentElement.lang = chinese ? 'zh' : 'en';
  document.title = chinese ? 'Kimi Work 模型' : 'Kimi Work models';
  const heading = document.getElementById('heading');
  if (heading) heading.textContent = document.title;
  const message = document.getElementById('message');
  const retry = document.getElementById('retry');
  const open = document.getElementById('open');
  if (message) message.textContent = chinese ? '正在连接设置服务…' : 'Connecting to the settings service…';
  if (retry) retry.textContent = chinese ? '重试' : 'Retry';
  if (open) open.textContent = chinese ? '直接打开设置页' : 'Open the settings page';

  const options = await bounded(window.magpie?.options?.get?.(), OPTIONS_BUDGET_MS);
  const value = Number(options?.settingsPort);
  if (Number.isInteger(value) && value > 0 && value < 65536) port = value;

  try {
    // In the app's own window the bridge reports "" (no proxy): 127.0.0.1 is
    // this computer. An empty string must not become the page's own URL, or
    // the guide page navigates to itself forever.
    const value = window.magpie?.service;
    if (typeof value === 'string' && value.trim() !== '') {
      const url = new URL(value, location.href);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
          && url.href !== location.href) service = url;
    }
  } catch { /* An old host may not provide a service proxy. */ }
  if (!service) {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
    if (!local) {
      if (message) message.textContent = chinese
        ? '未获得设置服务地址。请在运行 Magpie 的桌面端打开，或使用支持插件服务代理的 Magpie Web。'
        : 'No settings service address is available. Open this page on the Magpie desktop, or use Magpie Web with plugin service proxy support.';
      return;
    }
    service = new URL(`http://127.0.0.1:${port}/`);
  }
  if (!service.pathname.endsWith('/')) service.pathname += '/';
  if (theme) service.searchParams.set('theme', theme);
  service.searchParams.set('lang', lang);
  // An opaque frame cannot use connect-src 'self'; the service validates this
  // concrete origin before including it in its response's connect-src policy.
  service.searchParams.set('uiOrigin', service.origin);
  if (open) {
    open.href = service.href;
    open.hidden = false;
  }
  let attempts = 0;
  const connect = () => {
    attempts += 1;
    // WebKit can leave this document alive when a navigation is refused.
    // Successful navigation destroys the document and its pending timer.
    setTimeout(() => {
      if (attempts < 3) connect();
      else {
        if (message) message.textContent = chinese
          ? '未能打开设置服务。请稍候，然后点击“重试”。'
          : 'The settings service could not be opened. Wait a moment, then select Retry.';
        if (retry) retry.hidden = false;
      }
    }, 3000);
    location.replace(service.href);
  };
  if (retry) {
    retry.addEventListener('click', () => {
      attempts = 0;
      retry.hidden = true;
      if (message) message.textContent = chinese ? '正在连接设置服务…' : 'Connecting to the settings service…';
      connect();
    });
  }
  connect();
})();
