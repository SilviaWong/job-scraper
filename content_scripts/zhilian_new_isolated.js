(function () {
    'use strict';

    if (window !== window.parent) return;

    const BRIDGE_EVENT_NAME = '__zhilian_ext_bridge__';

    let isRunning = false;
    let isAutoScroll = true;
    let skipScraped = true;
    let currentList = [];
    let currentIndex = 0;
    let scrapedData = [];
    let scrapedIds = new Set();
    let blacklistedCompanies = new Set();
    let sessionProcessedIds = new Set(); // Track jobs processed in current run to prevent infinite loops
    let interceptedListJobs = new Map();
    let interceptedDetailJobs = new Map(); // Store intercepted detail JSON items
    let waitTimer = null;
    let nextStepTimer = null;
    let restCountdownTimer = null;
    let scrollPollTimer = null;
    let currentStepToken = 0;
    let isWaitingForDetail = false;
    let currentProcessingJobId = null;
    let lastIsEndPage = null;
    let jobsScrapedSinceRest = 0;
    let nextRestLimit = getRandomInt(7, 11);
    let sessionDetailCount = 0;
    let nextDeepCooldownLimit = getRandomInt(25, 35);

    function getRandomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

    function clearAllTimers() {
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (nextStepTimer) { clearTimeout(nextStepTimer); nextStepTimer = null; }
        if (restCountdownTimer) { clearInterval(restCountdownTimer); restCountdownTimer = null; }
        if (scrollPollTimer) { clearTimeout(scrollPollTimer); clearInterval(scrollPollTimer); scrollPollTimer = null; }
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

    function cleanStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join(' / ');
        return String(str).replace(/[\r\n]+/g, ' ').replace(/"/g, '""').trim();
    }

    function cleanMultiLineStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join('\n');
        return String(str).replace(/"/g, '""').trim();
    }

    function formatActiveTime(desc) {
        let activeTime = cleanStr(desc);
        if (activeTime === '刚刚活跃' || activeTime === '今日活跃' || activeTime === '在线' || activeTime === '刚刚在线') {
            const today = new Date();
            const yyyy = today.getFullYear();
            const mm = String(today.getMonth() + 1).padStart(2, '0');
            const dd = String(today.getDate()).padStart(2, '0');
            return `${yyyy}-${mm}-${dd}`;
        }
        return activeTime;
    }

    // 强健解析 script 标签中的 __INITIAL_STATE__
    function extractInitialStateObject() {
        try {
            const scripts = document.querySelectorAll('script');
            for (let s of scripts) {
                const text = s.innerHTML || s.textContent || '';
                if (text.includes('__INITIAL_STATE__')) {
                    const startIdx = text.indexOf('__INITIAL_STATE__');
                    if (startIdx !== -1) {
                        const eqIdx = text.indexOf('=', startIdx);
                        if (eqIdx !== -1) {
                            let jsonStr = text.substring(eqIdx + 1).trim();
                            if (jsonStr.endsWith(';')) jsonStr = jsonStr.slice(0, -1);
                            try {
                                return JSON.parse(jsonStr);
                            } catch (e) {
                                const lastClose = jsonStr.lastIndexOf('}');
                                if (lastClose !== -1) {
                                    try {
                                        return JSON.parse(jsonStr.substring(0, lastClose + 1));
                                    } catch (err) {}
                                }
                            }
                        }
                    }
                    // 正则提取兜底
                    const match = text.match(/__INITIAL_STATE__\s*=\s*(\{.*?\});?/s);
                    if (match) {
                        try { return JSON.parse(match[1]); } catch (e) {}
                    }
                }
            }
        } catch (e) {
            console.error('[Zhilian Scraper] extractInitialStateObject error:', e);
        }
        return null;
    }

    function extractInitialState() {
        try {
            const state = extractInitialStateObject();
            if (state) {
                const jobs = state.positionList ||
                    (state.searchResult && state.searchResult.positionList) ||
                    (state.jobList && state.jobList.list) ||
                    (state.data && state.data.list) || [];

                if (jobs.length > 0) {
                    jobs.forEach(job => {
                        const id = job.number || job.jobId || (job.position && job.position.base && job.position.base.positionId);
                        if (id) {
                            interceptedListJobs.set(String(id), job);
                        }
                    });
                    console.log(`[Zhilian Scraper] Extracted ${jobs.length} list jobs from __INITIAL_STATE__`);
                }

                const detail = state.jobDetail || state.positionDetail;
                if (detail) {
                    const detailedPosition = detail.detailedPosition || detail.position || detail;
                    const jobId = detailedPosition.number || detailedPosition.positionNumber || (detailedPosition.base && detailedPosition.base.positionNumber);
                    if (jobId) {
                        interceptedDetailJobs.set(String(jobId), detail);
                        console.log(`[Zhilian Scraper] Extracted detail for first job ${jobId} from __INITIAL_STATE__`);
                    }
                }
            }
        } catch (e) {
            console.error('[Zhilian Scraper] __INITIAL_STATE__ extraction failed', e);
        }
    }
    extractInitialState();

    function loadCache(callback) {
        chrome.storage.local.get(['zhilian_scraped_v2', 'zhilian_single_details', 'blacklisted_companies'], (res) => {
            const safeRes = (res && typeof res === 'object') ? res : {};
            scrapedData = Array.isArray(safeRes.zhilian_scraped_v2) ? safeRes.zhilian_scraped_v2 : [];
            const idSet = new Set(scrapedData.map(d => String((d && (d['职位ID'] || d.jobId)) || '')).filter(Boolean));
            if (Array.isArray(safeRes.zhilian_single_details)) {
                safeRes.zhilian_single_details.forEach(d => {
                    const id = String((d && (d['职位ID'] || d.jobId)) || '');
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
        chrome.storage.local.set({ zhilian_scraped_v2: scrapedData }, () => {
            notifyPopupCount();
            if (callback) callback();
        });

        // 将新增或更新的数据推送到本地服务器进行测试
        if (newRow) {
            JobPilotApi.fetch('/api/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify([newRow])
            }).catch(err => {
                // 如果本地服务器未开启，这里会忽略错误，不影响原有逻辑
                console.log('[zhilian Scraper] Local server sync failed (expected if not running):', err);
            });

            // https://job-dashboard-bgr.pages.dev (已注释)
            // fetch('https://job-dashboard-bgr.pages.dev/api/jobs', {
            //     method: 'POST',
            //     headers: { 'Content-Type': 'application/json' },
            //     body: JSON.stringify([newRow])
            // }).catch(err => {
            //     // 如果本地服务器未开启，这里会忽略错误，不影响原有逻辑
            //     console.log('[zhilian Scraper] Remote server sync failed (expected if not running):', err);
            // });
        }
    }

    function notifyPopupStatus(statusText) {
        try {
            chrome.runtime.sendMessage({
                action: 'zhilian_status_update',
                isRunning,
                statusText: statusText,
                count: scrapedData.length
            }).catch(() => {});
        } catch (e) {}
    }

    function notifyPopupCount() {
        try {
            chrome.runtime.sendMessage({
                action: 'zhilian_status_update',
                isRunning,
                statusText: isRunning ? '抓取中...' : '闲置',
                count: scrapedData.length
            }).catch(() => {});
        } catch (e) {}
    }

    function detectRiskControlDOM() {
        const href = location.href || '';
        if (href.includes('verify') || href.includes('captcha') || href.includes('security')) {
            return '当前页面已跳转至安全验证页';
        }
        const riskSelectors = ['.geetest_panel_box', '.geetest_wind', '#nc_1_n1z', '.nc-container', 'iframe[src*="captcha"]', 'iframe[src*="verify"]'];
        for (const sel of riskSelectors) {
            const el = document.querySelector(sel);
            if (el && (el.offsetWidth > 0 || el.offsetHeight > 0)) {
                return '检测到智联安全验证/滑块弹窗';
            }
        }
        return null;
    }

    function triggerRiskControlCircuitBreaker(reason) {
        if (!isRunning && !isWaitingForDetail) return;
        isRunning = false;
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        currentStepToken++;
        clearAllTimers();
        cancelDetailPanelReading();
        const msg = `🚨 风控熔断: ${reason || '检测到验证请求'}，已自动暂停！`;
        console.warn('[Zhilian Scraper]', msg);
        notifyPopupStatus(msg);
        showToast(`${msg} 请手动完成验证后再继续。`);
    }

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            if (request.action === 'zhilian_start') {
                isAutoScroll = request.autoScroll !== false;
                skipScraped = request.skipScraped !== false;
                if (!isRunning) {
                    clearAllTimers();
                    currentStepToken++;
                    isWaitingForDetail = false;
                    currentProcessingJobId = null;
                    jobsScrapedSinceRest = 0;
                    nextRestLimit = getRandomInt(7, 11);
                    sessionDetailCount = 0;
                    nextDeepCooldownLimit = getRandomInt(25, 35);
                    if (!skipScraped) sessionProcessedIds.clear();
                    loadCache(() => {
                        startScraping();
                    });
                }
                sendResponse({ status: 'started' });
            } else if (request.action === 'zhilian_stop') {
                isRunning = false;
                isWaitingForDetail = false;
                currentProcessingJobId = null;
                currentStepToken++;
                clearAllTimers();
                cancelDetailPanelReading();
                notifyPopupStatus('已暂停');
                sendResponse({ status: 'stopped' });
            } else if (request.action === 'zhilian_clear') {
                scrapedData = [];
                scrapedIds.clear();
                sessionProcessedIds.clear();
                lastIsEndPage = null;
            } else if (request.action === 'zhilian_get_status') {
                sendResponse({ isRunning, status: isRunning ? '正在运行...' : '闲置' });
            } else if (request.action === 'zhilian_scrape_single') {
                loadCache(() => {
                    scrapeSinglePage();
                });
            }
        });
    }

    function handleInterceptedPayload(payload) {
        if (!payload || !payload.type) return;

        if (payload.type === 'ZHILIAN_RISK_CONTROL') {
            triggerRiskControlCircuitBreaker(payload.message);
            return;
        }

        if (payload.type === 'ZHILIAN_API_CACHE_RETURNED') {
            if (Array.isArray(payload.listJobs)) {
                payload.listJobs.forEach(job => {
                    const id = job.number || job.jobId || (job.position && job.position.base && job.position.base.positionId);
                    if (id) interceptedListJobs.set(String(id), job);
                });
            }
            if (Array.isArray(payload.detailJobs)) {
                payload.detailJobs.forEach(([id, detail]) => {
                    if (id && detail) interceptedDetailJobs.set(String(id), detail);
                });
            }
            return;
        }

        if (payload.type === 'ZHILIAN_JOB_LIST') {
            const data = payload.data;
            const dataNode = data?.data?.data || data?.data || {};
            if (dataNode.isEndPage !== undefined) {
                lastIsEndPage = dataNode.isEndPage;
            }
            const jobList = dataNode.list || data?.positionList || [];

            jobList.forEach(job => {
                const id = job.number || job.jobId || (job.position && job.position.base && job.position.base.positionId);
                if (id) {
                    interceptedListJobs.set(String(id), job);
                }
            });
        } else if (payload.type === 'ZHILIAN_JOB_DETAIL') {
            const data = payload.data;
            const jobInfo = data?.data || data || {};
            const pos = jobInfo.detailedPosition || jobInfo.position || jobInfo.jobDetail?.detailedPosition || jobInfo.jobDetail?.position || jobInfo.jobDetail || jobInfo;
            const jobId = cleanStr(payload.jobId || pos.number || pos.positionNumber || (pos.base && pos.base.positionNumber) || jobInfo.number || jobInfo.positionNumber || data?.number);

            if (jobId) {
                interceptedDetailJobs.set(jobId, jobInfo);
            }

            // 仅当正在等待且 jobId 与当前卡片严格匹配时才触发，彻底杜绝张冠李戴和跳卡
            if (isRunning && isWaitingForDetail && jobId && jobId === currentProcessingJobId) {
                onDetailApiCaptured(jobInfo);
            }
        }
    }

    window.addEventListener(BRIDGE_EVENT_NAME, (event) => {
        try {
            const payload = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            handleInterceptedPayload(payload);
        } catch (e) {}
    });

    window.addEventListener('message', (event) => {
        if (event.source !== window || !event.data || !event.data.type) return;
        handleInterceptedPayload(event.data);
    });

    function requestZhilianApiCache() {
        try {
            window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_NAME, {
                detail: JSON.stringify({ type: 'ZHILIAN_REQUEST_API_CACHE' })
            }));
        } catch (e) {}
    }
    requestZhilianApiCache();

    function upsertData(jobId, row, callback) {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        const todayStr = `${yyyy}-${mm}-${dd}`;

        const existingIndex = scrapedData.findIndex(d => (d.jobId || d['职位ID']) === jobId);
        if (existingIndex >= 0) {
            const oldRow = scrapedData[existingIndex];
            row['创建时间'] = oldRow['创建时间'] || todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'zhilian';
            row.platform = 'zhilian';
            scrapedData[existingIndex] = row;
        } else {
            row['创建时间'] = todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'zhilian';
            row.platform = 'zhilian';
            scrapedData.push(row);
        }
        scrapedIds.add(jobId);
        saveCache(callback, row);
    }

    function onDetailApiCaptured(json) {
        if (!isRunning || !isWaitingForDetail) return;

        const data = json || {};
        const jobDetailData = data.jobDetail || data;
        const pos = jobDetailData.detailedPosition || jobDetailData.position || data.position || {};
        const base = pos.base || {};
        const desc = pos.desc || {};
        const workLocation = pos.workLocation || {};
        const comp = jobDetailData.detailedCompany || jobDetailData.company || data.company || {};
        const staff = pos.staff || jobDetailData.staff || data.staff || {};

        const jobId = cleanStr(
            pos.number ||
            pos.positionNumber ||
            base.positionNumber ||
            (data.data && data.data.number) ||
            (data.detailedPosition && data.detailedPosition.positionNumber) ||
            data.number
        );
        const finalJobId = jobId || currentProcessingJobId;

        if (!finalJobId || (currentProcessingJobId && finalJobId !== currentProcessingJobId)) {
            return;
        }

        // 立即锁定当前步骤状态，防止后续延迟回调重复触发 scheduleNextJob 造成跳卡
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        currentStepToken++;
        clearAllTimers();

        let row;
        if (interceptedListJobs.has(finalJobId)) {
            row = JSON.parse(JSON.stringify(interceptedListJobs.get(finalJobId)));
            row.jobDetail = json;
        } else {
            row = { ...json };
        }

        row.jobId = finalJobId;
        row.platform = 'zhilian';
        row.dataSource = 'zhilian_scraped_v2';
        row['平台'] = 'zhilian';
        row['数据来源'] = 'zhilian_scraped_v2';
        row['职位ID'] = finalJobId;

        // 全面映射结构化中文标准字段
        row['职位名称'] = cleanStr(
            pos.positionName || pos.name || base.positionName || base.name ||
            row.name || row.jobName || (row.position && row.position.base && row.position.base.positionName)
        );

        row['薪资待遇'] = cleanStr(
            pos.salary || base.salary || base.salary60 || row.salary60 || row.salary
        );

        row['工作经验'] = cleanStr(
            pos.positionWorkingExp || pos.workingExp || base.positionWorkingExp || base.workingExp || row.workingExp
        );

        row['学历要求'] = cleanStr(
            pos.education || base.education || row.education
        );

        const cityStr = [
            pos.positionWorkCity || pos.workCity || workLocation.cityName || row.workCity,
            pos.positionCityDistrict || pos.cityDistrict || workLocation.cityDistrict || row.cityDistrict
        ].filter(Boolean).join('·');
        row['工作城市'] = cityStr;
        row['工作地点'] = cityStr || cleanStr(pos.workCity || row.workCity);

        row['详细完整地址'] = cleanStr(
            pos.workAddress || workLocation.workAddress || row.workAddress
        );
        row['经度'] = pos.longitude || workLocation.longitude || '';
        row['纬度'] = pos.latitude || workLocation.latitude || '';

        row['职位描述'] = cleanMultiLineStr(
            pos.description || pos.jobDesc || desc.description || row.jobDesc
        );

        const skillsArr = (pos.skillLabel || []).map(s => s?.value || s?.name || s).filter(Boolean).concat(
            (desc.labels || []).map(s => s?.typeName || s?.name || s).filter(Boolean)
        );
        row['技能标签'] = skillsArr.length > 0 ? skillsArr.join(',') : cleanStr(row.jobSkillTags ? row.jobSkillTags.map(s => s.name || s.value).join(',') : '');

        row['公司名称'] = cleanStr(
            comp.companyShotName || comp.kgDisplayShortName || comp.companyName || comp.name || row.companyName
        );

        row['公司全称'] = cleanStr(
            comp.companyName || comp.name || row.companyName || row['公司名称']
        );

        row['公司ID'] = cleanStr(
            comp.companyNumber || pos.companyNumber || row.companyNumber
        );

        row['公司行业'] = cleanStr(
            comp.industryNameLevel || comp.industryLevel || comp.industryName || row.industryName
        );

        row['公司规模'] = cleanStr(
            comp.companySize || comp.size || row.companySize
        );

        row['融资阶段'] = cleanStr(
            comp.financingStageName || row.financingStage?.name
        );

        row['HR姓名'] = cleanStr(
            staff.staffName || row.staff?.staffName
        );

        row['HR职位'] = cleanStr(
            staff.hrJob || row.staff?.hrJob
        );

        row['HR活跃度'] = cleanStr(
            staff.hrOnlineState || staff.lastOnlineTimeText || row.staff?.hrOnlineState
        );

        row['职位链接'] = row.positionURL || `https://www.zhaopin.com/jobdetail/${finalJobId}.htm`;
        row['干净链接'] = row['职位链接'];

        row['发布时间'] = cleanStr(
            row.firstPublishTime || pos.positionPublishTime || pos.publishTime || row.publishTime
        );
        row['页面更新时间'] = cleanStr(
            pos.positionUpdateTime || pos.updateTime || pos.positionUpdateTimeText || pos.positionPublishTime || pos.publishTime || row.publishTime
        );

        sessionProcessedIds.add(String(finalJobId));
        if (currentList[currentIndex] && currentList[currentIndex].jobId === finalJobId && currentList[currentIndex].el) {
            currentList[currentIndex].el.style.outline = '2px solid #00bebd';
            currentList[currentIndex].el.style.outlineOffset = '-2px';
            currentList[currentIndex].el.style.borderRadius = '8px';
        }
        upsertData(finalJobId, row, () => {
            console.log(`✅ [已更新 ${scrapedData.length}] ${finalJobId} | ${row['职位名称']} | ${row['公司全称']} | ${row['薪资待遇']}`);
            scheduleNextJob();
        });
    }

    // 从页面 DOM 元素中提取详情数据（用于兜底或无 __INITIAL_STATE__ 的页面）
    function extractDetailFromDOM() {
        const dom = {};
        try {
            // 1. 职位标题
            const titleEl = document.querySelector('.summary-planes__title span, .summary-planes__title, h1.summary-planes__title, .job-summary h1, .job-detail-summary__title-text, .job-detail-summary__title');
            if (titleEl) dom['职位名称'] = cleanStr(titleEl.textContent);

            // 2. 薪资
            const salaryEl = document.querySelector('.summary-planes__salary, .job-summary .salary, .job-detail-summary__salary');
            if (salaryEl) dom['薪资待遇'] = cleanStr(salaryEl.textContent);

            // 3. 基础信息列表 (城市/经验/学历/性质/人数)
            const infoLis = document.querySelectorAll('.summary-planes__info li, .job-summary__info li, .job-detail-summary__info span, .job-detail-summary__tag');
            infoLis.forEach((li, index) => {
                const text = cleanStr(li.textContent);
                if (!text) return;
                if (li.querySelector?.('.workCity-link') || (index === 0 && !text.includes('年') && !text.includes('本') && !text.includes('专') && !text.includes('校招') && !text.includes('普'))) {
                    dom['工作地点'] = text;
                    const cityLink = li.querySelector?.('.workCity-link');
                    if (cityLink) {
                        const cityName = cleanStr(cityLink.textContent);
                        const distSpan = li.querySelector?.('span');
                        const distName = distSpan ? cleanStr(distSpan.textContent) : '';
                        dom['工作城市'] = [cityName, distName].filter(Boolean).join('·');
                    }
                } else if (text.includes('年') || text.includes('经验') || text.includes('应届') || text.includes('不限')) {
                    dom['工作经验'] = text;
                } else if (/本科|大专|硕士|博士|中专|高中|初中|学历/.test(text)) {
                    dom['学历要求'] = text;
                } else if (/全职|兼职|实习|校招/.test(text)) {
                    dom['工作类型'] = text;
                } else if (/招\d+人|若干/.test(text)) {
                    dom['招聘人数'] = text;
                }
            });

            // 4. 更新时间
            const timeEl = document.querySelector('.summary-planes__time, .summary-planes__other span, .job-detail-summary__time');
            if (timeEl) dom['页面更新时间'] = cleanStr(timeEl.textContent).replace(/更新时间\s*/, '');

            // 5. 技能标签
            const skillEls = document.querySelectorAll('.describtion-card__skills-item, .skills-item, .job-summary__tags span, .job-detail-summary__tags span');
            if (skillEls.length > 0) {
                dom['技能标签'] = Array.from(skillEls).map(el => cleanStr(el.textContent)).filter(Boolean).join(',');
            }

            // 6. 职位描述
            const descEl = document.querySelector('.describtion-card__detail-content, .job-detail-content, .describtion-card, .job-detail-card__body, .job-detail-modules__detail');
            if (descEl) dom['职位描述'] = cleanMultiLineStr(descEl.innerText);

            // 7. 详细地址
            const addrEl = document.querySelector('.address-info__bubble, .job-address, .address-info__content, .job-detail-address__content, .job-detail-address__bubble');
            if (addrEl) dom['详细完整地址'] = cleanStr(addrEl.textContent);

            // 8. 公司信息卡片
            const compNameEl = document.querySelector('.company-info__name, .company-name, .job-detail-summary__company-name');
            if (compNameEl) {
                dom['公司名称'] = cleanStr(compNameEl.textContent);
                dom['公司全称'] = cleanStr(compNameEl.textContent);
                const href = compNameEl.getAttribute('href') || '';
                const m = href.match(/companydetail\/([A-Za-z0-9]+)/);
                if (m) dom['公司ID'] = m[1];
            }

            // 9. 公司规模/行业/融资
            const compDescEl = document.querySelector('.company-info__desc');
            if (compDescEl) {
                const descText = cleanStr(compDescEl.textContent);
                const parts = descText.split(/[\s·]+/).filter(Boolean);
                parts.forEach(part => {
                    if (/人$/.test(part) || /人以上$/.test(part) || /少于\d+人/.test(part)) {
                        dom['公司规模'] = part;
                    } else if (/融资|未融资|上市|不需要融资|天使轮|A轮|B轮|C轮|D轮/.test(part)) {
                        dom['融资阶段'] = part;
                    } else if (!dom['公司行业'] && part !== '已审核' && part !== '未审核') {
                        dom['公司行业'] = part;
                    }
                });
            }

            // 10. 工商信息
            const bizItems = document.querySelectorAll('.company-info__business-item');
            bizItems.forEach(item => {
                const label = cleanStr(item.querySelector('.company-info__business-label')?.textContent);
                const value = cleanStr(item.querySelector('.company-info__business-value')?.textContent);
                if (!label || !value) return;
                if (label.includes('企业名称')) dom['公司全称'] = value;
                else if (label.includes('法人代表') || label.includes('法定代表人')) dom['法定代表人'] = value;
                else if (label.includes('企业类型')) dom['企业类型'] = value;
                else if (label.includes('经营状态')) dom['经营状态'] = value;
                else if (label.includes('成立时间') || label.includes('成立日期')) dom['成立日期'] = value;
                else if (label.includes('注册资本') || label.includes('注册资金')) dom['注册资金'] = value;
            });

        } catch (e) {
            console.error('[Zhilian Scraper] extractDetailFromDOM error:', e);
        }
        return dom;
    }

    async function scrapeSinglePage() {
        try {
            const m = location.href.match(/\/jobdetail\/([^.?#]+)\.htm/) || location.href.match(/(CC[0-9A-Za-z]+)\.htm/);
            const jobId = m ? (m[1] || m[0].replace('.htm', '')) : `ID_${Date.now()}`;

            const initialState = extractInitialStateObject();
            const domData = extractDetailFromDOM();

            const row = {
                '职位ID': jobId,
                '平台': 'zhilian',
                '数据来源': 'zhilian_scraped_v2', // 统一使用新版处理逻辑
                'platform': 'zhilian',
                'dataSource': 'zhilian_scraped_v2',
                '抓取时间': new Date().toLocaleString(),
                '职位链接': location.href.split('?')[0],
                '干净链接': location.href.split('?')[0]
            };

            // 1. 如果有 initialState，优先提取结构化 JSON 数据
            if (initialState) {
                if (initialState.jobDetail) {
                    row.jobDetail = initialState.jobDetail;
                } else {
                    row.jobDetail = initialState;
                }

                const jobDetail = initialState.jobDetail || initialState;
                const pos = jobDetail.detailedPosition || jobDetail.position || {};
                const base = pos.base || {};
                const desc = pos.desc || {};
                const comp = jobDetail.detailedCompany || jobDetail.company || {};
                const staff = pos.staff || jobDetail.staff || {};
                const biz = initialState.companyExtDetail?.businessInformation?.businessInformationData || {};

                row['职位名称'] = cleanStr(pos.positionName || pos.name || base.positionName || base.name);
                row['薪资待遇'] = cleanStr(pos.salary || base.salary || base.salary60);
                row['工作经验'] = cleanStr(pos.positionWorkingExp || pos.workingExp || base.positionWorkingExp || base.workingExp);
                row['学历要求'] = cleanStr(pos.education || base.education);
                row['工作城市'] = [pos.positionWorkCity || pos.workCity || pos.workLocation?.cityName, pos.positionCityDistrict || pos.cityDistrict || pos.workLocation?.cityDistrict].filter(Boolean).join('·');
                row['工作地点'] = row['工作城市'] || cleanStr(pos.workCity);
                row['详细完整地址'] = cleanStr(pos.workAddress || pos.workLocation?.workAddress);
                row['经度'] = pos.longitude || pos.workLocation?.longitude || '';
                row['纬度'] = pos.latitude || pos.workLocation?.latitude || '';
                row['职位描述'] = cleanMultiLineStr(pos.description || pos.jobDesc || desc.description);
                row['技能标签'] = (pos.skillLabel || []).map(s => s?.value || s?.name || s).filter(Boolean).join(',') ||
                                  (desc.labels || []).map(s => s?.typeName || s?.name || s).filter(Boolean).join(',');
                row['公司名称'] = cleanStr(comp.companyShotName || comp.kgDisplayShortName || comp.companyName || comp.name || pos.companyName);
                row['公司全称'] = cleanStr(comp.companyName || comp.name || biz.registeredName || pos.companyName);
                row['公司ID'] = cleanStr(comp.companyNumber || pos.companyNumber);
                row['公司行业'] = cleanStr(comp.industryNameLevel || comp.industryLevel || comp.industryName);
                row['公司规模'] = cleanStr(comp.companySize || comp.size);
                row['融资阶段'] = cleanStr(comp.financingStageName);
                row['公司福利'] = (pos.welfareTags || []).filter(Boolean).join(',');
                row['HR姓名'] = cleanStr(staff.staffName);
                row['HR职位'] = cleanStr(staff.hrJob);
                row['HR活跃度'] = cleanStr(staff.hrOnlineState || staff.lastOnlineTimeText);
                row['法定代表人'] = cleanStr(biz.legalPerson);
                row['企业类型'] = cleanStr(biz.epType);
                row['成立日期'] = cleanStr(biz.createDate);
                row['经营状态'] = cleanStr(biz.epStatus);
                row['注册资金'] = cleanStr(biz.registeredCapital);
                row['统一社会信用代码'] = cleanStr(biz.epCertNo);
                row['页面更新时间'] = cleanStr(pos.positionPublishTime || pos.publishTime);
                row['发布时间'] = cleanStr(pos.positionPublishTime || pos.publishTime);
            }

            // 2. 用 DOM 提取的数据对缺失字段进行兜底补全（当 initialState 缺失或为空时生效）
            for (let [k, v] of Object.entries(domData)) {
                if (!row[k] && v) {
                    row[k] = v;
                }
            }

            // 基础校验
            if (!row['职位名称'] && !row['公司名称']) {
                console.warn('[Zhilian Scraper] 未能从详情页提取到有效职位名称与公司信息');
            }

            const compNumber = row['公司ID'] || (initialState?.jobDetail?.detailedCompany?.companyNumber) || '';
            const baseCompData = compNumber ? {
                ...(initialState?.companyExtDetail || {}),
                companyNumber: compNumber,
                '公司ID': compNumber,
                companyName: row['公司全称'] || row['公司名称'],
                '公司名称': row['公司名称'] || '',
                '公司全称': row['公司全称'] || row['公司名称'] || '',
                legalPerson: row['法定代表人'] || '',
                '法定代表人': row['法定代表人'] || '',
                epType: row['企业类型'] || '',
                '企业类型': row['企业类型'] || '',
                createDate: row['成立日期'] || '',
                '成立日期': row['成立日期'] || '',
                epStatus: row['经营状态'] || '',
                '经营状态': row['经营状态'] || '',
                registeredCapital: row['注册资金'] || '',
                '注册资金': row['注册资金'] || '',
                epCertNo: row['统一社会信用代码'] || '',
                '统一社会信用代码': row['统一社会信用代码'] || '',
                platform: 'zhilian',
                '平台': 'zhilian',
                sourcePlatform: '智联',
                dataSource: 'zhilian_single_details_company_card',
                '数据来源': 'zhilian_single_details_company_card',
                '抓取时间': row['抓取时间'] || new Date().toLocaleString(),
                url: row['职位链接'] || ''
            } : null;

            const rowToSync = {
                ...row,
                companyCard: baseCompData
            };

            // 1. 独立推送职位详情到本地服务（不受 chrome.storage.local 读写异常影响）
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
                } catch (err) {
                    console.log('[Zhilian Scraper] Local server job detail sync failed:', err);
                    return { synced: false, error: err && err.message ? err.message : String(err) };
                }
            })();

            // 2. 独立写入扩展本地存储（带 lastError 保护与超时兜底）
            const storageSavePromise = new Promise((resolve) => {
                let settled = false;
                const done = (r) => { if (!settled) { settled = true; clearTimeout(tid); resolve(r); } };
                const tid = setTimeout(() => done({ saved: false, error: 'timeout' }), 6000);
                try {
                    chrome.storage.local.get([
                        'zhilian_single_details',
                        'zhilian_enrichment_cache',
                        'zhilian_company_cache'
                    ], (res) => {
                        if (chrome.runtime && chrome.runtime.lastError) {
                            done({ saved: false, error: chrome.runtime.lastError.message });
                            return;
                        }
                        try {
                            res = (res && typeof res === 'object') ? res : {};
                            const list = Array.isArray(res.zhilian_single_details) ? res.zhilian_single_details : [];
                            const idx = list.findIndex(item => item && item['职位ID'] === jobId);
                            if (idx >= 0) {
                                list[idx] = row;
                            } else {
                                list.push(row);
                            }

                            let cache = (res.zhilian_enrichment_cache && typeof res.zhilian_enrichment_cache === 'object') ? res.zhilian_enrichment_cache : {};
                            let companyCache = (res.zhilian_company_cache && typeof res.zhilian_company_cache === 'object') ? res.zhilian_company_cache : {};
                            let cacheUpdated = false;
                            let companyCacheUpdated = false;

                            if (initialState && initialState.jobDeliverList && Array.isArray(initialState.jobDeliverList)) {
                                initialState.jobDeliverList.forEach(jobItem => {
                                    const recJobId = jobItem.number || jobItem.positionNumber;
                                    if (recJobId) {
                                        cache[recJobId] = jobItem;
                                        cacheUpdated = true;
                                    }
                                });
                            }

                            if (compNumber && baseCompData) {
                                const existingComp = companyCache[compNumber] || {};
                                companyCache[compNumber] = { ...existingComp, ...baseCompData };
                                companyCacheUpdated = true;
                            }

                            let toSet = { 'zhilian_single_details': list };
                            if (cacheUpdated) toSet.zhilian_enrichment_cache = cache;
                            if (companyCacheUpdated) toSet.zhilian_company_cache = companyCache;

                            chrome.storage.local.set(toSet, () => {
                                if (cacheUpdated && typeof JobPilotApi !== 'undefined' && typeof JobPilotApi.fetch === 'function') {
                                    JobPilotApi.fetch('/api/zhilian-cache', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify(cache)
                                    }).catch(() => {});
                                }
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
            showToast(serverResult.synced
                ? `✅ 智联职位【${row['职位名称'] || jobId}】已成功解析并同步！`
                : `⚠️ 智联职位【${row['职位名称'] || jobId}】已解析，但本地看板同步失败`);

            const isExpired = Boolean(
                (serverResult.data && serverResult.data.stats && serverResult.data.stats.expiredCount > 0) ||
                (!row['公司全称'] && !row['职位名称'] && !row['公司名称']) ||
                /停止招聘|职位已失效|职位已关闭|已下线/.test(String(row['招聘状态'] || ''))
            );
            try {
                chrome.runtime.sendMessage({
                    action: 'JOB_DETAIL_SYNCED',
                    payload: {
                        platform: '智联',
                        jobId: String(jobId),
                        title: row['职位名称'] || '',
                        companyName: row['公司全称'] || row['公司名称'] || '',
                        serverSynced: serverResult.synced,
                        isExpired,
                        error: serverResult.error || null
                    }
                }).catch(() => {});
            } catch (e) {}

            return { serverSynced: serverResult.synced, isExpired };

        } catch (err) {
            console.error('[Zhilian Scraper] 抓取详情页时报错:', err);
            showToast('❌ 抓取报错: ' + err.message);
            return { serverSynced: false, isExpired: false };
        }
    }

    function showToast(msg) {
        const div = document.createElement('div');
        div.textContent = msg;
        div.style.cssText = `
            position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
            background: #00c2b3; color: white; padding: 12px 24px;
            border-radius: 8px; z-index: 9999999; font-size: 15px; font-weight: bold; pointer-events: none;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2); transition: opacity 0.5s;
        `;
        document.body.appendChild(div);
        setTimeout(() => {
            div.style.opacity = '0';
            setTimeout(() => div.remove(), 500);
        }, 3000);
    }

    // 拟人化右侧详情面板阅读滚动（随机 2~3 次平滑滚动）
    let detailReadSession = null;
    let detailReadSeq = 0;

    function cancelDetailPanelReading() {
        if (detailReadSession) {
            detailReadSession.cancelled = true;
            detailReadSession = null;
        }
    }

    function findZhilianDetailScrollContainer() {
        const detailNode = document.querySelector('.job-detail-modules__detail, .describtion-card__detail-content, .job-detail-card__body, .job-detail-content');
        let node = detailNode;
        while (node && node !== document.body) {
            if (node.scrollHeight - node.clientHeight > 20) {
                try {
                    const oy = getComputedStyle(node).overflowY;
                    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node;
                } catch (e) {}
            }
            node = node.parentElement;
        }
        return null;
    }

    function simulateDetailPanelScroll(initialDelay = getRandomInt(800, 1400)) {
        cancelDetailPanelReading();
        const session = { id: ++detailReadSeq, cancelled: false };
        detailReadSession = session;
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        (async () => {
            await sleep(initialDelay);
            if (!isRunning || detailReadSession !== session || session.cancelled) return;
            const container = findZhilianDetailScrollContainer();
            if (!container) return;

            const scrollCount = getRandomInt(2, 3);
            for (let i = 0; i < scrollCount; i++) {
                if (!isRunning || detailReadSession !== session || session.cancelled || !container.isConnected) return;
                const remaining = (container.scrollHeight - container.clientHeight) - container.scrollTop;
                if (remaining <= 8) return;
                const delta = (i > 0 && container.scrollTop > 120 && Math.random() < 0.15)
                    ? -getRandomInt(80, 160)
                    : Math.min(remaining, getRandomInt(180, 360));
                if (typeof container.scrollBy === 'function') {
                    container.scrollBy({ top: delta, behavior: 'smooth' });
                } else {
                    container.scrollTop += delta;
                }
                if (i < scrollCount - 1) await sleep(getRandomInt(650, 1400));
            }
        })().catch(() => {});
    }

    function simulateRealClick(element) {
        if (!element) return;
        let clientX = getRandomInt(150, 380);
        let clientY = getRandomInt(200, 560);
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
            }, getRandomInt(18, 45));
        } catch (e) {
            try { element.click(); } catch (err) {}
        }
    }

    function buildListLookupIndex() {
        const byTitleComp = new Map();
        const byTitle = new Map();
        for (const [id, job] of interceptedListJobs.entries()) {
            const rawTitle = job.name || job.jobName || (job.position && job.position.base && job.position.base.positionName) || '';
            const rawComp = job.companyName || (job.company && job.company.name) || '';
            const tKey = rawTitle.replace(/\s+/g, '');
            const cKey = rawComp.replace(/\s+/g, '');
            if (!tKey) continue;
            if (cKey) {
                const tc = `${tKey}|${cKey}`;
                if (!byTitleComp.has(tc)) byTitleComp.set(tc, []);
                byTitleComp.get(tc).push(id);
            }
            if (!byTitle.has(tKey)) byTitle.set(tKey, []);
            byTitle.get(tKey).push(id);
        }
        return { byTitleComp, byTitle };
    }

    function collectJobsFromDOM() {
        const seen = new Set();
        const list = [];
        const { byTitleComp, byTitle } = buildListLookupIndex();

        // 1. 优先获取主列表内的职位卡片，保证从上到下的顺序
        const allCards = document.querySelectorAll('.job-list-panel .job-card, .job-card, .position-list-item');

        if (allCards.length > 0) {
            allCards.forEach(card => {
                if (!(card.offsetWidth || card.offsetHeight || card.getClientRects().length)) return;

                let targetLink = card.querySelector('a');
                let jobId = null;

                // 尝试从卡片内的链接提取 jobId
                const links = card.querySelectorAll('a');
                for (let link of links) {
                    const href = link.getAttribute('href') || link.dataset.savedHref || '';
                    const m = href.match(/(CCL\d+J\d+)|(CC\d+J\d+)/) || href.match(/\/jobdetail\/([^.?#]+)/);
                    if (m) {
                        jobId = m[1] || m[2] || m[3];
                        targetLink = link;
                        break;
                    }
                }

                const titleEl = card.querySelector('.job-card__title-clamp .vue-clamp__text[aria-label], .job-card__title-main, .vue-clamp__text, .job-card__name, .jobinfo__name');
                const titleText = cleanStr(titleEl ? (titleEl.getAttribute('aria-label') || titleEl.textContent) : '');
                const compEl = card.querySelector('.job-card__company-name, .company-name');
                const compText = cleanStr(compEl ? (compEl.getAttribute('title') || compEl.textContent) : '');

                // O(1) 索引匹配：优先用完整标题+公司名匹配，回退仅标题匹配（避免整卡 innerText 触发重排）
                if (!jobId && titleText) {
                    const tKey = titleText.replace(/\s+/g, '');
                    const cKey = compText.replace(/\s+/g, '');
                    const candidates = (cKey && byTitleComp.get(`${tKey}|${cKey}`)) || byTitle.get(tKey) || [];
                    for (const cid of candidates) {
                        if (!seen.has(cid)) {
                            jobId = cid;
                            break;
                        }
                    }
                }

                if (jobId && !seen.has(jobId)) {
                    seen.add(jobId);
                    const listObj = interceptedListJobs.get(String(jobId));
                    const companyName = compText || cleanStr(listObj && (listObj.companyName || (listObj.company && listObj.company.name)));
                    list.push({ jobId: String(jobId), el: card, link: targetLink || card, jobName: titleText, companyName });
                }
            });
        } else {
            document.querySelectorAll('a').forEach(link => {
                if (!(link.offsetWidth || link.offsetHeight || link.getClientRects().length)) return;
                const href = link.getAttribute('href') || link.dataset.savedHref || '';
                const m = href.match(/(CCL\d+J\d+)|(CC\d+J\d+)/) || href.match(/\/jobdetail\/([^.?#]+)/);
                const jobId = m ? (m[1] || m[2] || m[3]) : null;
                if (jobId && !seen.has(jobId)) {
                    seen.add(jobId);
                    let el = link.closest('[class*="item"], [class*="card"], [class*="box"]') || link;
                    list.push({ jobId: String(jobId), el: el, link: link, jobName: '', companyName: '' });
                }
            });
        }

        return list;
    }

    function isJobUnprocessed(job) {
        const idStr = String(job.jobId);
        if (sessionProcessedIds.has(idStr)) return false;
        if (skipScraped && scrapedIds.has(idStr)) {
            sessionProcessedIds.add(idStr);
            return false;
        }
        if (job.companyName && isCompanyBlacklisted(job.companyName)) {
            sessionProcessedIds.add(idStr);
            console.log(`[Zhilian Scraper] 🚫 跳过黑名单企业职位: 【${job.companyName}】${job.jobName || idStr}`);
            return false;
        }
        return true;
    }

    function startScraping() {
        clearAllTimers();
        isWaitingForDetail = false;
        currentProcessingJobId = null;

        const riskReason = detectRiskControlDOM();
        if (riskReason) {
            triggerRiskControlCircuitBreaker(riskReason);
            return;
        }

        if (interceptedListJobs.size === 0) {
            requestZhilianApiCache();
        }

        const allJobs = collectJobsFromDOM();
        if (allJobs.length === 0) {
            alert('未发现职位卡片！请先搜索职位，等列表加载完毕后再开始。');
            isRunning = false;
            notifyPopupStatus('出错: 未发现职位卡片');
            return;
        }

        currentList = allJobs.filter(isJobUnprocessed);
        currentIndex = 0;
        isRunning = true;

        if (currentList.length === 0) {
            if (isAutoScroll) { loadMoreByScroll(); }
            else {
                alert('当前所有可见职位已被过滤（或已抓取完毕）！');
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        processNext();
    }

    function processNext() {
        if (!isRunning) return;
        clearAllTimers();
        cancelDetailPanelReading();

        const riskReason = detectRiskControlDOM();
        if (riskReason) {
            triggerRiskControlCircuitBreaker(riskReason);
            return;
        }

        if (currentIndex >= currentList.length) {
            isWaitingForDetail = false;
            currentProcessingJobId = null;
            if (isAutoScroll) { loadMoreByScroll(); }
            else { alert('🎉 本批职位全部抓完！'); isRunning = false; notifyPopupStatus('完毕'); }
            return;
        }

        const job = currentList[currentIndex];
        const stepToken = ++currentStepToken;
        isWaitingForDetail = true;
        currentProcessingJobId = job.jobId;
        if (job.el && job.el.style) {
            job.el.style.outline = '2px solid #f59e0b';
            job.el.style.outlineOffset = '-2px';
            job.el.style.borderRadius = '8px';
        }
        notifyPopupStatus(`正在处理第 ${currentIndex + 1}/${currentList.length}: ${job.jobName || job.jobId}`);

        try {
            job.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch (e) { }

        waitTimer = setTimeout(() => {
            if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

            // 仅首卡且已截获详情缓存时直接读取并模拟阅读滚动
            if (currentIndex === 0) {
                const cachedDetail = interceptedDetailJobs.get(job.jobId);
                if (cachedDetail) {
                    simulateDetailPanelScroll(400);
                    onDetailApiCaptured(cachedDetail);
                    return;
                }
            }

            try {
                const clickTarget = job.el.querySelector('.job-card__title-main, .job-card__title-row, .vue-clamp__text, .job-card__name, .jobinfo__name') || job.el;
                simulateRealClick(clickTarget);
            } catch (e) { }

            simulateDetailPanelScroll(getRandomInt(1000, 1650));

            waitTimer = setTimeout(() => {
                if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

                const lastCheck = interceptedDetailJobs.get(job.jobId);
                if (lastCheck) {
                    onDetailApiCaptured(lastCheck);
                    return;
                }

                // 兜底策略：从右侧详情 DOM 提取
                const domDetail = extractDetailFromDOM();
                if (domDetail && (domDetail['职位名称'] || domDetail['职位描述'])) {
                    console.log(`[Zhilian] Detail API not captured for ${job.jobId}, using DOM fallback.`);
                    isWaitingForDetail = false;
                    currentProcessingJobId = null;
                    currentStepToken++;
                    clearAllTimers();
                    sessionProcessedIds.add(job.jobId);

                    const row = {
                        jobId: job.jobId,
                        platform: 'zhilian',
                        dataSource: 'zhilian_scraped_v2',
                        '平台': 'zhilian',
                        '数据来源': 'zhilian_scraped_v2',
                        '职位ID': job.jobId,
                        '职位链接': `https://www.zhaopin.com/jobdetail/${job.jobId}.htm`,
                        '干净链接': `https://www.zhaopin.com/jobdetail/${job.jobId}.htm`,
                        ...domDetail
                    };
                    if (interceptedListJobs.has(job.jobId)) {
                        const listJob = interceptedListJobs.get(job.jobId);
                        row['公司全称'] = row['公司全称'] || listJob.companyName || (listJob.company && listJob.company.name) || '';
                        row['公司名称'] = row['公司名称'] || row['公司全称'];
                        row['职位名称'] = row['职位名称'] || listJob.name || listJob.jobName || '';
                        row['薪资待遇'] = row['薪资待遇'] || listJob.salary60 || listJob.salary || '';
                        row['发布时间'] = row['发布时间'] || listJob.firstPublishTime || listJob.publishTime || '';
                    }
                    upsertData(job.jobId, row, () => {
                        scheduleNextJob();
                    });
                    return;
                }

                console.warn(`[Zhilian] Detail API not captured for ${job.jobId}, skipping.`);
                isWaitingForDetail = false;
                currentProcessingJobId = null;
                sessionProcessedIds.add(job.jobId);
                scheduleNextJob();
            }, getRandomInt(3800, 5000));
        }, getRandomInt(700, 1150));
    }

    function scheduleNextJob() {
        if (!isRunning) return;
        clearAllTimers();
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        const token = ++currentStepToken;
        currentIndex++;
        jobsScrapedSinceRest++;
        sessionDetailCount++;

        if (currentIndex >= currentList.length) {
            if (isAutoScroll) {
                nextStepTimer = setTimeout(() => {
                    if (isRunning && token === currentStepToken) loadMoreByScroll();
                }, getRandomInt(1400, 2200));
            } else {
                alert('🎉 本批职位全部抓完！');
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        // 深度冷却：每抓 25~35 条休眠 120~180s
        if (sessionDetailCount >= nextDeepCooldownLimit) {
            sessionDetailCount = 0;
            nextDeepCooldownLimit = getRandomInt(25, 35);
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(7, 11);

            let remainingSec = getRandomInt(120, 180);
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
                if (restCountdownTimer) { clearInterval(restCountdownTimer); restCountdownTimer = null; }
                if (isRunning && token === currentStepToken) processNext();
            }, remainingSec * 1000);
            return;
        }

        // 阶段小休：每抓 7~11 条休眠 18~32s
        if (jobsScrapedSinceRest >= nextRestLimit) {
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(7, 11);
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
                if (restCountdownTimer) { clearInterval(restCountdownTimer); restCountdownTimer = null; }
                if (isRunning && token === currentStepToken) processNext();
            }, remainingSec * 1000);
            return;
        }

        // 单条间隔：3.2~6.2s，20% 概率额外深读停顿
        let delay = getRandomInt(3200, 6200);
        if (Math.random() < 0.2) {
            delay += getRandomInt(1800, 3500);
        }
        notifyPopupStatus(`安全休眠 ${(delay / 1000).toFixed(1)}s`);
        nextStepTimer = setTimeout(() => {
            if (isRunning && token === currentStepToken) processNext();
        }, delay);
    }

    function findListScrollContainer() {
        const panel = document.querySelector('.job-list-panel');
        if (!panel) return null;
        let node = panel;
        while (node && node !== document.body) {
            if (node.scrollHeight - node.clientHeight > 20) {
                try {
                    const oy = getComputedStyle(node).overflowY;
                    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node;
                } catch (e) {}
            }
            node = node.parentElement;
        }
        return null;
    }

    function loadMoreByScroll() {
        clearAllTimers();
        cancelDetailPanelReading();
        const token = ++currentStepToken;
        notifyPopupStatus(`正在滚动加载新职位...`);

        let attempts = 0;
        const stepScroll = () => {
            if (!isRunning || token !== currentStepToken) return;
            attempts++;

            const scrollBox = findListScrollContainer();
            const delta = getRandomInt(450, 850);
            if (scrollBox) {
                if (typeof scrollBox.scrollBy === 'function') {
                    scrollBox.scrollBy({ top: delta, behavior: 'smooth' });
                } else {
                    scrollBox.scrollTop += delta;
                }
            } else {
                window.scrollBy({ top: delta, behavior: 'smooth' });
            }

            const nextBtn = Array.from(document.querySelectorAll('button, a')).find(el =>
                el.innerText && el.innerText.trim() === '下一页' &&
                !el.disabled &&
                !el.classList.contains('soupager__btn--disable') &&
                !el.classList.contains('disabled') &&
                !el.classList.contains('is-disabled') &&
                !el.classList.contains('ant-pagination-disabled')
            );

            if (attempts === 1 && nextBtn) {
                simulateRealClick(nextBtn);
            }

            const newJobs = collectJobsFromDOM().filter(isJobUnprocessed);
            if (newJobs.length > 0) {
                const wait = getRandomInt(1800, 3000);
                notifyPopupStatus(`发现 ${newJobs.length} 个新职位，等待 ${(wait / 1000).toFixed(1)}s`);
                nextStepTimer = setTimeout(() => {
                    if (isRunning && token === currentStepToken) startScraping();
                }, wait);
                return;
            }

            if (attempts >= 12 && (lastIsEndPage === 1 || attempts >= 20)) {
                alert(`🎉 抓取完毕！已滚动至列表末尾，共缓存 ${scrapedData.length} 条数据。`);
                isRunning = false;
                notifyPopupStatus('完毕');
                return;
            }

            scrollPollTimer = setTimeout(stepScroll, getRandomInt(900, 1500));
        };

        scrollPollTimer = setTimeout(stepScroll, getRandomInt(600, 1000));
    }

    function injectFloatingButton() {
        if (document.getElementById('zhilian-detail-scraper-btn')) return;
        const btn = document.createElement('button');
        btn.id = 'zhilian-detail-scraper-btn';
        btn.innerHTML = '⚡ 重新抓取本页职位';
        btn.style.cssText = `
            position: fixed;
            bottom: 80px;
            right: 25px;
            z-index: 999999;
            background: linear-gradient(135deg, #00c2b3 0%, #009688 100%);
            color: #ffffff;
            border: none;
            padding: 10px 18px;
            border-radius: 24px;
            font-size: 14px;
            font-weight: bold;
            box-shadow: 0 4px 15px rgba(0, 194, 179, 0.4);
            cursor: pointer;
            transition: all 0.3s ease;
            outline: none;
        `;
        btn.onmouseover = () => { btn.style.transform = 'translateY(-2px) scale(1.05)'; };
        btn.onmouseout = () => { btn.style.transform = 'translateY(0) scale(1)'; };
        btn.onclick = () => {
            btn.innerHTML = '⏳ 抓取中...';
            scrapeSinglePage();
            setTimeout(() => {
                btn.innerHTML = '✅ 抓取完成';
                setTimeout(() => { btn.innerHTML = '⚡ 重新抓取本页职位'; }, 2000);
            }, 1000);
        };
        document.body.appendChild(btn);
    }

    const isJobDetailPage = location.pathname.includes('/jobdetail/') ||
        (location.host === 'jobs.zhaopin.com' && /\.htm$/i.test(location.pathname));

    if (isJobDetailPage) {
        setTimeout(async () => {
            injectFloatingButton();
            await scrapeSinglePage();

            const scheduleZhilianClose = (delayMs) => {
                const finalDelay = (delayMs && delayMs > 0) ? delayMs : (Math.floor(Math.random() * (4200 - 2000 + 1)) + 2000);
                setTimeout(() => {
                    window.close();
                    try {
                        chrome.runtime.sendMessage({ action: 'close_current_tab' }).catch(() => {});
                    } catch (e) { }
                }, finalDelay);
            };

            if (location.href.includes('auto_close=1')) {
                const match = location.href.match(/[?&]close_delay=(\d+)/);
                scheduleZhilianClose(match ? parseInt(match[1], 10) : 0);
            } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({ action: 'check_tab_auto_close' }, (resp) => {
                    if (chrome.runtime.lastError) return;
                    if (resp && resp.autoClose) {
                        scheduleZhilianClose(resp.closeDelay);
                    }
                });
            }
        }, 1500);
    }
})();
