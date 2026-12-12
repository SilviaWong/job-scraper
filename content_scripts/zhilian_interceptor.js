(function() {
    'use strict';

    if (window !== window.parent) return; // 不在 iframe 中运行

    const BRIDGE_EVENT_NAME = '__zhilian_ext_bridge__';
    const TARGET_API_REGEX = /position-detail|position\/detail|jobdetail|search\/positions|search\/joblist|position\/recommend-tag|position\/list/i;
    const RISK_MSG_REGEX = /验证|滑块|安全校验|异常|频繁|封禁|captcha|verify/i;

    // 保护原生函数 toString 指纹，保持与 boss/51job/liepin 拦截器一致的隐蔽性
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

    // 缓存首屏列表与详情接口，防止 document_start 早于 document_end 导致首屏数据丢失
    const cachedListMap = new Map();
    const cachedDetailMap = new Map();

    function emitToIsolated(payload) {
        try {
            window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, { detail: JSON.stringify(payload) }));
        } catch (e) {}
    }

    function shouldInterceptUrl(urlStr) {
        return typeof urlStr === 'string' && TARGET_API_REGEX.test(urlStr);
    }

    function extractDetailJobId(json) {
        const jobInfo = json?.data || json || {};
        const pos = jobInfo.detailedPosition || jobInfo.position || jobInfo.jobDetail?.detailedPosition || jobInfo.jobDetail?.position || jobInfo.jobDetail || jobInfo;
        return String(pos?.number || pos?.positionNumber || pos?.base?.positionNumber || jobInfo?.number || jobInfo?.positionNumber || json?.number || '').trim();
    }

    function extractListJobId(job) {
        return String(job?.number || job?.jobId || job?.position?.base?.positionId || '').trim();
    }

    function handleInterceptedJson(urlStr, json) {
        try {
            if (!json || typeof json !== 'object') return;

            // 0. 风控/验证码响应检测（如 recommend-tag 返回 isVerification: 1）
            const isVerif = json?.data?.isVerification === 1 || json?.data?.data?.isVerification === 1;
            const statusDesc = String(json?.statusDescription || json?.message || '');
            if (isVerif || json?.code === 403 || json?.code === 429 || (json?.code && json.code !== 200 && json.code !== 0 && RISK_MSG_REGEX.test(statusDesc))) {
                emitToIsolated({
                    type: 'ZHILIAN_RISK_CONTROL',
                    url: urlStr,
                    message: statusDesc || '智联接口返回风控校验状态 (isVerification)'
                });
                return;
            }

            // 1. 职位详情接口（支持 position-detailv3, position-detail-new, position-detail）
            const isDetailUrl = urlStr.includes('position-detail') || urlStr.includes('position/detail') || urlStr.includes('jobdetail');
            const hasDetailData = !!(json?.data?.detailedPosition || json?.detailedPosition || json?.jobDetail?.detailedPosition || (json?.data && json.data.detailedCompany && json.data.detailedPosition));
            if (isDetailUrl || hasDetailData) {
                const detailId = extractDetailJobId(json);
                if (detailId) {
                    cachedDetailMap.set(detailId, json?.data || json);
                }
                emitToIsolated({ type: 'ZHILIAN_JOB_DETAIL', url: urlStr, jobId: detailId, data: json });
                return;
            }

            // 2. 职位列表接口
            const isListUrl = urlStr.includes('search/positions') || urlStr.includes('search/joblist') || urlStr.includes('position/recommend-tag') || urlStr.includes('position/list');
            const listArr = json?.data?.data?.list || json?.data?.list || json?.positionList || json?.data?.positionList;
            if (isListUrl || Array.isArray(listArr)) {
                if (Array.isArray(listArr)) {
                    listArr.forEach(item => {
                        const jid = extractListJobId(item);
                        if (jid) cachedListMap.set(jid, item);
                    });
                }
                emitToIsolated({ type: 'ZHILIAN_JOB_LIST', url: urlStr, data: json });
                return;
            }
        } catch (e) {}
    }

    // 响应隔离层主动拉取缓存
    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (data && data.type === 'ZHILIAN_REQUEST_API_CACHE') {
                emitToIsolated({
                    type: 'ZHILIAN_API_CACHE_RETURNED',
                    listJobs: Array.from(cachedListMap.values()),
                    detailJobs: Array.from(cachedDetailMap.entries())
                });
            }
        } catch (e) {}
    });

    const originalFetch = window.fetch;
    if (typeof originalFetch === 'function') {
        const hookedFetch = async function(...args) {
            const response = await originalFetch.apply(this, args);
            try {
                const urlStr = String(args[0] instanceof Request ? args[0].url : args[0] || '');
                if (shouldInterceptUrl(urlStr)) {
                    response.clone().text().then(text => {
                        try {
                            handleInterceptedJson(urlStr, JSON.parse(text));
                        } catch (e) {}
                    }).catch(() => {});
                }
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
                    const urlStr = xhrUrlMap.get(this) || this.responseURL || '';
                    if (!shouldInterceptUrl(urlStr)) return;
                    if (this.responseType === '' || this.responseType === 'text' || this.responseType === 'json') {
                        const text = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                        if (!text) return;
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
