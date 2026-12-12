(function () {
    'use strict';

    // ==========================================
    // LIEPIN HOME ISOLATED WORLD LOGIC (Master Mode for c.liepin.com)
    // ==========================================
    if (window !== window.top) return;

    const BRIDGE_EVENT_NAME = '__liepin_home_bridge__';

    let isRunning = false;
    let isAutoPage = true;
    let openMode = 'iframe';
    let skipScraped = true;
    let globalJobQueue = [];
    let domCardQueue = [];
    let currentCardIndex = 0;

    let scrapedData = [];
    let scrapedIds = new Set();
    let blacklistedCompanies = new Set();
    let sessionProcessedIds = new Set();
    let activeIframe = null;
    let jobsScrapedSinceRest = 0;
    let nextRestLimit = getRandomInt(8, 12);
    let sessionDetailCount = 0;
    let nextDeepCooldownLimit = getRandomInt(28, 38);
    let consecutiveErrors = 0;

    let scrapedCompanies = [];
    let scrapedCompIds = new Set();

    let currentStepToken = 0;
    let iframeTimeoutTimer = null;
    let nextStepTimer = null;
    let restCountdownTimer = null;
    let scrollPollInterval = null;
    let scrollResumeTimer = null;

    function getRandomInt(min, max) {
        return Math.floor(Math.random() * (max - min + 1)) + min;
    }

    function cleanStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join(' / ');
        return String(str).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').replace(/"/g, '""').trim();
    }

    function normalizeCompanyNameForMatch(name) {
        return cleanStr(name).replace(/[·.()\uff08\uff09\s]/g, '').toLowerCase();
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

    function clearAllTimers() {
        if (iframeTimeoutTimer) {
            clearTimeout(iframeTimeoutTimer);
            iframeTimeoutTimer = null;
        }
        if (nextStepTimer) {
            clearTimeout(nextStepTimer);
            nextStepTimer = null;
        }
        if (restCountdownTimer) {
            clearInterval(restCountdownTimer);
            restCountdownTimer = null;
        }
        if (scrollPollInterval) {
            clearInterval(scrollPollInterval);
            scrollPollInterval = null;
        }
        if (scrollResumeTimer) {
            clearTimeout(scrollResumeTimer);
            scrollResumeTimer = null;
        }
        if (window.__CURRENT_IFRAME_TIMEOUT__) {
            clearTimeout(window.__CURRENT_IFRAME_TIMEOUT__);
            window.__CURRENT_IFRAME_TIMEOUT__ = null;
        }
    }

    // 与 Background 通信 (读写数据)
    function loadCache(callback) {
        chrome.storage.local.get(['liepin_scraped_data_v1', 'liepin_single_details', 'liepin_companies_db_v1', 'blacklisted_companies'], (result) => {
            const safeRes = (result && typeof result === 'object') ? result : {};
            scrapedData = Array.isArray(safeRes['liepin_scraped_data_v1']) ? safeRes['liepin_scraped_data_v1'] : [];
            const idSet = new Set(scrapedData.map(d => String((d && (d['职位ID'] || d.jobId)) || '')).filter(Boolean));
            if (Array.isArray(safeRes['liepin_single_details'])) {
                safeRes['liepin_single_details'].forEach(d => {
                    const id = String((d && (d['职位ID'] || d.jobId)) || '');
                    if (id) idSet.add(id);
                });
            }
            scrapedIds = idSet;

            scrapedCompanies = Array.isArray(safeRes['liepin_companies_db_v1']) ? safeRes['liepin_companies_db_v1'] : [];
            scrapedCompIds = new Set(scrapedCompanies.map(c => String(c.compId)));

            const blkSet = new Set();
            if (Array.isArray(safeRes.blacklisted_companies)) {
                safeRes.blacklisted_companies.forEach(c => {
                    const name = typeof c === 'string' ? c : (c && c.companyName ? c.companyName : '');
                    const n = normalizeCompanyNameForMatch(name);
                    if (n) blkSet.add(n);
                });
            }
            blacklistedCompanies = blkSet;

            if (typeof JobPilotApi !== 'undefined' && typeof JobPilotApi.fetch === 'function') {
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
            }

            if (callback) callback();
        });
    }

    function saveCache(callback, newRow = null) {
        chrome.storage.local.set({ 'liepin_scraped_data_v1': scrapedData }, () => {
            notifyPopupStatus('已保存');
            if (callback) callback();
        });

        if (newRow) {
            newRow['平台'] = 'liepin';
            newRow['数据来源'] = 'liepin_home_data';
            newRow.platform = 'liepin';
            newRow.dataSource = 'liepin_home_data';

            JobPilotApi.fetch('/api/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify([newRow])
            }).catch(err => {
                console.log('[Liepin Scraper] Local server sync failed (expected if not running):', err);
            });

            // https://job-dashboard-bgr.pages.dev (已注释)
            // fetch('https://job-dashboard-bgr.pages.dev/api/jobs', {
            //     method: 'POST',
            //     headers: { 'Content-Type': 'application/json' },
            //     body: JSON.stringify([newRow])
            // }).catch(err => {
            //     // 如果远程服务器未开启，这里会忽略错误，不影响原有逻辑
            //     console.log('[Liepin Scraper] Remote server sync failed (expected if not running):', err);
            // });
        }
    }

    function notifyPopupStatus(statusText) {
        try {
            chrome.runtime.sendMessage({
                action: 'liepin_update_status',
                isRunning,
                status: statusText
            }).catch(() => {});
            chrome.runtime.sendMessage({
                action: 'liepin_update_count',
                count: scrapedData.length
            }).catch(() => {});
        } catch (e) {}
    }

    function upsertCompanies(comps) {
        if (!comps || comps.length === 0) return;
        let changed = false;
        let newlyAdded = [];
        comps.forEach(c => {
            if (!scrapedCompIds.has(String(c.compId))) {
                scrapedCompanies.push(c);
                scrapedCompIds.add(String(c.compId));

                const cToSync = {
                    ...c,
                    platform: 'liepin',
                    dataSource: 'liepin_companies_db_v1',
                    '平台': 'liepin',
                    '数据来源': 'liepin_companies_db_v1'
                };
                newlyAdded.push(cToSync);
                changed = true;
            }
        });
        if (changed) {
            chrome.storage.local.set({ 'liepin_companies_db_v1': scrapedCompanies });

            JobPilotApi.fetch('/api/companies', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newlyAdded)
            }).catch(err => {
                console.log('[Liepin Scraper] Local server company sync failed:', err);
            });

            // https://job-dashboard-bgr.pages.dev (已注释)
            // fetch('https://job-dashboard-bgr.pages.dev/api/companies', {
            //     method: 'POST',
            //     headers: { 'Content-Type': 'application/json' },
            //     body: JSON.stringify(newlyAdded)
            // }).catch(err => {
            //     console.log('[Liepin Scraper] Remote server sync failed (expected if not running):', err);
            // });
        }
    }

    function upsertData(jobId, row, callback) {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        const todayStr = `${yyyy}-${mm}-${dd}`;

        const existingIndex = scrapedData.findIndex(d => String(d['职位ID']) === String(jobId));
        if (existingIndex >= 0) {
            const oldRow = scrapedData[existingIndex];
            row['创建时间'] = oldRow['创建时间'] || todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'liepin';
            row.platform = 'liepin';
            scrapedData[existingIndex] = row;
        } else {
            row['创建时间'] = todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'liepin';
            row.platform = 'liepin';
            scrapedData.push(row);
        }
        scrapedIds.add(String(jobId));
        saveCache(callback, row);
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'liepin_start') {
            if (window !== window.top) return;
            isAutoPage = request.autoScroll !== false;
            if (request.openMode) {
                openMode = request.openMode;
            }
            if (request.skipScraped !== undefined) {
                skipScraped = request.skipScraped;
            }
            if (!isRunning) {
                clearAllTimers();
                currentStepToken++;
                jobsScrapedSinceRest = 0;
                nextRestLimit = getRandomInt(8, 12);
                sessionDetailCount = 0;
                nextDeepCooldownLimit = getRandomInt(28, 38);
                consecutiveErrors = 0;
                loadCache(() => {
                    startScraping();
                });
            }
        } else if (request.action === 'liepin_stop') {
            isRunning = false;
            currentStepToken++;
            clearAllTimers();
            if (activeIframe) {
                activeIframe.src = 'about:blank';
                activeIframe.remove();
                activeIframe = null;
            }
            notifyPopupStatus('已暂停');
        } else if (request.action === 'liepin_clear') {
            scrapedData = [];
            scrapedIds.clear();
            sessionProcessedIds.clear();
            scrapedCompanies = [];
            scrapedCompIds.clear();
            chrome.storage.local.set({ 'liepin_companies_db_v1': [] });
            saveCache();
        } else if (request.action === 'liepin_get_status') {
            sendResponse({ isRunning, status: isRunning ? '正在运行...' : '闲置' });
        } else if (request.action === 'LIEPIN_DATA_RETURNED' && request.data) {
            handleHomePayload(request.data);
        }
    });

    function extractQueueJobId(j) {
        if (!j || !j.job) return '';
        if (j.job.jobId != null) return String(j.job.jobId);
        if (j.job.link) {
            const m = String(j.job.link).match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
            if (m && m[1]) return m[1];
        }
        return '';
    }

    function enqueueHomeList(newList) {
        if (!Array.isArray(newList) || newList.length === 0) return 0;
        let added = 0;
        for (const j of newList) {
            const jid = extractQueueJobId(j);
            if (jid && !sessionProcessedIds.has(jid)) {
                globalJobQueue.push(j);
                sessionProcessedIds.add(jid);
                added++;
            }
        }
        return added;
    }

    function handleHomePayload(data) {
        if (!data || !data.type) return;
        if (data.type === 'LIEPIN_LIST_DATA') {
            const list = data.data || [];
            const added = enqueueHomeList(list);
            console.log(`📥 [首页隔离层] 接收到猎聘列表数据: ${list.length} 条，新增入队 ${added} 条，当前队列总计 ${globalJobQueue.length} 条`);
        } else if (data.type === 'LIEPIN_HOME_API_CACHE_RETURNED') {
            const list = data.data || [];
            const added = enqueueHomeList(list);
            if (added > 0) {
                console.log(`📥 [首页隔离层] 从拦截器缓存补回首屏列表数据: ${added} 条`);
            }
        } else if (data.type === 'LIEPIN_DETAIL_DATA') {
            handleDetailData(data.jobId, data.detailJson, data.hotCompanies);
        } else if (data.type === 'LIEPIN_DETAIL_DATA_ERROR') {
            handleDetailDataError(data.jobId, data.error);
        }
    }

    // 监听来自 liepin_home_interceptor.js 的隐蔽 CustomEvent 通道
    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            handleHomePayload(data);
        } catch (e) {}
    });

    // 保留对跨源详情 iframe (liepin_search_isolated.js -> window.parent.postMessage) 的监听
    window.addEventListener('message', (event) => {
        if (event.data && event.data.type) {
            handleHomePayload(event.data);
        }
    });

    function requestHomeApiCache() {
        try {
            window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, {
                detail: JSON.stringify({ type: 'LIEPIN_HOME_REQUEST_API_CACHE' })
            }));
        } catch (e) {}
    }
    requestHomeApiCache();

    function startScraping() {
        if (globalJobQueue.length === 0) {
            requestHomeApiCache();
        }
        const cards = Array.from(document.querySelectorAll('[data-tlg-elem-id="c_pc_home_hp_job_listcard"], [data-tlg-elem-id="c_pc_search_job_listcard"], .job-list-item, .jobCardPcContainer, [class*="jobCardPcContainer"]'));
        let missingJsonCount = 0;
        let newCardsCount = 0;

        for (let c of cards) {
            // 过滤掉页面上隐藏的无效/下线职位卡片 (display: none)
            if (c.offsetWidth === 0 && c.offsetHeight === 0) {
                continue;
            }

            let jobId = null;
            const a = c.querySelector('a[href*="/job/"], a[href*="/a/"]');
            if (a) {
                const match = a.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
                if (match) jobId = match[1];
            }
            if (!jobId && c.tagName.toLowerCase() === 'a') {
                const match = c.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
                if (match) jobId = match[1];
            }
            if (!jobId) {
                const scm = c.getAttribute('data-tlg-scm');
                if (scm && scm.includes('cid=1_')) {
                    const m = scm.match(/cid=1_([a-zA-Z0-9_]+)/);
                    if (m) jobId = m[1];
                }
            }
            if (!jobId) {
                const href = c.getAttribute('href') || (c.querySelector('a') ? c.querySelector('a').getAttribute('href') : null);
                if (href) {
                     const match = href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
                     if (match) jobId = match[1];
                }
            }

            if (jobId && !domCardQueue.find(x => String(x.jobId) === String(jobId))) {
                const jsonItem = globalJobQueue.find(j => extractQueueJobId(j) === String(jobId));
                domCardQueue.push({ card: c, jobId: String(jobId), jsonItem: jsonItem });
                newCardsCount++;
                if (!jsonItem) {
                    missingJsonCount++;
                }
            }
        }

        if (domCardQueue.length === 0) {
            if (globalJobQueue.length > 0) {
                 console.warn('[回退机制] 未在页面上找到职位卡片，回退到按 JSON 队列执行。');
                 domCardQueue = globalJobQueue.map(item => {
                     let fallbackId = item.job?.jobId;
                     if (item.job?.link) {
                         const m = item.job.link.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
                         if (m) fallbackId = m[1];
                     }
                     return {
                         jobId: String(fallbackId),
                         card: null,
                         jsonItem: item
                     };
                 });
            } else {
                 alert('未发现猎聘职位数据！请先进行职位搜索或滚动页面加载数据。');
                 isRunning = false;
                 notifyPopupStatus('出错: 无数据');
                 return;
            }
        }

        console.log(`[DOM扫描] 页面共找到 ${domCardQueue.length} 个可见职位卡片 (本次新增 ${newCardsCount} 个)，其中 ${missingJsonCount} 个缺失JSON数据。`);

        isRunning = true;
        processNext();
    }

    function processNext() {
        if (!isRunning) return;

        if (performance && performance.memory) {
            const memoryLimit = performance.memory.jsHeapSizeLimit;
            const memoryUsed = performance.memory.usedJSHeapSize;
            const usageRatio = memoryUsed / memoryLimit;
            console.log(`[内存监控] 已用: ${(memoryUsed / 1048576).toFixed(1)}MB / 上限: ${(memoryLimit / 1048576).toFixed(1)}MB (${(usageRatio * 100).toFixed(1)}%)`);

            if (usageRatio > 0.85) {
                console.log(`⚠️ 浏览器内存占用过高，即将崩溃！(${usageRatio * 100}%)。正在保存进度并自动刷新页面...`);
                isRunning = false;
                notifyPopupStatus('内存极高，自动刷新重载...');
                if (activeIframe) { activeIframe.src = "about:blank"; activeIframe.remove(); activeIframe = null; }

                chrome.storage.local.set({ 'liepin_auto_resume_v1': { autoScroll: isAutoPage } }, () => {
                    location.reload();
                });
                return;
            }
        }

        if (currentCardIndex >= domCardQueue.length) {
            if (activeIframe) { activeIframe.src = "about:blank"; activeIframe.remove(); activeIframe = null; }
            if (isAutoPage) {
                goToNextPage();
            } else {
                alert('🎉 当前可见职位抓取完毕！');
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        const currentJobData = domCardQueue[currentCardIndex];
        currentCardIndex++;

        const jobId = currentJobData.jobId;
        const targetCard = currentJobData.card;
        const jsonItem = currentJobData.jsonItem;

        if (!jsonItem) {
            console.log(`⚠️ [跳过] 职位卡片 ${jobId} 未在拦截的JSON队列中找到匹配数据，跳过。`);
            if (targetCard) {
                targetCard.style.boxShadow = '0 0 20px rgba(128, 128, 128, 0.8)';
                targetCard.style.border = '2px solid gray';
            }
            notifyPopupStatus(`跳过无数据卡片 ${currentCardIndex}/${domCardQueue.length}`);
            scheduleNextJob(true);
            return;
        }

        const job = jsonItem.job || {};
        const comp = jsonItem.comp || {};
        const rec = jsonItem.recruiter || {};

        // 黑名单企业前置跳过
        if (isCompanyBlacklisted(comp.fullCompanyName) || isCompanyBlacklisted(comp.compName)) {
            console.log(`[猎聘首页] 🚫 跳过黑名单企业职位: 【${comp.fullCompanyName || comp.compName}】${job.title}`);
            if (targetCard) {
                targetCard.style.boxShadow = '0 0 0 2px #9ca3af';
                targetCard.style.opacity = '0.6';
            }
            notifyPopupStatus(`跳过黑名单 ${currentCardIndex}/${domCardQueue.length}`);
            scheduleNextJob(true);
            return;
        }

        if (skipScraped && scrapedIds.has(String(job.jobId))) {
            console.log(`[查重跳过] 职位 ${job.jobId} 已经存在本地缓存中。`);
            notifyPopupStatus(`跳过已存在职位 ${currentCardIndex}/${domCardQueue.length}`);
            scheduleNextJob(true);
            return;
        }
        notifyPopupStatus(`正在抓取 ${currentCardIndex}/${domCardQueue.length}`);

        const detailUrl = job.link ? job.link.split('?')[0] : `https://www.liepin.com/job/${job.jobId}.shtml`;
        const isHeadhunter = String(job.jobKind) === '1';

        const row = {
            ...jsonItem,
            '平台': 'liepin',
            '职位ID': String(job.jobId),
            '职位名称': cleanStr(job.title),
            '薪资待遇': cleanStr(job.salary),
            '工作地点': cleanStr(job.dq || job.dqCityName),
            '工作经验': cleanStr(job.requireWorkYears),
            '学历要求': cleanStr(job.requireEduLevel),
            '公司名称': cleanStr(comp.compName),
            '公司全称': cleanStr(comp.fullCompanyName || comp.compName),
            '公司行业': cleanStr(comp.compIndustry),
            '公司规模': cleanStr(comp.compScale),
            '融资阶段': cleanStr(comp.compStage),
            '岗位类型_外包猎头': isHeadhunter ? '猎头/代招' : '企业直招',
            'HR姓名': cleanStr(rec.recruiterName),
            'HR职位': cleanStr(rec.recruiterTitle),
            'HR活跃度': cleanStr(rec.imShowText || (rec.imStatus ? '在线' : '')),
            '刷新时间': cleanStr(job.refreshTime),
            '职位链接': detailUrl
        };

        if (targetCard) {
            window.__CURRENT_TARGET_CARD__ = targetCard;
            targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
            targetCard.style.transition = 'all 0.3s ease';
            targetCard.style.boxShadow = '0 0 20px rgba(255, 0, 0, 0.8)';
            targetCard.style.border = '2px solid red';
            targetCard.style.transform = 'scale(1.02)';
        }

        /* 
        // 禁用猎聘的新标签页模式：
        // 猎聘网使用了基于 visibilityState 的防爬与懒加载机制。当通过打开新标签页（在后台未激活）的方式访问详情页时，
        // 猎聘的 JavaScript 会挂起，拒绝渲染职位描述 DOM 节点。导致我们的提取脚本会空等 15-25 秒最终报错失败。
        // 仅有 iframe 模式由于是嵌在当前活动页面的前台中，可以避开此懒加载限制，因此强制使用 iframe。
        if (openMode === 'new_tab') {
            chrome.runtime.sendMessage({ action: 'LIEPIN_OPEN_TAB', url: detailUrl });
            if (activeIframe) { activeIframe.src = 'about:blank'; activeIframe.remove(); activeIframe = null; }
        } else {
        */
            if (activeIframe) { activeIframe.src = 'about:blank'; activeIframe.remove(); }
            activeIframe = document.createElement('iframe');
            activeIframe.style.cssText = 'position: fixed; right: 20px; bottom: 20px; width: 600px; height: 500px; z-index: 99999999; border: 3px solid #ff9800; background: white; box-shadow: 0 0 15px rgba(0,0,0,0.3); border-radius: 8px;';
            activeIframe.src = detailUrl;
            document.body.appendChild(activeIframe);
        // }

        window.__CURRENT_PROCESSING_ROW__ = row;
        const stepToken = ++currentStepToken;

        if (iframeTimeoutTimer) clearTimeout(iframeTimeoutTimer);
        iframeTimeoutTimer = setTimeout(() => {
            if (!isRunning || stepToken !== currentStepToken) return;
            console.warn(`[超时报警] 职位 ${job.jobId} 提取失败，可能已停止招聘或触发反爬。`);
            handleDetailDataError(job.jobId);
        }, 25000);
    }

    function handleDetailData(jobId, detailJson, hotCompanies) {
        if (!isRunning) return;
        if (iframeTimeoutTimer) {
            clearTimeout(iframeTimeoutTimer);
            iframeTimeoutTimer = null;
        }
        consecutiveErrors = 0;

        const row = window.__CURRENT_PROCESSING_ROW__ || {};
        const comp = row.comp || {};
        let compsToSave = hotCompanies || [];

        let mainCompId = comp.compId;
        let mainCompLink = comp.link || '';
        let mainCompName = comp.fullCompanyName || comp.compName || '';

        if (!mainCompId && detailJson && detailJson.hiringOrganization && detailJson.hiringOrganization.sameAs) {
            mainCompLink = detailJson.hiringOrganization.sameAs;
            const match = mainCompLink.match(/\/company\/(\d+)\/?/);
            if (match) mainCompId = match[1];
            if (!mainCompName) mainCompName = detailJson.hiringOrganization.name;
        }

        if (mainCompId && mainCompName) {
            if (!mainCompLink) mainCompLink = `https://www.liepin.com/company/${mainCompId}/`;
            compsToSave.push({
                compId: String(mainCompId),
                compLink: mainCompLink,
                compName: mainCompName
            });
        }

        if (compsToSave.length > 0) {
            upsertCompanies(compsToSave);
        }

        row.jobDetailJson = detailJson;

        if (window.__CURRENT_TARGET_CARD__) {
            window.__CURRENT_TARGET_CARD__.style.boxShadow = '0 0 20px rgba(0, 255, 0, 0.8)';
            window.__CURRENT_TARGET_CARD__.style.border = '2px solid green';
        }

        upsertData(row['职位ID'], row, () => {
            console.log(`✅ [猎聘首页已抓取] ${row['职位名称'] || row['职位ID']} (含深层描述)`);
            scheduleNextJob();
        });
    }

    function handleDetailDataError(jobId, errorReason) {
        if (!isRunning) return;
        if (iframeTimeoutTimer) {
            clearTimeout(iframeTimeoutTimer);
            iframeTimeoutTimer = null;
        }

        if (errorReason === "BLOCKED_BY_CAPTCHA") {
            console.error(`🚨 [安全拦截] 职位 ${jobId} 触发了短信验证码安全拦截！`);
            isRunning = false;
            currentStepToken++;
            clearAllTimers();
            if (activeIframe) { activeIframe.src = "about:blank"; activeIframe.remove(); activeIframe = null; }
            if (window.__CURRENT_TARGET_CARD__) {
                window.__CURRENT_TARGET_CARD__.style.boxShadow = '0 0 20px rgba(255, 0, 0, 0.8)';
                window.__CURRENT_TARGET_CARD__.style.border = '2px solid red';
            }
            notifyPopupStatus('被安全拦截');
            alert("⚠️ 触发了猎聘的安全拦截（需要短信验证）！\n\n扩展程序已自动停止抓取以保护账号。请在当前页面或者新标签页中手动完成验证后，再重新开始抓取。");
            return;
        }

        if (errorReason === "OFFLINE") {
            consecutiveErrors = 0;
            console.warn(`⚠️ [猎聘跳过] 职位 ${jobId} 已暂停招聘或下线，直接跳过。`);
            if (activeIframe) { activeIframe.src = "about:blank"; activeIframe.remove(); activeIframe = null; }

            const row = window.__CURRENT_PROCESSING_ROW__ || {};
            row.jobDetailJson = { description: "该职位已暂停招聘或下线" };
            row['职位描述'] = "该职位已暂停招聘或下线";
            row['招聘状态'] = "已下线";

            if (window.__CURRENT_TARGET_CARD__) {
                window.__CURRENT_TARGET_CARD__.style.boxShadow = '0 0 20px rgba(128, 128, 128, 0.8)';
                window.__CURRENT_TARGET_CARD__.style.border = '2px solid gray';
            }

            upsertData(row['职位ID'], row, () => {
                scheduleNextJob();
            });
            return;
        }

        consecutiveErrors++;
        console.warn(`[DOM提取失败] 职位 ${jobId} 提取失败 (${consecutiveErrors}/3)，原因: ${errorReason || '超时没找到描述节点'}。`);

        if (activeIframe) {
            activeIframe.src = 'about:blank';
            activeIframe.remove();
            activeIframe = null;
        }

        if (window.__CURRENT_TARGET_CARD__) {
            window.__CURRENT_TARGET_CARD__.style.boxShadow = '0 0 20px rgba(128, 128, 128, 0.8)';
            window.__CURRENT_TARGET_CARD__.style.border = '2px solid gray';
        }

        // 连续失败 3 次才熔断停止，避免单个异常/慢页面打断整批任务
        if (consecutiveErrors >= 3) {
            isRunning = false;
            currentStepToken++;
            clearAllTimers();
            notifyPopupStatus('已暂停(连续提取异常)');
            alert(`⚠️ 连续 ${consecutiveErrors} 个职位提取超时或异常（最新：${jobId}）。\n为了防止账号被封禁，扩展程序已自动停止抓取！请检查页面状态或手动重启。`);
            return;
        }

        notifyPopupStatus(`跳过异常职位 ${jobId}，继续下一个...`);
        scheduleNextJob();
    }

    function scheduleNextJob(isFast = false) {
        if (!isRunning) return;
        const token = ++currentStepToken;

        if (isFast) {
            nextStepTimer = setTimeout(() => {
                if (isRunning && token === currentStepToken) processNext();
            }, 100);
            return;
        }

        jobsScrapedSinceRest++;
        sessionDetailCount++;

        // 1. 深度大休：每抓 28~38 条自动深度冷却 90~150s
        if (sessionDetailCount >= nextDeepCooldownLimit) {
            sessionDetailCount = 0;
            nextDeepCooldownLimit = getRandomInt(28, 38);
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(8, 12);

            let remainingSec = getRandomInt(90, 150);
            notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s)...`);
            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && token === currentStepToken) {
                    notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s)...`);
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

        // 2. 阶段小休：每抓 8~12 条休眠 18~32s
        if (jobsScrapedSinceRest >= nextRestLimit) {
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(8, 12);
            let remainingSec = getRandomInt(18, 32);
            notifyPopupStatus(`☕ 防风控休眠 (${remainingSec}s)...`);
            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && token === currentStepToken) {
                    notifyPopupStatus(`☕ 防风控休眠 (${remainingSec}s)...`);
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

        // 3. 单条拟人间隔：2.5~5.2s，20% 概率额外深读停顿
        let delay = getRandomInt(2500, 5200);
        if (Math.random() < 0.2) {
            delay += getRandomInt(1800, 3500);
        }
        notifyPopupStatus(`模拟阅读 (${(delay / 1000).toFixed(1)}s)`);
        nextStepTimer = setTimeout(() => {
            if (isRunning && token === currentStepToken) processNext();
        }, delay);
    }

    function goToNextPage() {
        clearAllTimers();
        const token = ++currentStepToken;
        notifyPopupStatus('向下滚动寻找更多数据...');
        const cardSelector = '[data-tlg-elem-id="c_pc_home_hp_job_listcard"], [data-tlg-elem-id="c_pc_search_job_listcard"], .job-list-item, .jobCardPcContainer, [class*="jobCardPcContainer"]';
        const initialDomCount = document.querySelectorAll(cardSelector).length;
        let scrollAttempts = 0;
        scrollPollInterval = setInterval(() => {
            if (!isRunning || token !== currentStepToken) {
                clearInterval(scrollPollInterval);
                scrollPollInterval = null;
                return;
            }

            // 仅检查底部加载区域文本，避免遍历全页节点
            const bottomArea = document.querySelector('.pull-up-container, [class*="pull-up"], [class*="no-more"]');
            if (bottomArea && bottomArea.textContent && bottomArea.textContent.includes('到底啦~')) {
                clearInterval(scrollPollInterval);
                scrollPollInterval = null;
                alert('🎉 页面底部显示“到底啦~”，所有数据抓取完毕！');
                isRunning = false;
                notifyPopupStatus('全部抓取完毕');
                return;
            }

            const currentDomCount = document.querySelectorAll(cardSelector).length;
            if (currentDomCount > initialDomCount) {
                clearInterval(scrollPollInterval);
                scrollPollInterval = null;
                scrollResumeTimer = setTimeout(() => {
                    if (isRunning && token === currentStepToken) {
                        startScraping();
                    }
                }, getRandomInt(1500, 2400));
                return;
            }

            window.scrollBy({ top: getRandomInt(950, 1500), behavior: 'smooth' });
            scrollAttempts++;

            if (scrollAttempts > 10) {
                clearInterval(scrollPollInterval);
                scrollPollInterval = null;
                alert('🎉 连续多次滚动未发现新数据，可能是已到底部或网络超时。');
                isRunning = false;
                notifyPopupStatus('完毕或超时');
            }
        }, 3000);
    }

    if (window === window.top) {
        chrome.storage.local.get(['liepin_auto_resume_v1'], (result) => {
            if (result && result.liepin_auto_resume_v1) {
                const resumeData = result.liepin_auto_resume_v1;
                chrome.storage.local.remove('liepin_auto_resume_v1');
                console.log("🔄 [自动续传] 检测到因内存清理触发的刷新，3秒后自动恢复抓取...");
                setTimeout(() => {
                    isAutoPage = resumeData.autoScroll;
                    sessionProcessedIds.clear();
                    if (!isRunning) {
                        loadCache(() => {
                            startScraping();
                        });
                    }
                }, 3000);
            }
        });
    }
})();
