(function () {
    'use strict';

    const BRIDGE_EVENT_NAME = '__51job_ext_bridge__';

    function decodeHtmlEntities(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;/gi, "'")
            .replace(/&mdash;/gi, '—')
            .replace(/&ldquo;/gi, '“')
            .replace(/&rdquo;/gi, '”');
    }

    function cleanStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join(' / ');
        return decodeHtmlEntities(String(str))
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .replace(/"/g, '""')
            .trim();
    }

    function cleanMultiLineStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join('\n');
        return decodeHtmlEntities(String(str))
            .replace(/\r\n/g, '\n')
            .replace(/"/g, '""')
            .trim();
    }

    function dedupeTagsCaseInsensitive(list) {
        const seen = new Set();
        const result = [];
        for (const item of list) {
            const cleaned = cleanStr(item);
            if (!cleaned) continue;
            const key = cleaned.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                result.push(cleaned);
            }
        }
        return result;
    }

    function normalizeCompanyNameForMatch(name) {
        return cleanStr(name).replace(/[·.()\uff08\uff09\s]/g, '').toLowerCase();
    }

    // ==========================================
    // 列表页 (Master) 与 详情页 (Detail) 判定
    // ==========================================
    const isMaster = window.self === window.top && window.location.href.includes('we.51job.com');
    const isCompanyPage = /\/co[a-zA-Z0-9_-]+\.html/i.test(window.location.href) || /\/all\/co/i.test(window.location.href);
    const isJobDetail = window.location.href.includes('jobs.51job.com') && /\/\d+\.html/i.test(window.location.href) && !isCompanyPage;

    // ==========================================
    // 详情页 (Detail) 独立单页抓取与新标签页拦截逻辑
    // ==========================================
    if (isJobDetail && !isMaster) {
        let interceptedDetailData = null;
        let interceptedCompanyData = null;
        let hasScrapedThisPage = false;
        let isScrapingInFlight = false;
        let hasSentDetailSynced = false;
        let hasMergedCompanyOnScrape = false;

        // 页面提示 Toast
        function showToast(msg) {
            const div = document.createElement('div');
            div.textContent = msg;
            div.style.cssText = `
                position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
                background: #ff6000; color: white; padding: 12px 24px;
                border-radius: 8px; z-index: 9999999; font-size: 15px; font-weight: bold; pointer-events: none;
                box-shadow: 0 4px 12px rgba(0,0,0,0.25); transition: opacity 0.5s;
            `;
            const container = document.body || document.documentElement;
            if (container) {
                container.appendChild(div);
                setTimeout(() => {
                    div.style.opacity = '0';
                    setTimeout(() => div.remove(), 500);
                }, 3000);
            }
        }

        function closeDetailTabSafely(delayMs) {
            const finalDelay = (delayMs && delayMs > 0) ? delayMs : (Math.floor(Math.random() * (6500 - 3800 + 1)) + 3800);
            setTimeout(() => {
                try { chrome.runtime.sendMessage({ action: '51JOB_CLOSE_TAB', isMaster: false }); } catch (e) {}
                try { chrome.runtime.sendMessage({ action: 'close_current_tab' }); } catch (e) {}
                try { window.close(); } catch (e) {}
            }, finalDelay);
        }

        // 详情页拟人浏览滚动：随机分段滚动 2~3 次（偶尔轻微回滚），避免“零交互秒关页”触发风控
        let hasStartedDetailScroll = false;
        function simulateDetailPageHumanReading() {
            if (hasStartedDetailScroll) return;
            hasStartedDetailScroll = true;

            const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
            const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

            (async () => {
                await sleep(randInt(600, 1200));
                const scrollCount = randInt(2, 3);
                for (let i = 0; i < scrollCount; i++) {
                    const maxScroll = Math.max(0, (document.documentElement.scrollHeight || document.body.scrollHeight) - window.innerHeight);
                    if (maxScroll <= 40) return;

                    if (i > 0 && window.scrollY > 180 && Math.random() < 0.15) {
                        window.scrollBy({ top: -randInt(90, 180), behavior: 'smooth' });
                    } else {
                        const remaining = maxScroll - window.scrollY;
                        if (remaining <= 20) return;
                        window.scrollBy({ top: Math.min(remaining, randInt(220, 460)), behavior: 'smooth' });
                    }

                    if (i < scrollCount - 1) {
                        await sleep(randInt(700, 1500));
                    }
                }
            })().catch(() => {});
        }

        // 轮询检查页面是否有“暂停招聘/已下线”或“安全验证”
        let checkCount = 0;
        const checkTimer = setInterval(() => {
            checkCount++;
            const bodyText = (document.body && document.body.innerText) || "";
            const isClosed = Boolean(
                document.querySelector('.errmsg') ||
                bodyText.includes("很抱歉，您选择的公司目前已经暂停招聘") ||
                bodyText.includes("很抱歉，您选择的职位目前已经暂停招聘") ||
                bodyText.includes("职位已停止招聘") ||
                bodyText.includes("职位已关闭") ||
                bodyText.includes("职位已下线") ||
                bodyText.includes("职位已过期") ||
                bodyText.includes("很抱歉，你所访问的页面不存在")
            );
            if (isClosed) {
                clearInterval(checkTimer);
                const match = window.location.href.match(/\/(\d+)\.html/);
                const jobId = match ? match[1] : null;
                console.log(`[51job Detail] 检测到职位/公司已暂停招聘或下线: ${jobId}`);

                chrome.runtime.sendMessage({
                    action: '51JOB_DATA_EXTRACTED',
                    data: { type: '51JOB_JOB_CLOSED', jobId: jobId }
                }).catch(() => {});

                if (jobId && typeof JobPilotApi !== 'undefined' && typeof JobPilotApi.fetch === 'function') {
                    JobPilotApi.fetch(`/api/jobs/${jobId}/status`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status: 'expired' })
                    }).catch(() => {});
                }

                // 检查是否应自动关闭标签页
                let storedDelay = null;
                try {
                    storedDelay = sessionStorage.getItem('__51job_ac_delay__');
                    if (storedDelay) sessionStorage.removeItem('__51job_ac_delay__');
                } catch (e) {}
                if (storedDelay || window.location.href.includes('auto_close=1')) {
                    closeDetailTabSafely(1000);
                } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                    try {
                        chrome.runtime.sendMessage({ action: 'check_51job_auto_close' }, (resp) => {
                            if (resp && resp.autoClose) closeDetailTabSafely(1000);
                        });
                    } catch (e) {}
                }
            } else if (bodyText.includes("Access Verification") || bodyText.includes("Please slide to complete the verification")) {
                clearInterval(checkTimer);
                const match = window.location.href.match(/\/(\d+)\.html/);
                const jobId = match ? match[1] : null;
                console.log(`[51job Detail] 检测到安全验证 (Access Verification)！: ${jobId}`);
                showToast("⚠️ 51job提示安全验证，请先在页面完成滑动验证");

                chrome.runtime.sendMessage({
                    action: '51JOB_DATA_EXTRACTED',
                    data: { type: '51JOB_CAPTCHA_DETECTED', jobId: jobId }
                }).catch(() => {});
            } else if (checkCount > 15) {
                clearInterval(checkTimer);
            }
        }, 500);

        function requestApiCache() {
            try {
                window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, { detail: JSON.stringify({ type: '51JOB_REQUEST_API_CACHE' }) }));
            } catch (e) {}
        }

        let detailScrapeTimer = null;
        function scheduleDetailScrapeAfterApi(delayMs = 900) {
            if (hasScrapedThisPage || isScrapingInFlight) return;
            if (detailScrapeTimer) clearTimeout(detailScrapeTimer);
            detailScrapeTimer = setTimeout(() => {
                detailScrapeTimer = null;
                if (hasScrapedThisPage || isScrapingInFlight) return;
                const isAutoTab = (window.self !== window.top);
                Promise.resolve(scrapeSinglePage(isAutoTab)).finally(() => {
                    schedule51JobAutoCloseIfNeeded();
                });
            }, delayMs);
        }

        function handleDetailMessagePayload(data) {
            if (!data) return;
            if (data.type === '51JOB_DETAIL_DATA') {
                interceptedDetailData = data.data;
                chrome.runtime.sendMessage({ action: '51JOB_DATA_EXTRACTED', data: data }).catch(() => {});

                if (data.error === "BLOCKED_BY_CAPTCHA") {
                    console.log("⚠️ [51job Detail] 遇到验证码或安全拦截，保留当前页面以便手动验证。");
                    try {
                        chrome.runtime.sendMessage({
                            action: 'JOB_DETAIL_RISK_ALERT',
                            payload: { platform: '51job', reason: '51job 详情页触发验证码/安全拦截', url: location.href }
                        }).catch(() => {});
                    } catch (e) {}
                    return;
                }

                // 等待 900ms 以便与紧随其后的 company-info 合并后一次性提取；若公司数据已就绪则 80ms 后立即提取
                scheduleDetailScrapeAfterApi(interceptedCompanyData ? 80 : 900);
            } else if (data.type === '51JOB_COMPANY_DATA') {
                interceptedCompanyData = data.data;
                chrome.runtime.sendMessage({ action: '51JOB_DATA_EXTRACTED', data: data }).catch(() => {});
                if (detailScrapeTimer && interceptedDetailData) {
                    scheduleDetailScrapeAfterApi(80);
                } else if (hasScrapedThisPage && !hasMergedCompanyOnScrape && !isScrapingInFlight) {
                    // 公司数据极端晚到（>900ms）时，仅静默补全公司信息，不重复触发主提取状态
                    scrapeSinglePage(true, { suppressSyncEvent: true });
                }
            } else if (data.type === '51JOB_API_CACHE_RETURNED') {
                if (data.detailData) interceptedDetailData = data.detailData;
                else if (data.data && data.data.detailJobInfo) interceptedDetailData = data.data;
                if (data.companyData) interceptedCompanyData = data.companyData;

                if (interceptedDetailData && !hasScrapedThisPage && !isScrapingInFlight && !detailScrapeTimer) {
                    scheduleDetailScrapeAfterApi(interceptedCompanyData ? 80 : 900);
                }
            }
        }

        // 先注册监听，再主动向拦截器请求缓存（CustomEvent 为同步派发，顺序反了会收不到缓存）
        window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
            try {
                const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
                handleDetailMessagePayload(data);
            } catch (e) {}
        });

        requestApiCache();

        // 监听 Popup 手动触发指令（异步等待结果并 return true）
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            if (request.action === '51job_scrape_single') {
                Promise.resolve(scrapeSinglePage(false))
                    .then((res) => sendResponse({ success: !!(res && res.serverSynced), result: res }))
                    .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
                return true;
            } else if (request.action === '51job_get_status') {
                sendResponse({ isRunning: false, status: '详情页就绪' });
            }
        });

        let hasScheduled51JobClose = false;
        function schedule51JobAutoCloseIfNeeded() {
            if (hasScheduled51JobClose) return;
            let storedDelay = null;
            try {
                storedDelay = sessionStorage.getItem('__51job_ac_delay__');
                if (storedDelay) sessionStorage.removeItem('__51job_ac_delay__');
            } catch (e) {}

            if (storedDelay) {
                hasScheduled51JobClose = true;
                simulateDetailPageHumanReading();
                closeDetailTabSafely(parseInt(storedDelay, 10));
            } else if (window.location.href.includes('auto_close=1')) {
                hasScheduled51JobClose = true;
                simulateDetailPageHumanReading();
                const match = window.location.href.match(/[?&]close_delay=(\d+)/);
                const closeDelay = match ? parseInt(match[1], 10) : (Math.floor(Math.random() * (6500 - 3800 + 1)) + 3800);
                closeDetailTabSafely(closeDelay);
            } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                try {
                    chrome.runtime.sendMessage({ action: 'check_51job_auto_close' }, (resp) => {
                        if (chrome.runtime.lastError) return;
                        if (resp && resp.autoClose) {
                            hasScheduled51JobClose = true;
                            simulateDetailPageHumanReading();
                            closeDetailTabSafely(resp.closeDelay);
                        } else if (window.self !== window.top) {
                            simulateDetailPageHumanReading();
                        }
                    });
                } catch (e) {}
            }
        }

        // === 独立职位详情提取函数 (API拦截优先 + DOM兜底 双保险) ===
        async function scrapeSinglePage(isSilent = false, options = {}) {
            const { suppressSyncEvent = false } = options;
            if (isScrapingInFlight) {
                return { serverSynced: false, isExpired: false, skipped: true };
            }
            isScrapingInFlight = true;
            try {
                const urlMatch = window.location.href.match(/\/(\d+)\.html/);
                const jobId = (interceptedDetailData && interceptedDetailData.detailJobInfo && interceptedDetailData.detailJobInfo.jobId)
                    || (urlMatch ? urlMatch[1] : null);

                if (!jobId) {
                    console.log('[51job Detail] 当前页面未能解析到纯数字 jobId，跳过抓取');
                    return;
                }

                const d = (interceptedDetailData && interceptedDetailData.detailJobInfo) || {};
                const hr = (interceptedDetailData && interceptedDetailData.jobHrInfo) || {};
                const co = (interceptedCompanyData && interceptedCompanyData.coinfo) || {};
                const lic = (interceptedCompanyData && interceptedCompanyData.license) || {};
                const sesame = (interceptedCompanyData && interceptedCompanyData.sesameLabelList) || [];

                // DOM 兜底辅助提取
                const domTitle = cleanStr(document.querySelector('.tHeader.tHjob .jTitle h1')?.innerText || document.querySelector('.jTitle h1')?.innerText || document.querySelector('h1[title]')?.getAttribute('title') || document.querySelector('h1')?.innerText);
                const domSalary = cleanStr(document.querySelector('.tHeader.tHjob .jTitle strong')?.innerText || document.querySelector('.jTitle strong')?.innerText);
                const domMsgSpan = document.querySelectorAll('.tHeader.tHjob .msg.ltype span');
                let domCity = '', domExp = '', domDegree = '';
                if (domMsgSpan.length >= 3) {
                    domCity = cleanStr(domMsgSpan[0].innerText);
                    domExp = cleanStr(domMsgSpan[1].innerText);
                    domDegree = cleanStr(domMsgSpan[2].innerText);
                } else {
                    const ltypeText = cleanStr(document.querySelector('.tHeader.tHjob .msg.ltype')?.innerText || '');
                    const parts = ltypeText.split(/[\s·|]+/).filter(Boolean);
                    if (parts.length >= 1) domCity = parts[0];
                    if (parts.length >= 2) domExp = parts[1];
                    if (parts.length >= 3) domDegree = parts[2];
                }
                const domDesc = cleanMultiLineStr(document.querySelector('.job_msg')?.innerText || document.querySelector('.bmsg.job_msg')?.innerText || document.querySelector('.job-detail')?.innerText);
                const domCompName = cleanStr(document.querySelector('a.com_name')?.innerText || document.querySelector('.com_name')?.innerText || document.querySelector('.cname')?.innerText);
                const domAddress = cleanStr(document.querySelector('.job-address')?.innerText || document.querySelector('.bmsg.inbox .bname')?.parentElement?.innerText || document.querySelector('.bmsg.inbox')?.innerText);
                const domTags = Array.from(document.querySelectorAll('.tBorderTop_box .bmsg .sp4, .job-keyword-list li, .t1 span')).map(el => cleanStr(el.innerText)).filter(Boolean).join(',');
                const domWelfare = Array.from(document.querySelectorAll('.tHeader.tHjob .t2 span, .job-tags span')).map(el => cleanStr(el.innerText)).filter(Boolean).join(',');

                const today = new Date();
                const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

                const detailHrLabels = Array.isArray(hr.hrLabels)
                    ? hr.hrLabels.map(cleanStr).filter(Boolean)
                    : (Array.isArray(d.hrLabels) ? d.hrLabels.map(cleanStr).filter(Boolean) : []);
                const hrActiveVal = cleanStr(hr.activeStatus || hr.todayActive)
                    || (detailHrLabels.length > 0 ? detailHrLabels[0] : '')
                    || ((hr.hrIsOnline || hr.isOnline || d.hrIsOnline || d.isOnline) ? '在线' : '')
                    || cleanStr(document.querySelector('.jobHrInfo .activeStatus, .active-status')?.innerText);
                const pageBodyText = (document.body && document.body.innerText) || '';
                const isJobClosedStatus = Boolean(
                    d.isExpire === true ||
                    document.querySelector('.errmsg') ||
                    /职位已停止招聘|职位已关闭|职位已下线|职位已过期|暂停招聘/.test(pageBodyText.slice(0, 800))
                );

                const row = {
                    '职位ID': String(jobId),
                    '平台': '51job',
                    '数据来源': '51job_single_details',
                    'platform': '51job',
                    'dataSource': '51job_single_details',
                    '职位名称': cleanStr(d.jobName) || domTitle,
                    '招聘状态': isJobClosedStatus ? '已下线' : '招聘中',
                    '薪资待遇': cleanStr(d.provideSalaryString) || domSalary,
                    '工作地点': cleanStr(d.jobAreaLevelDetail ? [d.jobAreaLevelDetail.provinceString, d.jobAreaLevelDetail.cityString, d.jobAreaLevelDetail.districtString].filter(Boolean).join(' ') : '') || domCity,
                    '工作经验': cleanStr(d.workYearString) || domExp,
                    '学历要求': cleanStr(d.degreeString) || domDegree,
                    '职位描述': cleanMultiLineStr(d.jobDescribe) || domDesc,
                    '技能标签': (d.jobKeywordList && d.jobKeywordList.length > 0) ? dedupeTagsCaseInsensitive(d.jobKeywordList.map(k => k.wordText)).join(',') : (cleanStr(d.jobKeywordString) || domTags),
                    '招聘人数': cleanStr(d.jobRecruitCountText),
                    '薪资月数': cleanStr(d.salaryFactor),
                    '公司简介': cleanMultiLineStr(co.coinfo),
                    'HR姓名': cleanStr(hr.hrName) || cleanStr(document.querySelector('.jobHrInfo .hrName, .hr-name')?.innerText),
                    'HR职位': cleanStr(hr.hrPosition) || cleanStr(document.querySelector('.jobHrInfo .hrPosition, .hr-position')?.innerText),
                    'HR活跃度': hrActiveVal,
                    'HR_ID': cleanStr(hr.hrUid),
                    'HR标签': detailHrLabels.join(','),
                    '公司名称': cleanStr(d.companyName || d.coName || co.coname) || domCompName,
                    '公司全称': cleanStr(lic.businessName || co.coname || d.companyName) || domCompName,
                    '公司行业': cleanStr(d.industryType1String || d.coIndustryText || co.indtype1),
                    '公司规模': cleanStr(d.companySizeString || co.cosize),
                    '公司福利': cleanStr(d.welfare) || (d.jobWelfareAllDataList ? d.jobWelfareAllDataList.map(w => cleanStr(w.wordText)).filter(Boolean).join(',') : '') || domWelfare,
                    '法定代表人': cleanStr(lic.operName),
                    '成立日期': cleanStr(lic.startAt),
                    '企业类型': cleanStr(d.companyTypeString || co.cotype),
                    '经营状态': cleanStr(lic.manageState || '在业/存续'),
                    '注册资金': cleanStr(lic.registCapi),
                    '企业资质标签': sesame.map(s => cleanStr(s.labelName)).filter(Boolean).join(','),
                    '公司ID': cleanStr(d.coId || co.coid || co.ctmId || d.ctmId),
                    '详细完整地址': cleanStr(d.address || d.companyAddress || co.caddr) || domAddress,
                    '详细工作地址': cleanStr(d.address || d.companyAddress || co.caddr) || domAddress,
                    '页面更新时间': cleanStr(d.updateDateTime || d.issueDate || d.issueDateString),
                    '发布时间': cleanStr(d.issueDateString || d.issueDate),
                    '抓取时间': new Date().toLocaleString(),
                    '创建时间': todayStr,
                    '更新时间': todayStr,
                    '抓取源URL': window.location.href,
                    'raw_detail_json': interceptedDetailData || {},
                    'raw_company_json': interceptedCompanyData || {}
                };

                // 保存到 51job_single_details 影子库 (修复：恢复本地存储写入)
                const cId = row['公司ID'];
                const cFullName = row['公司全称'] || row['公司名称'];
                const nowStr = new Date().toLocaleString();
                let currentCompData = null;
                if (cId || cFullName) {
                    currentCompData = {
                        '公司ID': cId || '',
                        '公司全称': cFullName || '',
                        '公司名称': row['公司名称'] || '',
                        '法定代表人': row['法定代表人'] || '',
                        '成立日期': row['成立日期'] || '',
                        '企业类型': row['企业类型'] || '',
                        '经营状态': row['经营状态'] || '',
                        '注册资金': row['注册资金'] || '',
                        '公司行业': row['公司行业'] || '',
                        '公司规模': row['公司规模'] || '',
                        '公司福利': row['公司福利'] || '',
                        '详细完整地址': row['详细完整地址'] || '',
                        '企业资质标签': row['企业资质标签'] || '',
                        '平台': '51job',
                        'platform': '51job',
                        'sourcePlatform': '51job',
                        '数据来源': '51job_single_details_company_card',
                        'dataSource': '51job_single_details_company_card',
                        '更新时间': nowStr,
                        '抓取时间': row['抓取时间'] || nowStr
                    };
                }

                const rowToSync = {
                    ...row,
                    companyCard: currentCompData
                };

                // 1. 独立推送职位详情到本地服务器（不阻塞于 chrome.storage.local）
                const serverSyncPromise = (async () => {
                    if (typeof JobPilotApi === 'undefined' || typeof JobPilotApi.fetch !== 'function') {
                        return { synced: false, error: 'JobPilotApi 不可用' };
                    }
                    try {
                        const resp = await JobPilotApi.fetch('/api/job-details', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify([rowToSync])
                        });
                        let data = null;
                        try { data = await resp.json(); } catch (e) {}
                        if (!resp.ok || (data && data.success === false)) {
                            return { synced: false, error: (data && (data.error || data.message)) || `HTTP ${resp.status}` };
                        }
                        return { synced: true, data };
                    } catch (e) {
                        return { synced: false, error: e && e.message ? e.message : String(e) };
                    }
                })();

                // 2. 独立写入扩展本地缓存（带 lastError 保护与超时兜底）
                const storageSavePromise = new Promise((resolve) => {
                    let settled = false;
                    const done = (r) => { if (!settled) { settled = true; clearTimeout(tid); resolve(r); } };
                    const tid = setTimeout(() => done({ saved: false, error: 'timeout' }), 6000);
                    try {
                        chrome.storage.local.get(['51job_single_details', '51job_companies_scraped'], (res) => {
                            if (chrome.runtime && chrome.runtime.lastError) {
                                done({ saved: false, error: chrome.runtime.lastError.message });
                                return;
                            }
                            try {
                                const safeRes = (res && typeof res === 'object') ? res : {};
                                const list = Array.isArray(safeRes['51job_single_details']) ? safeRes['51job_single_details'] : [];
                                const idx = list.findIndex(item => item && (item['职位ID'] || item.jobId) === String(jobId));
                                if (idx >= 0) {
                                    row['创建时间'] = list[idx]['创建时间'] || todayStr;
                                    list[idx] = row;
                                } else {
                                    list.push(row);
                                }

                                let compList = Array.isArray(safeRes['51job_companies_scraped']) ? safeRes['51job_companies_scraped'] : [];
                                if (currentCompData) {
                                    const cIdx = compList.findIndex(c => {
                                        if (!c) return false;
                                        const cidMatch = cId && (String(c['公司ID']) === String(cId) || (c.coinfo && String(c.coinfo.coid || c.coinfo.ctmId) === String(cId)));
                                        const cnameMatch = !cId && ((c['公司全称'] && c['公司全称'] === cFullName) || (c['公司名称'] && c['公司名称'] === cFullName));
                                        return cidMatch || cnameMatch;
                                    });
                                    if (cIdx >= 0) {
                                        compList[cIdx] = { ...compList[cIdx], ...currentCompData };
                                    } else {
                                        compList.push({ ...currentCompData, '创建时间': nowStr });
                                    }
                                }

                                chrome.storage.local.set({
                                    '51job_single_details': list,
                                    '51job_companies_scraped': compList
                                }, () => {
                                    done({ saved: !(chrome.runtime && chrome.runtime.lastError) });
                                });
                            } catch (innerErr) {
                                done({ saved: false, error: innerErr.message });
                            }
                        });
                    } catch (outerErr) {
                        done({ saved: false, error: outerErr.message });
                    }
                });

                const [serverResult] = await Promise.all([serverSyncPromise, storageSavePromise]);

                const wasAlreadyScraped = hasScrapedThisPage;
                hasScrapedThisPage = true;
                if (interceptedCompanyData) {
                    hasMergedCompanyOnScrape = true;
                }
                if (!isSilent && !wasAlreadyScraped) {
                    showToast(serverResult.synced ? '✅ 51job职位详情已自动抓取并同步至本地看板！' : '⚠️ 51job详情已抓取，但本地看板同步失败');
                } else if (isSilent === false && wasAlreadyScraped) {
                    showToast('✅ 51job职位详情已重新抓取并同步！');
                }

                const isExpired = Boolean(
                    (serverResult.data && serverResult.data.stats && serverResult.data.stats.expiredCount > 0) ||
                    (!row['公司全称'] && !row['职位名称'] && !row['公司名称']) ||
                    /职位已关闭|职位已失效|职位已下线|暂停招聘|职位已下架/.test(row['招聘状态'] || '')
                );
                if (!suppressSyncEvent && !hasSentDetailSynced) {
                    hasSentDetailSynced = true;
                    try {
                        chrome.runtime.sendMessage({
                            action: 'JOB_DETAIL_SYNCED',
                            payload: {
                                platform: '51job',
                                jobId: String(jobId),
                                title: row['职位名称'] || '',
                                companyName: row['公司全称'] || row['公司名称'] || '',
                                serverSynced: serverResult.synced,
                                isExpired,
                                error: serverResult.error || null
                            }
                        }).catch(() => {});
                    } catch (e) {}
                }

                return { serverSynced: serverResult.synced, isExpired };

            } catch (err) {
                console.error('[51job Detail] 抓取职位详情报错:', err);
                if (!isSilent) {
                    showToast('❌ 51job详情抓取报错: ' + err.message);
                }
                return { serverSynced: false, isExpired: false };
            } finally {
                isScrapingInFlight = false;
            }
        }

        // 页面打开 2 秒后若仍未触发或正在执行抓取，才执行一次兜底抓取
        setTimeout(() => {
            if (!hasScrapedThisPage && !isScrapingInFlight && !detailScrapeTimer) {
                requestApiCache();
                setTimeout(async () => {
                    if (!hasScrapedThisPage && !isScrapingInFlight && !detailScrapeTimer) {
                        await scrapeSinglePage(window.self !== window.top);
                        schedule51JobAutoCloseIfNeeded();
                    }
                }, 300);
            }
        }, 2000);

        return; // 详情页执行专属单页逻辑，不执行后面的列表主控逻辑
    }

    if (!isMaster) return;

    // ==========================================
    // 列表页 (Master) 核心控制器
    // ==========================================
    let isRunning = false;
    let shouldStopAfterCurrent = false;
    let isAutoPage = true;
    let openMode = 'new_tab';
    let skipScraped = true;
    let isListOnlyMode = false;
    let currentList = [];
    let currentIndex = 0;
    let scrapedData = [];
    let scrapedCompanies = [];
    let scrapedIds = new Set();
    let blacklistedCompanies = new Set();
    let sessionProcessedUrls = new Set();
    let currentWaitingItem = null;
    let waitTimer = null;
    let nextStepTimer = null;
    let restCountdownTimer = null;
    let pageWaitTimer = null;
    let currentStepToken = 0;
    let jobsScrapedSinceRest = 0;
    let nextRestLimit = getRandomInt(5, 8);
    let sessionDetailCount = 0;
    let nextDeepCooldownLimit = getRandomInt(18, 25);
    let listPagesSinceRest = 0;
    let nextListPageRestLimit = getRandomInt(5, 8);
    let pageChangeResolver = null;

    function getRandomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

    function showMasterToast(msg, duration = 5000, bgColor = '#0284c7') {
        const div = document.createElement('div');
        div.textContent = msg;
        div.style.cssText = `
            position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
            background: ${bgColor}; color: white; padding: 12px 24px;
            border-radius: 8px; z-index: 9999999; font-size: 14px; font-weight: bold; pointer-events: none;
            box-shadow: 0 4px 12px rgba(0,0,0,0.22); transition: opacity 0.5s;
        `;
        (document.body || document.documentElement).appendChild(div);
        setTimeout(() => {
            div.style.opacity = '0';
            setTimeout(() => div.remove(), 500);
        }, duration);
    }

    // 拟人化点击（用于翻页按钮）：在元素可见区域内取随机坐标，拆分移入、按压与抬起时序
    function simulateRealClick(element) {
        if (!element) return;
        let clientX = getRandomInt(200, 600);
        let clientY = getRandomInt(300, 700);
        try {
            const rect = element.getBoundingClientRect();
            if (rect && rect.width > 4 && rect.height > 4) {
                clientX = Math.max(1, Math.round(rect.left + rect.width * (0.28 + Math.random() * 0.44)));
                clientY = Math.max(1, Math.round(rect.top + rect.height * (0.28 + Math.random() * 0.44)));
            }
        } catch (e) {}

        const baseInit = { view: window, bubbles: true, cancelable: true, clientX, clientY };
        try {
            ['pointerover', 'mouseover', 'mousemove'].forEach(type => {
                element.dispatchEvent(new MouseEvent(type, { ...baseInit, buttons: 0 }));
            });
            setTimeout(() => {
                try {
                    ['pointerdown', 'mousedown'].forEach(type => {
                        element.dispatchEvent(new MouseEvent(type, { ...baseInit, button: 0, buttons: 1 }));
                    });
                } catch (e) {}
                setTimeout(() => {
                    try {
                        ['pointerup', 'mouseup', 'click'].forEach(type => {
                            element.dispatchEvent(new MouseEvent(type, { ...baseInit, button: 0, buttons: 0 }));
                        });
                    } catch (e) {
                        try { element.click(); } catch (err) {}
                    }
                }, getRandomInt(55, 130));
            }, getRandomInt(20, 50));
        } catch (e) {
            try { element.click(); } catch (err) {}
        }
    }

    // 零点击列表模式：每页抓完后模拟真人分段浏览列表 2~3 次，再按冷却节奏翻下一页
    function scheduleListOnlyNextPage() {
        if (!isRunning) return;
        clearAllTimers();
        const token = ++currentStepToken;
        listPagesSinceRest++;

        const runBrowseAndFlip = () => {
            if (!isRunning || token !== currentStepToken) return;
            const scrollCount = getRandomInt(2, 3);
            let doneScrolls = 0;

            const doScrollStep = () => {
                if (!isRunning || token !== currentStepToken) return;
                if (doneScrolls < scrollCount) {
                    doneScrolls++;
                    const maxScroll = Math.max(0, (document.documentElement.scrollHeight || document.body.scrollHeight) - window.innerHeight);
                    const remaining = maxScroll - window.scrollY;
                    if (remaining > 40) {
                        window.scrollBy({ top: Math.min(remaining, getRandomInt(320, 620)), behavior: 'smooth' });
                    }
                    nextStepTimer = setTimeout(doScrollStep, getRandomInt(750, 1500));
                    return;
                }

                // 每翻 5~8 页触发一次阶段休眠 (20~40s)
                if (listPagesSinceRest >= nextListPageRestLimit) {
                    listPagesSinceRest = 0;
                    nextListPageRestLimit = getRandomInt(5, 8);
                    let remainingSec = getRandomInt(20, 40);
                    notifyPopupStatus(`☕ 列表翻页防风控休眠 (${remainingSec}s)...`);
                    restCountdownTimer = setInterval(() => {
                        remainingSec--;
                        if (remainingSec > 0 && isRunning && token === currentStepToken) {
                            notifyPopupStatus(`☕ 列表翻页防风控休眠 (${remainingSec}s)...`);
                        } else if (restCountdownTimer) {
                            clearInterval(restCountdownTimer);
                            restCountdownTimer = null;
                        }
                    }, 1000);
                    nextStepTimer = setTimeout(() => {
                        if (restCountdownTimer) {
                            clearInterval(restCountdownTimer);
                            restCountdownTimer = null;
                        }
                        if (isRunning && token === currentStepToken) goToNextPage();
                    }, remainingSec * 1000);
                } else {
                    const pageDelay = getRandomInt(4000, 8000);
                    notifyPopupStatus(`拟人浏览完成，${(pageDelay / 1000).toFixed(1)}s 后翻下一页 (距小休 ${Math.max(1, nextListPageRestLimit - listPagesSinceRest)} 页)`);
                    nextStepTimer = setTimeout(() => {
                        if (isRunning && token === currentStepToken) goToNextPage();
                    }, pageDelay);
                }
            };

            notifyPopupStatus('模拟浏览本页列表...');
            nextStepTimer = setTimeout(doScrollStep, getRandomInt(500, 1000));
        };

        runBrowseAndFlip();
    }

    function clearAllTimers() {
        if (waitTimer) {
            clearTimeout(waitTimer);
            waitTimer = null;
        }
        if (nextStepTimer) {
            clearTimeout(nextStepTimer);
            nextStepTimer = null;
        }
        if (restCountdownTimer) {
            clearInterval(restCountdownTimer);
            restCountdownTimer = null;
        }
        if (pageWaitTimer) {
            clearTimeout(pageWaitTimer);
            pageWaitTimer = null;
        }
    }

    function detectMasterRiskControl() {
        const bodyText = (document.body && document.body.innerText) || '';
        if (
            bodyText.includes('Access Verification') ||
            bodyText.includes('Please slide to complete the verification') ||
            /安全验证|请完成滑块|滑动验证|访问过于频繁/.test(bodyText.slice(0, 600))
        ) {
            return '列表页检测到安全验证/滑块弹窗';
        }
        const captchaSelectors = ['#nc_1_n1z', '.nc-container', '.waf-nc-h5-mask', 'iframe[src*="captcha"]', 'iframe[src*="verify"]'];
        for (const sel of captchaSelectors) {
            const el = document.querySelector(sel);
            if (el && (el.offsetWidth > 0 || el.offsetHeight > 0)) {
                return '列表页检测到验证码组件';
            }
        }
        return null;
    }

    function triggerMasterRiskStop(reason) {
        isRunning = false;
        shouldStopAfterCurrent = false;
        currentWaitingItem = null;
        currentStepToken++;
        clearAllTimers();
        chrome.storage.local.set({ is51jobScraping: false });
        notifyPopupStatus(`🚨 ${reason || '检测到风控验证'}，已自动暂停`);
        alert(`🚨 51job 抓取已自动暂停：${reason || '检测到安全验证'}！\n\n请先手动完成页面验证后，再重新点击“开始抓取”。`);
    }

    // 统一将 search-pc 列表项与可选 job-pcdetail 详情数据映射为标准字段
    function buildStandardJobRow(baseInput, detailData, todayStr, extra = {}) {
        const base = baseInput || {};
        const d = (detailData && (detailData.detailJobInfo || detailData.jobInfo)) || {};
        const hr = (detailData && detailData.jobHrInfo) || {};
        const jobId = String(d.jobId || base.jobId || base['职位ID'] || '');

        const welfareFromDetail = Array.isArray(d.jobWelfareAllDataList)
            ? d.jobWelfareAllDataList.map(w => cleanStr(w.wordText)).filter(Boolean)
            : [];
        const welfareFromList = Array.isArray(base.jobWelfareCodeDataList)
            ? base.jobWelfareCodeDataList.map(w => cleanStr(w.chineseTitle)).filter(Boolean)
            : (Array.isArray(base.companyTags) ? base.companyTags.map(cleanStr).filter(Boolean) : []);
        const welfareStr = cleanStr(d.welfare) || welfareFromDetail.join(',') || welfareFromList.join(',');

        const skillsFromDetail = Array.isArray(d.jobKeywordList)
            ? dedupeTagsCaseInsensitive(d.jobKeywordList.map(k => k && k.wordText))
            : [];
        const skillsFromList = Array.isArray(base.jobTags)
            ? dedupeTagsCaseInsensitive(base.jobTags)
            : (Array.isArray(base.jobTagsList) ? dedupeTagsCaseInsensitive(base.jobTagsList.map(t => t && t.jobTagName)) : []);
        const skillsStr = skillsFromDetail.join(',') || cleanStr(d.jobKeywordString) || skillsFromList.join(',');

        const hrLabels = [
            ...(Array.isArray(hr.hrLabels) ? hr.hrLabels : []),
            ...(Array.isArray(base.hrLabels) ? base.hrLabels : []),
            ...(Array.isArray(base.onlineHrLabelList) ? base.onlineHrLabelList : [])
        ].map(cleanStr).filter(Boolean);
        const uniqueHrLabels = Array.from(new Set(hrLabels));

        const hrActiveStr = cleanStr(hr.activeStatus || hr.todayActive || base.hrActive)
            || (uniqueHrLabels.length > 0 ? uniqueHrLabels[0] : '')
            || ((hr.hrIsOnline || hr.isOnline || base.hrIsOnline || base.isOnline) ? '在线' : '');

        const sesameLabels = Array.isArray(base.sesameLabelList)
            ? base.sesameLabelList.map(s => cleanStr(s && (s.labelTranslateName || s.labelName))).filter(Boolean)
            : [];

        const areaFromDetail = d.jobAreaLevelDetail
            ? [d.jobAreaLevelDetail.provinceString, d.jobAreaLevelDetail.cityString, d.jobAreaLevelDetail.districtString].filter(Boolean).join('·')
            : '';
        const areaFromList = base.jobAreaLevelDetail
            ? [base.jobAreaLevelDetail.provinceString, base.jobAreaLevelDetail.cityString, base.jobAreaLevelDetail.districtString].filter(Boolean).join('·')
            : '';

        const addressStr = cleanStr(d.companyAddress || d.address || d.workArea || base.companyAddress || base.address);
        const jobUrl = base.jobHref || base.jobUrl || (jobId ? `https://jobs.51job.com/all/${jobId}.html` : '');

        const row = {
            ...base,
            ...extra,
            jobId: jobId,
            '职位ID': jobId,
            '平台': '51job',
            '数据来源': '51job_scraped_v2',
            platform: '51job',
            dataSource: '51job_scraped_v2',
            '职位名称': cleanStr(d.jobName || base.jobName || base.jobTitle),
            '招聘状态': (d.isExpire === true || base.isExpire === true) ? '已下线' : '招聘中',
            '工作性质': cleanStr(d.termStr || base.termStr),
            '招聘人数': cleanStr(d.jobRecruitCountText),
            '薪资月数': cleanStr(d.salaryFactor),
            '薪资待遇': cleanStr(d.provideSalaryString || base.provideSalaryString || base.jobSalary),
            '工作地点': cleanStr(base.jobAreaString || areaFromDetail || areaFromList || base.jobArea),
            '工作经验': cleanStr(d.workYearString || base.workYearString || base.jobYear),
            '学历要求': cleanStr(d.degreeString || base.degreeString || base.jobDegree),
            '职位描述': cleanMultiLineStr(d.jobDescribe || base.jobDescribe),
            '技能标签': skillsStr,
            '公司ID': cleanStr(d.coId || base.coId || base.ctmId || base.encCoId || base.companyId),
            '公司名称': cleanStr(d.companyName || base.companyName || base.coName),
            '公司全称': cleanStr(base.fullCompanyName || d.companyName || base.companyName || base.coName),
            '公司行业': cleanStr(d.industryType1String || base.companyIndustryType1Str || base.coIndustryText || base.industryType1Str),
            '公司规模': cleanStr(d.companySizeString || base.companySizeString),
            '企业类型': cleanStr(d.companyTypeString || base.companyTypeString),
            '公司福利': welfareStr,
            '企业资质标签': sesameLabels.join(','),
            'HR姓名': cleanStr(hr.hrName || base.hrName),
            'HR职位': cleanStr(hr.hrPosition || base.hrPosition),
            'HR活跃度': hrActiveStr,
            'HR_ID': cleanStr(hr.hrUid || base.hrUid),
            'HR标签': uniqueHrLabels.join(','),
            '详细完整地址': addressStr,
            '详细地址': addressStr,
            '发布时间': cleanStr(base.issueDateString || d.issueDateString || d.issueDate || base.jobTime),
            '页面更新时间': cleanStr(base.updateDateTime || d.updateDateTime || d.issueDate || base.issueDateString),
            '近期投递': cleanStr(base.applyTimeText),
            '职位链接': jobUrl,
            '抓取时间': new Date().toLocaleString(),
            '更新时间': todayStr,
            '创建时间': todayStr
        };

        if (detailData) {
            row.raw_detail_json = detailData;
            row._detail_address = addressStr;
        }
        return row;
    }

    function upsertMasterRow(row, todayStr) {
        const targetId = String(row.jobId || row['职位ID'] || '');
        const existingIndex = scrapedData.findIndex(j => String(j.jobId || j['职位ID'] || '') === targetId);
        if (existingIndex !== -1) {
            row['创建时间'] = scrapedData[existingIndex]['创建时间'] || todayStr;
            scrapedData[existingIndex] = row;
        } else {
            row['创建时间'] = todayStr;
            scrapedData.push(row);
        }
    }

    function isCompanyBlacklisted(companyName) {
        if (!companyName || blacklistedCompanies.size === 0) return false;
        const raw = cleanStr(companyName);
        const norm = normalizeCompanyNameForMatch(raw);
        if (!norm) return false;
        if (blacklistedCompanies.has(raw) || blacklistedCompanies.has(norm)) return true;
        for (const blk of blacklistedCompanies) {
            if (blk.length >= 2 && (norm === blk || norm.includes(blk) || blk.includes(norm))) {
                return true;
            }
        }
        return false;
    }

    function loadCache(callback) {
        chrome.storage.local.get(['51job_scraped_v2', '51job_single_details', '51job_companies_scraped', 'blacklisted_companies'], (res) => {
            const safeRes = (res && typeof res === 'object') ? res : {};
            scrapedData = Array.isArray(safeRes['51job_scraped_v2']) ? safeRes['51job_scraped_v2'] : [];
            scrapedCompanies = Array.isArray(safeRes['51job_companies_scraped']) ? safeRes['51job_companies_scraped'] : [];

            const idSet = new Set();
            scrapedData.forEach(d => {
                const id = String((d && (d.jobId || d['职位ID'])) || '').trim();
                if (id) idSet.add(id);
            });
            if (Array.isArray(safeRes['51job_single_details'])) {
                safeRes['51job_single_details'].forEach(d => {
                    const id = String((d && (d.jobId || d['职位ID'])) || '').trim();
                    if (id) idSet.add(id);
                });
            }
            scrapedIds = idSet;

            const blkSet = new Set();
            if (Array.isArray(safeRes.blacklisted_companies)) {
                safeRes.blacklisted_companies.forEach(c => {
                    const name = typeof c === 'string' ? c : (c && c.companyName ? c.companyName : '');
                    const n = normalizeCompanyNameForMatch(name);
                    if (n) blkSet.add(n);
                });
            }
            blacklistedCompanies = blkSet;

            // 尝试静默拉取看板黑名单
            JobPilotApi.fetch('/api/blacklist')
                .then(r => r.json())
                .then(data => {
                    const list = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.companies) ? data.companies : []));
                    list.forEach(item => {
                        const name = typeof item === 'string' ? item : (item?.companyName || item?.name || '');
                        const n = normalizeCompanyNameForMatch(name);
                        if (n) blacklistedCompanies.add(n);
                    });
                })
                .catch(() => {});

            if (callback) callback();
        });
    }

    function saveCache(callback, newRows = null) {
        chrome.storage.local.set({ '51job_scraped_v2': scrapedData }, () => {
            notifyPopupCount();
            if (callback) callback();
        });

        const rowsToSync = Array.isArray(newRows) ? newRows : (newRows ? [newRows] : []);
        if (rowsToSync.length > 0) {
            rowsToSync.forEach(r => {
                r['平台'] = '51job';
                r['数据来源'] = '51job_scraped_v2';
                r.platform = '51job';
                r.dataSource = '51job_scraped_v2';
            });

            JobPilotApi.fetch('/api/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(rowsToSync)
            }).then(r => r.json()).then(res => {
                if (res && res.changedJobs && res.changedJobs.length > 0) {
                    const c = res.changedJobs[0];
                    console.log(`%c[Job Monitor] ⚠️ 发现岗位变更: 【${c.companyName}】${c.title} -> ${c.reason || '内容更新'}`, 'color: #ea580c; font-weight: bold;');
                    if (typeof notifyPopupStatus === 'function') {
                        notifyPopupStatus(`⚠️ 岗位【${c.title}】变更: ${c.reason || '内容更新'}`);
                    }
                }
            }).catch(err => {
                console.log('[51job Scraper] Local server sync failed:', err);
            });
        }
    }

    function notifyPopupStatus(statusText) {
        try {
            chrome.runtime.sendMessage({ action: '51job_update_status', isRunning, status: statusText }).catch(() => {});
        } catch (e) {}
    }

    function notifyPopupCount() {
        try {
            chrome.runtime.sendMessage({ action: '51job_update_count', count: scrapedData.length }).catch(() => {});
        } catch (e) {}
    }

    // Iframe 管理
    let detailIframe = null;
    function getOrCreateIframe() {
        if (!detailIframe) {
            detailIframe = document.createElement('iframe');
            detailIframe.id = 'job-scraper-detail-iframe';
            detailIframe.style.position = 'fixed';
            detailIframe.style.bottom = '20px';
            detailIframe.style.right = '20px';
            detailIframe.style.width = '600px';
            detailIframe.style.height = '500px';
            detailIframe.style.zIndex = '99999999';
            detailIframe.style.border = '3px solid #ff9800';
            detailIframe.style.borderRadius = '8px';
            detailIframe.style.boxShadow = '0 4px 12px rgba(0,0,0,0.3)';
            detailIframe.style.background = '#fff';
            detailIframe.style.display = 'none';
            document.body.appendChild(detailIframe);
        }
        return detailIframe;
    }

    function handleMasterMessagePayload(eventData) {
        if (!eventData) return;

        // 收到缓存回传（补齐 document_start 首屏列表数据，避免时序竞态丢数）
        if (eventData.type === '51JOB_API_CACHE_RETURNED') {
            if (Array.isArray(eventData.listData) && eventData.listData.length > 0) {
                window.__51JOB_LIST_DATA__ = eventData.listData;
            }
            return;
        }

        // 收到列表数据通知
        if (eventData.type === '51JOB_LIST_DATA') {
            window.__51JOB_LIST_DATA__ = eventData.data;
            if (pageChangeResolver) {
                pageChangeResolver(true);
            }
            return;
        }

        if (eventData.type === '51JOB_COMPANY_DATA' && eventData.data) {
            console.log("🌟 [51job Isolated] 收到公司数据消息:", eventData);
            const coData = eventData.data;
            let coId = eventData.coId;
            if (!coId && coData.coinfo) {
                coId = coData.coinfo.coid || coData.coinfo.ctmId;
            }
            if (coId) {
                const existingIndex = scrapedCompanies.findIndex(c => {
                    const cInfo = c.coinfo || c;
                    return (cInfo.coid || cInfo.ctmId) == coId;
                });
                if (existingIndex !== -1) {
                    scrapedCompanies[existingIndex] = coData;
                } else {
                    scrapedCompanies.push(coData);
                }
                chrome.storage.local.set({ '51job_companies_scraped': scrapedCompanies });

                const companyToSync = {
                    ...coData,
                    platform: '51job',
                    dataSource: '51job_companies_scraped',
                    '平台': '51job',
                    '数据来源': '51job_companies_scraped'
                };
                JobPilotApi.fetch('/api/companies', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify([companyToSync])
                }).catch(() => {});
            }
        }

        if (eventData.type === '51JOB_JOB_CLOSED' && currentWaitingItem && isRunning) {
            if (String(eventData.jobId) !== String(currentWaitingItem.jobId)) return;
            clearAllTimers();
            const closedJobId = String(currentWaitingItem.jobId);
            const closedUrl = currentWaitingItem.url;

            console.log(`⚠️ [51job] 职位/公司已暂停招聘，跳过抓取: ${closedJobId}`);
            notifyPopupStatus(`跳过失效职位...`);

            sessionProcessedUrls.add(closedUrl);
            scrapedIds.add(closedJobId);

            JobPilotApi.fetch(`/api/jobs/${closedJobId}/status`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'expired' })
            }).catch(() => {});

            const iframe = getOrCreateIframe();
            iframe.style.display = 'none';

            currentWaitingItem = null;
            const token = ++currentStepToken;
            nextStepTimer = setTimeout(() => {
                if (isRunning && token === currentStepToken) scheduleNextJob();
            }, 500);
            return;
        }

        if (eventData.type === '51JOB_CAPTCHA_DETECTED' && currentWaitingItem && isRunning) {
            if (String(eventData.jobId) !== String(currentWaitingItem.jobId)) return;
            clearAllTimers();
            currentStepToken++;
            console.warn(`[风控] 职位 ${currentWaitingItem.jobId} 触发 Access Verification 安全验证`);
            if (currentWaitingItem.element) currentWaitingItem.element.style.boxShadow = '0 0 0 2px #f44336';

            isRunning = false;
            chrome.storage.local.set({ is51jobScraping: false });
            notifyPopupStatus('已因风控要求验证自动停止');
            currentWaitingItem = null;

            if (openMode === 'new_tab') {
                alert(`🚨 抓取已暂停，遇到安全验证（Access Verification）！\n\n请找到刚刚打开的详情页标签页手动完成滑块验证。\n验证通过后返回本页面，重新点击“开始抓取”即可继续。`);
            } else {
                alert(`🚨 抓取已暂停，遇到安全验证（Access Verification）！\n\n请在右下角的【橙色边框小窗】内完成滑块验证。\n验证通过后，重新点击“开始抓取”即可继续。`);
            }
            return;
        }

        if (eventData.type === '51JOB_DETAIL_DATA' && currentWaitingItem && isRunning) {
            if (String(eventData.jobId) !== String(currentWaitingItem.jobId)) return;

            clearAllTimers();
            const detailData = eventData.data || {};
            const today = new Date();
            const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

            const mergedData = buildStandardJobRow(currentWaitingItem.baseData, detailData, todayStr);
            const mergedJobId = String(mergedData.jobId || currentWaitingItem.jobId);
            upsertMasterRow(mergedData, todayStr);

            sessionProcessedUrls.add(mergedData['url'] || currentWaitingItem.url);
            scrapedIds.add(mergedJobId);
            saveCache(null, mergedData);

            const displayTitle = mergedData['职位名称'] || mergedData.jobTitle || mergedData.jobName || '未知职位';
            notifyPopupStatus(`成功抓取: ${displayTitle}`);
            console.log(`✅ [51job] 抓取完成: ${displayTitle}`);

            if (currentWaitingItem.element) {
                currentWaitingItem.element.style.boxShadow = '0 0 0 2px #4CAF50';
            }

            // 提取潜在公司信息
            let possibleCompanyData = detailData.companyInfo || detailData.coInfo || detailData.detailCompanyInfo;
            if (possibleCompanyData) {
                const coId = possibleCompanyData.coid || possibleCompanyData.ctmId || possibleCompanyData.companyId;
                if (coId) {
                    const existingIndex = scrapedCompanies.findIndex(c => {
                        const cInfo = c.coinfo || c;
                        return (cInfo.coid || cInfo.ctmId || cInfo.companyId) == coId;
                    });
                    if (existingIndex === -1) {
                        scrapedCompanies.push({ coinfo: possibleCompanyData });
                        chrome.storage.local.set({ '51job_companies_scraped': scrapedCompanies });

                        const companyToSync = {
                            coinfo: possibleCompanyData,
                            platform: '51job',
                            dataSource: '51job_companies_scraped',
                            '平台': '51job',
                            '数据来源': '51job_companies_scraped'
                        };
                        JobPilotApi.fetch('/api/companies', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify([companyToSync])
                        }).catch(() => {});
                    }
                }
            }

            const iframe = getOrCreateIframe();
            iframe.style.display = 'none';

            currentWaitingItem = null;

            const humanDelay = Math.floor(Math.random() * (2200 - 1000 + 1)) + 1000;
            const token = ++currentStepToken;
            nextStepTimer = setTimeout(() => {
                if (isRunning && token === currentStepToken) scheduleNextJob();
            }, humanDelay);
        }
    }

    // 仅监听隐蔽 CustomEvent 通道，并在初始化时主动拉取首屏列表缓存
    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            handleMasterMessagePayload(data);
        } catch (e) {}
    });

    function requestMasterApiCache() {
        try {
            window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, { detail: JSON.stringify({ type: '51JOB_REQUEST_API_CACHE' }) }));
        } catch (e) {}
    }
    requestMasterApiCache();

    function extractListAndContinue() {
        const riskReason = detectMasterRiskControl();
        if (riskReason) {
            triggerMasterRiskStop(riskReason);
            return;
        }

        // 若尚未收到列表缓存，再主动向拦截器同步拉取一次（CustomEvent 为同步派发）
        if (!window.__51JOB_LIST_DATA__ || window.__51JOB_LIST_DATA__.length === 0) {
            requestMasterApiCache();
        }

        currentList = [];
        let urlMap = {};

        const apiDataAvailable = Array.isArray(window.__51JOB_LIST_DATA__) && window.__51JOB_LIST_DATA__.length > 0;

        if (apiDataAvailable) {
            window.__51JOB_LIST_DATA__.forEach(job => {
                const jId = job && job.jobId != null ? String(job.jobId) : '';
                const jUrl = job && (job.jobHref || job.jobUrl);
                if (jId && jUrl) {
                    urlMap[jId] = jUrl;
                }
            });
        }

        const exposureEls = Array.from(document.querySelectorAll('.joblist-item'));
        let skippedBlacklisted = 0;

        if (exposureEls.length > 0) {
            exposureEls.forEach(card => {
                try {
                    const exposureEl = card.querySelector('.sensors_exposure[sensorsdata]');
                    let rawData = {};
                    let jobId = null;

                    if (apiDataAvailable && exposureEl) {
                        const tJobId = JSON.parse(exposureEl.getAttribute('sensorsdata') || '{}').jobId;
                        if (tJobId != null) {
                            const matchedJob = window.__51JOB_LIST_DATA__.find(j => String(j.jobId) === String(tJobId));
                            if (matchedJob) {
                                rawData = matchedJob;
                                jobId = String(matchedJob.jobId);
                            }
                        }
                    }

                    if (!jobId && exposureEl) {
                        const data = JSON.parse(exposureEl.getAttribute('sensorsdata') || '{}');
                        if (data.jobId != null) {
                            rawData = data;
                            jobId = String(data.jobId);
                        }
                    }

                    if (jobId) {
                        const url = urlMap[jobId] || rawData.jobHref || rawData.jobUrl || `https://jobs.51job.com/all/${jobId}.html`;
                        rawData['平台'] = '51job';

                        // 黑名单企业前置跳过
                        const compName = rawData.companyName || rawData.coName || '';
                        const fullCompName = rawData.fullCompanyName || '';
                        if (isCompanyBlacklisted(compName) || isCompanyBlacklisted(fullCompName)) {
                            skippedBlacklisted++;
                            sessionProcessedUrls.add(url);
                            scrapedIds.add(String(jobId));
                            console.log(`[51job Scraper] 🚫 跳过黑名单企业职位: 【${fullCompName || compName}】${rawData.jobName || rawData.jobTitle}`);
                            return;
                        }

                        currentList.push({
                            url: url,
                            jobId: String(jobId),
                            element: card,
                            baseData: rawData
                        });
                    }
                } catch (e) { }
            });
        }

        // 兜底：如果 DOM 找不到卡片，直接从 API 拦截数据中提取
        if (currentList.length === 0 && apiDataAvailable) {
            window.__51JOB_LIST_DATA__.forEach(job => {
                const jobId = String(job.jobId || '');
                if (!jobId) return;
                const url = job.jobHref || job.jobUrl || `https://jobs.51job.com/all/${jobId}.html`;
                const rawData = { ...job, '平台': '51job' };

                const compName = rawData.companyName || rawData.coName || '';
                const fullCompName = rawData.fullCompanyName || '';
                if (isCompanyBlacklisted(compName) || isCompanyBlacklisted(fullCompName)) {
                    skippedBlacklisted++;
                    sessionProcessedUrls.add(url);
                    scrapedIds.add(jobId);
                    return;
                }

                currentList.push({
                    url: url,
                    jobId: jobId,
                    element: null,
                    baseData: rawData
                });
            });
        }

        if (skippedBlacklisted > 0) {
            console.log(`[51job Scraper] 🛡️ 黑名单前置过滤：共自动跳过 ${skippedBlacklisted} 个黑名单企业职位`);
        }

        // 过滤已经抓取过的
        if (skipScraped) {
            currentList = currentList.filter(item => !sessionProcessedUrls.has(item.url) && !scrapedIds.has(String(item.jobId)));
        } else {
            currentList = currentList.filter(item => !sessionProcessedUrls.has(item.url));
        }

        if (currentList.length === 0) {
            if (isAutoPage) goToNextPage();
            else {
                alert('未找到待抓职位，或当前所有职位已抓取/被黑名单过滤完毕！');
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        // 🛡️ 零点击极速防风控模式：51job search-pc 已包含完整 JD/发布时间/HR/福利，整页批量保存，零额外请求
        if (isListOnlyMode) {
            notifyPopupStatus(`[零点击模式] 正在快速解析本页 ${currentList.length} 条数据...`);
            const today = new Date();
            const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
            const batchRows = [];

            currentList.forEach(item => {
                const row = buildStandardJobRow(item.baseData, null, todayStr, { _list_only_mode: true });
                upsertMasterRow(row, todayStr);
                sessionProcessedUrls.add(item.url);
                scrapedIds.add(String(item.jobId));
                batchRows.push(row);

                if (item.element) {
                    item.element.style.boxShadow = '0 0 0 2px #4CAF50';
                }
            });

            // 整页一次性写本地缓存并批量 POST 推送至本地看板，避免并发写入风暴
            saveCache(null, batchRows);

            notifyPopupStatus(`本页 ${currentList.length} 条已批量保存！`);
            if (isAutoPage) {
                scheduleListOnlyNextPage();
            } else {
                alert(`🎉 本页职位已极速保存完毕！共缓存 ${scrapedData.length} 条数据。`);
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        currentIndex = 0;
        notifyPopupStatus(`提取到 ${currentList.length} 个职位...`);
        processNext();
    }

    function processNext() {
        if (!isRunning) return;

        if (shouldStopAfterCurrent) {
            shouldStopAfterCurrent = false;
            isRunning = false;
            notifyPopupStatus('已暂停');
            if (detailIframe) {
                detailIframe.style.display = 'none';
                detailIframe.src = 'about:blank';
            }
            return;
        }

        if (currentIndex >= currentList.length) {
            if (detailIframe) {
                detailIframe.style.display = 'none';
                detailIframe.src = 'about:blank';
            }
            if (isAutoPage) goToNextPage();
            else { alert('🎉 本页所有职位抓取完毕！'); isRunning = false; notifyPopupStatus('完毕'); }
            return;
        }

        const item = currentList[currentIndex];

        currentList.forEach(i => {
            if (i.element && i !== item) {
                i.element.style.boxShadow = '';
                i.element.style.transform = '';
            }
        });

        if (item.element) {
            item.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
            item.element.style.boxShadow = '0 0 20px rgba(255, 71, 87, 0.8)';
            item.element.style.transform = 'scale(1.02)';
            item.element.style.transition = 'all 0.3s ease';
        } else {
            const step = Math.floor((document.documentElement.scrollHeight || document.body.scrollHeight) / currentList.length);
            window.scrollBy({ top: step || 200, behavior: 'smooth' });
        }

        notifyPopupStatus(`抓取第 ${currentIndex + 1}/${currentList.length}`);
        console.log(`[51job] 请求URL: ${item.url}`);

        currentWaitingItem = item;

        // 检查是否是第三方公司外链，如果是，直接跳过详情页抓取，仅保存列表数据
        if (!item.url || !item.url.includes('jobs.51job.com')) {
            console.warn(`[跳过详情] 职位链接指向非标准页面: ${item.url}`);
            const today = new Date();
            const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

            const mergedData = buildStandardJobRow(item.baseData, null, todayStr);
            upsertMasterRow(mergedData, todayStr);

            sessionProcessedUrls.add(item.url);
            scrapedIds.add(String(item.jobId));
            saveCache(null, mergedData);

            if (item.element) {
                item.element.style.boxShadow = '0 0 0 2px #ff9800';
            }

            currentWaitingItem = null;
            const token = ++currentStepToken;
            nextStepTimer = setTimeout(() => {
                if (isRunning && token === currentStepToken) scheduleNextJob();
            }, 500);
            return;
        }

        const stepToken = ++currentStepToken;
        if (openMode === 'new_tab') {
            // 留足 3.8~6.5s 给详情页执行 2~3 次拟人阅读滚动后再关闭
            chrome.runtime.sendMessage({ action: '51JOB_OPEN_TAB', url: item.url, closeDelay: getRandomInt(3800, 6500) });
            if (detailIframe) {
                detailIframe.style.display = 'none';
            }
        } else {
            const iframe = getOrCreateIframe();
            iframe.style.display = 'block';
            iframe.src = item.url;
        }

        // 超时保护
        waitTimer = setTimeout(() => {
            if (isRunning && currentWaitingItem === item && stepToken === currentStepToken) {
                console.warn(`[超时] 职位 ${item.jobId} 抓取超时，停止抓取`);
                if (item.element) item.element.style.boxShadow = '0 0 0 2px #f44336';

                isRunning = false;
                clearAllTimers();
                currentStepToken++;
                chrome.storage.local.set({ is51jobScraping: false });
                notifyPopupStatus('已因超时或验证停止');
                currentWaitingItem = null;

                if (openMode === 'new_tab') {
                    alert(`🚨 抓取已暂停，疑似遇到安全验证！\n\n新标签页加载超时。请找到该详情页标签页手动完成滑块/验证码后，返回本页面重新点击“开始抓取”即可继续。`);
                } else {
                    alert(`🚨 抓取已暂停，疑似遇到安全验证！\n\n请在右下角的【橙色边框小窗】内完成滑块/验证码。完成后重新点击“开始抓取”即可继续。`);
                }
            }
        }, 15000);
    }

    function scheduleNextJob() {
        if (!isRunning) return;
        clearAllTimers();
        const token = ++currentStepToken;
        currentIndex++;
        jobsScrapedSinceRest++;
        sessionDetailCount++;

        const riskReason = detectMasterRiskControl();
        if (riskReason) {
            triggerMasterRiskStop(riskReason);
            return;
        }

        // 1. 深度大休：每抓 18~25 条自动深度冷却 2~4 分钟，大幅降低 51job WAF 滑块概率
        if (sessionDetailCount >= nextDeepCooldownLimit) {
            const reached = sessionDetailCount;
            sessionDetailCount = 0;
            nextDeepCooldownLimit = getRandomInt(18, 25);
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(5, 8);

            let remainingSec = getRandomInt(120, 240);
            showMasterToast(`🧊 已连续抓取 ${reached} 条 51job 详情，进入 ${remainingSec}s 深度冷却，倒计时结束自动继续！`, 6000, '#0284c7');
            notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s 后自动续抓)...`);

            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && token === currentStepToken) {
                    notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s 后自动续抓)...`);
                } else if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
            }, 1000);

            nextStepTimer = setTimeout(() => {
                if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
                if (isRunning && token === currentStepToken) processNext();
            }, remainingSec * 1000);
            return;
        }

        // 2. 阶段小休：每抓 5~8 条休眠 25~45s
        if (jobsScrapedSinceRest >= nextRestLimit) {
            let remainingSec = getRandomInt(25, 45);
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(5, 8);
            notifyPopupStatus(`☕ 阶段防风控休眠 (${remainingSec}s)...`);

            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && token === currentStepToken) {
                    notifyPopupStatus(`☕ 阶段防风控休眠 (${remainingSec}s)...`);
                } else if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
            }, 1000);

            nextStepTimer = setTimeout(() => {
                if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
                if (isRunning && token === currentStepToken) processNext();
            }, remainingSec * 1000);
            return;
        }

        // 3. 单条拟人间隔：7.0~14.0s，25% 概率额外深读停顿 3.0~6.0s
        let delay = getRandomInt(7000, 14000);
        if (Math.random() < 0.25) {
            delay += getRandomInt(3000, 6000);
        }
        notifyPopupStatus(`安全休眠 ${(delay / 1000).toFixed(1)}s (距小休 ${Math.max(1, nextRestLimit - jobsScrapedSinceRest)} 条 / 距大休 ${Math.max(1, nextDeepCooldownLimit - sessionDetailCount)} 条)`);
        nextStepTimer = setTimeout(() => {
            if (isRunning && token === currentStepToken) processNext();
        }, delay);
    }

    function goToNextPage() {
        if (!isRunning) return;
        clearAllTimers();

        const riskReason = detectMasterRiskControl();
        if (riskReason) {
            triggerMasterRiskStop(riskReason);
            return;
        }

        const nextBtn = document.querySelector('.btn-next') || document.querySelector('button.btn-next') || document.querySelector('li.btn-next');
        if (nextBtn && !nextBtn.disabled && !nextBtn.classList.contains('disabled')) {
            const token = ++currentStepToken;
            notifyPopupStatus('自动翻页中...');
            window.__51JOB_LIST_DATA__ = [];

            const waitForNewData = new Promise((resolve) => {
                pageChangeResolver = resolve;
                pageWaitTimer = setTimeout(() => {
                    pageWaitTimer = null;
                    resolve(false);
                }, 5000);
            });

            // 拟人化滚至翻页按钮再模拟真实鼠标点击
            try {
                nextBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } catch (e) {}

            nextStepTimer = setTimeout(() => {
                if (!isRunning || token !== currentStepToken) return;
                simulateRealClick(nextBtn);
            }, getRandomInt(380, 750));

            waitForNewData.then((hasApi) => {
                if (pageWaitTimer) {
                    clearTimeout(pageWaitTimer);
                    pageWaitTimer = null;
                }
                pageChangeResolver = null;
                if (!isRunning || token !== currentStepToken) return;

                const settleDelay = hasApi ? getRandomInt(900, 1600) : getRandomInt(1800, 2800);
                notifyPopupStatus(`新页面就绪，等待 ${(settleDelay / 1000).toFixed(1)}s`);
                nextStepTimer = setTimeout(() => {
                    if (isRunning && token === currentStepToken) {
                        extractListAndContinue();
                    }
                }, settleDelay);
            });
        } else {
            clearAllTimers();
            alert(`🎉 抓取完毕！已到达最后一页，共缓存 ${scrapedData.length} 条数据。`);
            isRunning = false;
            notifyPopupStatus('完毕');
        }
    }

    function startScraping() {
        if (isRunning) return;
        clearAllTimers();
        currentStepToken++;
        isRunning = true;
        extractListAndContinue();
    }

    // 监听 Popup 指令
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === '51job_start') {
            isAutoPage = request.autoScroll !== false;
            if (request.openMode) {
                openMode = request.openMode;
            }
            if (request.skipScraped !== undefined) {
                skipScraped = request.skipScraped;
            }
            isListOnlyMode = request.listOnly === true;
            shouldStopAfterCurrent = false;
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(5, 8);
            sessionDetailCount = 0;
            nextDeepCooldownLimit = getRandomInt(18, 25);
            listPagesSinceRest = 0;
            nextListPageRestLimit = getRandomInt(5, 8);
            sessionProcessedUrls.clear();
            if (!isRunning) {
                loadCache(() => {
                    startScraping();
                });
            }
        } else if (request.action === '51job_stop') {
            if (currentWaitingItem) {
                shouldStopAfterCurrent = true;
                notifyPopupStatus('将在当前职位完成后暂停...');
            } else {
                isRunning = false;
                currentStepToken++;
                clearAllTimers();
                notifyPopupStatus('已暂停');
                if (detailIframe) {
                    detailIframe.style.display = 'none';
                    detailIframe.src = 'about:blank';
                }
            }
        } else if (request.action === '51job_clear') {
            scrapedData = [];
            scrapedCompanies = [];
            scrapedIds.clear();
            sessionProcessedUrls.clear();
            chrome.storage.local.set({ '51job_companies_scraped': [] });
            saveCache();
        } else if (request.action === '51job_get_status') {
            sendResponse({ isRunning, status: isRunning ? '正在运行...' : '闲置' });
        } else if (request.action === '51JOB_DATA_RETURNED' && request.data) {
            handleMasterMessagePayload(request.data);
        }
    });

})();
