/**
 * 统一本地后端 API 代理桥接层 (API Proxy Bridge)
 * 所有 Content Script 与 Options 页面通过 background Service Worker 代理请求 JobPilot 后端，
 * 避免 HTTPS 招聘站点直连 http://localhost 触发 CORS / Private Network Access (PNA) 拦截，
 * 并支持在 chrome.storage.local 中通过 jobpilot_api_base 动态配置后端地址。
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.JobPilotApi = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function apiFetch(path, options = {}) {
        const cleanPath = String(path || '');
        const method = (options.method || 'GET').toUpperCase();
        const headers = options.headers || {};
        const body = options.body !== undefined ? options.body : undefined;

        return new Promise((resolve, reject) => {
            if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
                return reject(new Error('chrome.runtime.sendMessage 不可用'));
            }
            chrome.runtime.sendMessage(
                {
                    action: 'API_PROXY_FETCH',
                    path: cleanPath,
                    method,
                    headers,
                    body
                },
                (res) => {
                    if (chrome.runtime.lastError) {
                        return reject(new Error(chrome.runtime.lastError.message));
                    }
                    if (!res || res.networkError) {
                        return reject(new Error((res && res.error) || '本地后端连接失败'));
                    }
                    resolve({
                        ok: Boolean(res.ok),
                        status: res.status || 0,
                        statusText: res.statusText || '',
                        async text() {
                            return typeof res.text === 'string' ? res.text : '';
                        },
                        async json() {
                            if (res.json !== undefined) return res.json;
                            return JSON.parse(res.text || 'null');
                        }
                    });
                }
            );
        });
    }

    return {
        fetch: apiFetch
    };
});
