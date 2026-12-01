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

function postBridgeReply(action, requestId, payload) {
  try {
    window.postMessage(
      {
        action,
        requestId: requestId || null,
        ...payload
      },
      window.location.origin
    );
  } catch (e) {}
}

function postBridgeAck(requestId, payload) {
  postBridgeReply('OPEN_BACKGROUND_TAB_ACK', requestId, payload);
}

// 接收 background 推送的实时扩展事件（详情同步完成 / 风控熔断 / 后台定时状态变化），转发给看板页面
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((request) => {
    if (request && request.action === 'DASHBOARD_EXT_EVENT') {
      try {
        window.postMessage(
          {
            action: 'JOB_SCRAPER_EVENT',
            eventType: request.eventType,
            payload: request.payload || {}
          },
          window.location.origin
        );
      } catch (e) {}
    }
  });
}

const AUTO_CYCLE_ACTIONS = new Set([
  'AUTO_CYCLE_GET_STATE',
  'AUTO_CYCLE_UPDATE_CONFIG',
  'AUTO_CYCLE_RESUME_PLATFORM',
  'AUTO_CYCLE_RUN_NOW'
]);

window.addEventListener('message', (event) => {
  // 仅接受来自当前页面同源的消息
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (!event.data || typeof event.data !== 'object') return;

  if (event.data.action === 'JOB_SCRAPER_PING') {
    window.postMessage(
      { action: 'JOB_SCRAPER_PONG', requestId: event.data.requestId || null },
      window.location.origin
    );
    return;
  }

  if (AUTO_CYCLE_ACTIONS.has(event.data.action)) {
    const requestId = event.data.requestId || null;
    try {
      chrome.runtime.sendMessage(
        {
          action: event.data.action,
          payload: event.data.payload || {}
        },
        (resp) => {
          const runtimeErr = chrome.runtime && chrome.runtime.lastError;
          if (runtimeErr) {
            postBridgeReply('AUTO_CYCLE_BRIDGE_ACK', requestId, {
              success: false,
              error: runtimeErr.message || '扩展通信失败'
            });
            return;
          }
          postBridgeReply('AUTO_CYCLE_BRIDGE_ACK', requestId, resp || { success: false, error: '无响应' });
        }
      );
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      postBridgeReply('AUTO_CYCLE_BRIDGE_ACK', requestId, {
        success: false,
        invalidated: msg.includes('Extension context invalidated'),
        error: msg
      });
    }
    return;
  }

  if (event.data.action === 'OPEN_BACKGROUND_TAB') {
    const requestId = event.data.requestId || null;
    if (!isAllowedJobUrl(event.data.url)) {
      console.warn('[JobScraper] 拦截非法后台打开请求:', event.data.url);
      postBridgeAck(requestId, { success: false, error: '非法或不支持的招聘平台链接' });
      return;
    }
    try {
      chrome.runtime.sendMessage(
        {
          action: 'BOSS_OPEN_TAB',
          url: event.data.url,
          closeDelay: event.data.closeDelay
        },
        (resp) => {
          const runtimeErr = chrome.runtime && chrome.runtime.lastError;
          if (runtimeErr) {
            console.error('[JobScraper] 后台打开标签页失败:', runtimeErr.message);
            postBridgeAck(requestId, {
              success: false,
              error: runtimeErr.message || '扩展通信失败'
            });
            return;
          }
          if (resp && resp.success) {
            postBridgeAck(requestId, { success: true, tabId: resp.tabId || null });
          } else {
            postBridgeAck(requestId, {
              success: false,
              error: (resp && resp.error) || '扩展未能创建后台标签页'
            });
          }
        }
      );
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.error('[JobScraper] 发送消息到 background 失败:', msg);
      postBridgeAck(requestId, {
        success: false,
        invalidated: msg.includes('Extension context invalidated'),
        error: msg
      });
    }
  }
});
