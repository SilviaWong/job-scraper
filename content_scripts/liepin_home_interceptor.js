(function() {
    'use strict';

    const BRIDGE_EVENT_NAME = '__liepin_home_bridge__';
    const TARGET_API_REGEX = /home-recommend-job-new|api-batch\/parallel/i;

    // 1. 原生函数 toString 指纹伪装，防止反爬脚本探测 Hook
    const nativeToString = Function.prototype.toString;
    const spoofedFns = new WeakMap();

    function maskAsNative(fn, nativeFn) {
        try {
            spoofedFns.set(fn, nativeToString.call(nativeFn));
        } catch (e) {}
        return fn;
    }

    try {
        const customToString = function toString() {
            if (spoofedFns.has(this)) {
                return spoofedFns.get(this);
            }
            return nativeToString.apply(this, arguments);
        };
        maskAsNative(customToString, nativeToString);
        Function.prototype.toString = customToString;
    } catch (e) {}

    // 2. 缓存已拦截的首页推荐职位，防止 document_start 早于 document_end 注入导致首屏 40 条数据丢失
    const cachedJobMap = new Map();

    function extractJobId(item) {
        if (!item || !item.job) return '';
        if (item.job.jobId != null) return String(item.job.jobId);
        if (item.job.link) {
            const m = String(item.job.link).match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
            if (m && m[1]) return m[1];
        }
        return '';
    }

    function emitToIsolated(payload) {
        try {
            window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, { detail: JSON.stringify(payload) }));
        } catch (e) {}
    }

    function shouldInterceptUrl(urlStr) {
        return typeof urlStr === 'string' && TARGET_API_REGEX.test(urlStr);
    }

    // 3. 拦截首页推荐列表 JSON
    function handleInterceptedJson(url, json) {
        let jobs = [];
        try {
            const urlStr = String(url || '');
            if ((urlStr.includes('api-batch/parallel') || urlStr.includes('home-recommend-job-new')) && json && json.data) {
                if (Array.isArray(json.data)) {
                    jobs = json.data;
                } else if (json.data.data && Array.isArray(json.data.data)) {
                    jobs = json.data.data;
                } else if (json.data['com.liepin.csearch.home-recommend-job-new']) {
                    const nested = json.data['com.liepin.csearch.home-recommend-job-new'];
                    if (nested && nested.data && Array.isArray(nested.data.data)) {
                        jobs = nested.data.data;
                    }
                }
            }
        } catch (e) {}

        if (jobs.length > 0) {
            jobs.forEach(item => {
                const jid = extractJobId(item);
                if (jid) cachedJobMap.set(jid, item);
            });

            if (window !== window.parent) {
                try {
                    window.parent.postMessage({ type: 'LIEPIN_LIST_DATA', data: jobs }, '*');
                } catch (e) {}
            } else {
                emitToIsolated({ type: 'LIEPIN_LIST_DATA', data: jobs });
            }
            console.log('✅ [猎聘首页拦截器] 成功截获职位列表数据!', jobs.length, '条');
        }
    }

    // 响应隔离层主动拉取首屏缓存
    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (data && data.type === 'LIEPIN_HOME_REQUEST_API_CACHE') {
                emitToIsolated({
                    type: 'LIEPIN_HOME_API_CACHE_RETURNED',
                    data: Array.from(cachedJobMap.values())
                });
            }
        } catch (e) {}
    });

    // 4. 无痕拦截 Fetch（仅对目标推荐接口 clone 并解析）
    const originalFetch = window.fetch;
    if (typeof originalFetch === 'function') {
        const hookedFetch = async function(...args) {
            const response = await originalFetch.apply(this, args);
            try {
                const url = args[0] instanceof Request ? args[0].url : args[0];
                const urlStr = String(url || '');
                if (shouldInterceptUrl(urlStr)) {
                    response.clone().text().then(text => {
                        try { handleInterceptedJson(urlStr, JSON.parse(text)); } catch (e) {}
                    }).catch(() => {});
                }
            } catch (e) {}
            return response;
        };
        window.fetch = maskAsNative(hookedFetch, originalFetch);
    }

    // 5. 无痕拦截 XHR（使用 WeakMap 存储 URL，不在 XHR 实例挂载自定义属性）
    const xhrUrlMap = new WeakMap();
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const originalXHROpen = XMLHttpRequest.prototype.open;

    const hookedOpen = function(method, url, ...args) {
        try {
            xhrUrlMap.set(this, String(url || ''));
        } catch (e) {}
        return originalXHROpen.apply(this, [method, url, ...args]);
    };

    const hookedSend = function(...args) {
        try {
            this.addEventListener('load', () => {
                try {
                    const urlStr = xhrUrlMap.get(this) || this.responseURL || '';
                    if (!shouldInterceptUrl(urlStr)) return;
                    if (this.responseType === '' || this.responseType === 'text' || this.responseType === 'json') {
                        const responseText = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                        if (responseText) {
                            handleInterceptedJson(urlStr, JSON.parse(responseText));
                        }
                    }
                } catch (e) {}
            });
        } catch (e) {}
        return originalXHRSend.apply(this, args);
    };

    XMLHttpRequest.prototype.open = maskAsNative(hookedOpen, originalXHROpen);
    XMLHttpRequest.prototype.send = maskAsNative(hookedSend, originalXHRSend);
})();
