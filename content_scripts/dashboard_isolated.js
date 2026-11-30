const ALLOWED_JOB_HOST_SUFFIXES = ['zhipin.com', '51job.com', 'liepin.com', 'zhaopin.com'];

function isAllowedJobUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_JOB_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
  } catch (e) {
    return false;
  }
}

window.addEventListener('message', (event) => {
  // 仅接受来自当前页面同源的消息
  if (event.source !== window || event.origin !== window.location.origin) return;

  if (event.data && event.data.action === 'OPEN_BACKGROUND_TAB') {
    if (!isAllowedJobUrl(event.data.url)) {
      console.warn('[JobScraper] 拦截非法后台打开请求:', event.data.url);
      return;
    }
    try {
      chrome.runtime.sendMessage({
        action: 'BOSS_OPEN_TAB',
        url: event.data.url,
        closeDelay: event.data.closeDelay
      });
    } catch (e) {
      console.error('Failed to send message to background script', e);
    }
  }
});
