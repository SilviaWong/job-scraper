(function() {
    'use strict';

    if (window !== window.parent) return; // 不在 iframe 中运行

    // 保护原生函数 toString 指纹，保持与 boss/51job 拦截器一致的隐蔽性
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

    function postToIsolated(payload) {
        try {
            window.postMessage(payload, window.location.origin);
        } catch (e) {}
    }

    function handleInterceptedJson(urlStr, json) {
        try {
            if (!json || typeof json !== 'object') return;

            // 1. 职位详情接口（支持 position-detail-new, position-detailv3, position-detail 以及返回结构特征判断）
            const isDetailUrl = urlStr.includes('position-detail') || urlStr.includes('position/detail') || urlStr.includes('jobdetail');
            const hasDetailData = !!(json?.data?.detailedPosition || json?.detailedPosition || json?.jobDetail?.detailedPosition || (json?.data && json.data.detailedCompany && json.data.detailedPosition));
            if (isDetailUrl || hasDetailData) {
                postToIsolated({ type: 'ZHILIAN_JOB_DETAIL', url: urlStr, data: json });
                return;
            }

            // 2. 职位列表接口
            const isListUrl = urlStr.includes('search/positions') || urlStr.includes('search/joblist') || urlStr.includes('position/recommend-tag') || urlStr.includes('position/list');
            const hasListData = !!(Array.isArray(json?.data?.list) || Array.isArray(json?.data?.data?.list) || Array.isArray(json?.positionList) || Array.isArray(json?.data?.positionList));
            if (isListUrl || hasListData) {
                postToIsolated({ type: 'ZHILIAN_JOB_LIST', url: urlStr, data: json });
                return;
            }
        } catch (e) {}
    }

    const originalFetch = window.fetch;
    if (typeof originalFetch === 'function') {
        const hookedFetch = async function(...args) {
            const response = await originalFetch.apply(this, args);
            try {
                const urlStr = String(args[0] instanceof Request ? args[0].url : args[0]);
                response.clone().text().then(text => {
                    try {
                        handleInterceptedJson(urlStr, JSON.parse(text));
                    } catch (e) {}
                }).catch(() => {});
            } catch (e) {}
            return response;
        };
        window.fetch = maskAsNative(hookedFetch, originalFetch);
    }

    // 使用 WeakMap 存储 XHR URL，避免污染原生实例属性
    const xhrUrlMap = new WeakMap();
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    const hookedOpen = function(method, url, ...args) {
        try {
            xhrUrlMap.set(this, String(url || ''));
        } catch (e) {}
        return origOpen.apply(this, [method, url, ...args]);
    };

    const hookedSend = function(...args) {
        try {
            this.addEventListener('load', function() {
                try {
                    if (this.responseType === '' || this.responseType === 'text' || this.responseType === 'json') {
                        const text = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                        if (!text) return;
                        const urlStr = xhrUrlMap.get(this) || this.responseURL || '';
                        handleInterceptedJson(urlStr, JSON.parse(text));
                    }
                } catch (e) {}
            });
        } catch (e) {}
        return origSend.apply(this, args);
    };

    XMLHttpRequest.prototype.open = maskAsNative(hookedOpen, origOpen);
    XMLHttpRequest.prototype.send = maskAsNative(hookedSend, origSend);
})();
