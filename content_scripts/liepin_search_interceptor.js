(function() {
    'use strict';

    const BRIDGE_EVENT_NAME = '__liepin_search_bridge__';
    const TARGET_API_REGEX = /com\.liepin\.csearch\.home-recommend-job(?:$|\?)|com\.liepin\.searchfront4c\.pc-search-job(?:$|\?)|com\.liepin\.job\.cpc\.search-job-detail-card(?:$|\?)/i;

    // 1. 原生函数 toString 指纹伪装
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

    // 2. 缓存首屏列表与详情卡片数据，防止 document_start 早于 document_end 导致首屏数据丢失
    const cachedListMap = new Map();
    const cachedDetailMap = new Map();
    let cachedHasNextPage = null;

    function extractListJobId(item) {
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

    // 3. 解析搜索列表 JSON（兼容新版 home-recommend-job 与旧版 pc-search-job）与右侧详情卡 JSON
    function handleInterceptedJson(url, json) {
        if (!json || typeof json !== 'object') return;
        const urlStr = String(url || '');

        try {
            // 新版搜索页列表接口: com.liepin.csearch.home-recommend-job
            if (urlStr.includes('com.liepin.csearch.home-recommend-job') && json.data && Array.isArray(json.data.data)) {
                const jobs = json.data.data;
                if (json.data.hasNextPage !== undefined) {
                    cachedHasNextPage = json.data.hasNextPage;
                }
                jobs.forEach(item => {
                    const jid = extractListJobId(item);
                    if (jid) cachedListMap.set(jid, item);
                });
                if (jobs.length > 0) {
                    emitToIsolated({
                        type: 'LIEPIN_LIST_DATA',
                        mode: 'split',
                        hasNextPage: json.data.hasNextPage,
                        data: jobs
                    });
                    console.log('✅ [猎聘搜索页拦截器] 截获新版列表数据:', jobs.length, '条');
                }
                return;
            }

            // 旧版搜索页列表接口: com.liepin.searchfront4c.pc-search-job
            if (urlStr.includes('com.liepin.searchfront4c.pc-search-job') && json.data && json.data.data && Array.isArray(json.data.data.jobCardList)) {
                const jobs = json.data.data.jobCardList;
                jobs.forEach(item => {
                    const jid = extractListJobId(item);
                    if (jid) cachedListMap.set(jid, item);
                });
                if (jobs.length > 0) {
                    emitToIsolated({
                        type: 'LIEPIN_LIST_DATA',
                        mode: 'legacy',
                        data: jobs
                    });
                    console.log('✅ [猎聘搜索页拦截器] 截获旧版列表数据:', jobs.length, '条');
                }
                return;
            }

            // 新版右侧详情卡接口: com.liepin.job.cpc.search-job-detail-card
            if (urlStr.includes('com.liepin.job.cpc.search-job-detail-card') && json.data && json.data.jobId != null) {
                const jobId = String(json.data.jobId);
                cachedDetailMap.set(jobId, json.data);
                emitToIsolated({
                    type: 'LIEPIN_SEARCH_DETAIL_CARD',
                    jobId: jobId,
                    data: json.data
                });
                return;
            }
        } catch (e) {
            console.error('[猎聘搜索页拦截器] 解析 JSON 错误:', e);
        }
    }

    // 响应隔离层主动拉取缓存
    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (data && data.type === 'LIEPIN_SEARCH_REQUEST_API_CACHE') {
                emitToIsolated({
                    type: 'LIEPIN_SEARCH_API_CACHE_RETURNED',
                    listData: Array.from(cachedListMap.values()),
                    detailCards: Array.from(cachedDetailMap.values()),
                    hasNextPage: cachedHasNextPage
                });
            }
        } catch (e) {}
    });

    // 4. 无痕拦截 Fetch（仅对目标接口 clone 并解析）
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

    // 5. 无痕拦截 XHR（使用 WeakMap 存储 URL）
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
