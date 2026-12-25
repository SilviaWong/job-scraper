(function () {
    'use strict';

    if (window !== window.parent) return;

    let isRunning = false;
    let isAutoScroll = true;
    let isSkipScraped = false;
    let isListOnlyMode = false;
    let useNativeClick = true;
    let safetyMode = 'safe';
    let currentList = [];
    let currentIndex = 0;
    let scrapedData = [];
    let scrapedIds = new Set();
    let blacklistedCompanies = new Set();
    let sessionProcessedIds = new Set(); // Track jobs processed in current run to prevent infinite loops
    let interceptedListJobs = new Map();
    let interceptedDetailJobs = new Map(); // Store intercepted list JSON items
    let waitTimer = null;
    let scrollPollTimer = null;
    let restCountdownTimer = null;
    let currentStepToken = 0;
    let isWaitingForDetail = false;
    let currentProcessingJobId = null;
    let jobsScrapedSinceRest = 0;
    let nextRestLimit = getRandomInt(6, 10);
    let sessionDetailClickCount = 0;
    let nextDeepCooldownLimit = getRandomInt(25, 35);
    let scrollSessionInterceptedCount = 0;
    let scrollSessionHasNewJobs = false;
    let lastJobListHasMore = null;
    let lastJobListInterceptedTime = 0;
    let isPausedForVisibility = false;
    let visibilityResumeToken = 0;

    function getSafetyProfile() {
        if (safetyMode === 'normal') {
            return {
                restMin: 8, restMax: 14, restMsMin: 15000, restMsMax: 28000,
                deepMin: 40, deepMax: 55, deepMsMin: 90000, deepMsMax: 150000,
                delayMin: 3000, delayMax: 5500
            };
        }
        return {
            restMin: 6, restMax: 10, restMsMin: 18000, restMsMax: 35000,
            deepMin: 25, deepMax: 35, deepMsMin: 150000, deepMsMax: 240000,
            delayMin: 5000, delayMax: 9500
        };
    }

    function setFocusEmulation(enabled) {
        try {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({
                    action: 'BOSS_DEBUGGER_FOCUS_EMULATION',
                    enabled: Boolean(enabled)
                }).catch(() => {});
            }
        } catch (e) {}
    }

    function detachNativeDebugger() {
        try {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({ action: 'BOSS_DEBUGGER_DETACH' }).catch(() => {});
            }
        } catch (e) {}
    }

    function clearAllTimers() {
        if (waitTimer) {
            clearTimeout(waitTimer);
            waitTimer = null;
        }
        if (scrollPollTimer) {
            clearTimeout(scrollPollTimer);
            clearInterval(scrollPollTimer);
            scrollPollTimer = null;
        }
        if (restCountdownTimer) {
            clearInterval(restCountdownTimer);
            restCountdownTimer = null;
        }
    }

    function getRandomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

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

    // 检测 Boss 自定义加密字体私有区字符（如薪资中的 \uE031~\uE03A）
    function containsPuaChars(str) {
        return typeof str === 'string' && /[\uE000-\uF8FF]/.test(str);
    }

    // 优先使用 API 明文薪资；仅当 DOM 薪资不含 PUA 加密乱码时才作为兜底
    function pickCleanSalary(apiSalary, domSalary) {
        const apiClean = cleanStr(apiSalary);
        if (apiClean && !containsPuaChars(apiClean)) return apiClean;
        const domClean = cleanStr(domSalary);
        if (domClean && !containsPuaChars(domClean)) return domClean;
        return apiClean || '';
    }

    // 清洗技能标签中的 '+' 号（Boss 前端列表渲染会把空格编码为 '+'，如 SQL+Server）
    function cleanSkillTag(str) {
        return cleanStr(str).replace(/\+/g, ' ').replace(/\s+/g, ' ').trim();
    }

    // 安全提取 JD 描述纯文本，排除内嵌 <style> 及隐藏反爬水印（BOSS直聘 / kanzhun）
    function extractCleanDescText(descNode) {
        if (!descNode) return '';
        try {
            const rendered = typeof descNode.innerText === 'string' ? descNode.innerText.trim() : '';
            if (rendered) {
                return cleanMultiLineStr(rendered);
            }
            const clone = descNode.cloneNode(true);
            clone.querySelectorAll('style, script').forEach(el => el.remove());
            return cleanMultiLineStr(clone.textContent || '');
        } catch (e) {
            return cleanMultiLineStr(descNode.innerText || descNode.textContent || '');
        }
    }

    function extractJobIdFromRow(d) {
        if (!d || typeof d !== 'object') return '';
        return cleanStr(
            d.jobId ||
            d['职位ID'] ||
            d.encryptJobId ||
            (d.zpData && d.zpData.jobInfo && d.zpData.jobInfo.encryptId) ||
            (d.jobInfo && d.jobInfo.encryptId) ||
            (d.jobDetail && d.jobDetail.zpData && d.jobDetail.zpData.jobInfo && d.jobDetail.zpData.jobInfo.encryptId)
        );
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

    function loadCache(callback) {
        try {
            chrome.storage.local.get(['boss_scraped_v2', 'boss_single_details', 'blacklisted_companies'], (res) => {
                const storageErr = chrome.runtime && chrome.runtime.lastError;
                if (storageErr) {
                    console.warn('[Boss Scraper] loadCache 读取本地存储失败:', storageErr.message);
                }
                const safeRes = (!storageErr && res && typeof res === 'object') ? res : {};
                scrapedData = Array.isArray(safeRes.boss_scraped_v2) ? safeRes.boss_scraped_v2 : [];
                const idSet = new Set();
                scrapedData.forEach(d => {
                    const id = extractJobIdFromRow(d);
                    if (id) idSet.add(id);
                });
                if (Array.isArray(safeRes.boss_single_details)) {
                    safeRes.boss_single_details.forEach(d => {
                        const id = extractJobIdFromRow(d);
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

                // 尝试静默合并本地看板服务的黑名单（不阻塞主流程）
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
        } catch (err) {
            console.warn('[Boss Scraper] loadCache 异常:', err);
            if (callback) callback();
        }
    }

    function saveCache(callback, newRow = null) {
        chrome.storage.local.set({ boss_scraped_v2: scrapedData }, () => {
            notifyPopupCount();
            if (callback) callback();
        });

        // 将新增或更新的数据推送到本地服务器进行测试
        if (newRow) {
            JobPilotApi.fetch('/api/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify([newRow])
            }).then(r => r.json()).then(res => {
                if (res && res.changedJobs && res.changedJobs.length > 0) {
                    const c = res.changedJobs[0];
                    console.log(`%c[Job Monitor] ⚠️ 发现岗位变更: 【${c.companyName}】${c.title} -> ${c.reason || '内容更新'}`, 'color: #ea580c; font-weight: bold;');
                    if (typeof notifyPopupStatus === 'function') {
                        notifyPopupStatus(`⚠️ 岗位【${c.title}】变更: ${c.reason || '内容更新'}`);
                    }
                }
            }).catch(err => {
                // 如果本地服务器未开启，这里会忽略错误，不影响原有逻辑
                console.log('[Boss Scraper] Local server sync failed (expected if not running):', err);
            });
        }
    }

    function notifyPopupStatus(statusText) {
        try {
            chrome.runtime.sendMessage({
                action: 'boss_update_status',
                isRunning,
                status: statusText
            }).catch(() => {});
        } catch (e) {}
    }

    function notifyPopupCount() {
        try {
            chrome.runtime.sendMessage({
                action: 'boss_update_count',
                count: scrapedData.length
            }).catch(() => {});
        } catch (e) {}
    }

    // ==========================================
    // 风控/验证码检测与紧急熔断机制
    // ==========================================
    function detectRiskControlDOM() {
        const href = location.href || '';
        if (
            href.includes('/web/user/safe/verify-slider') ||
            href.includes('security-check') ||
            href.includes('/unsafe')
        ) {
            return '当前页面已跳转至安全验证页';
        }

        const riskSelectors = [
            '.dialog-account-safe',
            '#zp-verify-slider',
            '.verify-slider-container',
            '.geetest_panel_box',
            '.geetest_wind',
            'iframe[src*="verify-slider"]',
            'iframe[src*="captcha"]'
        ];
        for (const sel of riskSelectors) {
            const el = document.querySelector(sel);
            if (el && (el.offsetWidth > 0 || el.offsetHeight > 0)) {
                return '检测到安全验证/滑块弹窗';
            }
        }

        const dialogWrap = document.querySelector('.dialog-wrap, .boss-dialog, .zp-dialog');
        if (dialogWrap && (dialogWrap.offsetWidth > 0 || dialogWrap.offsetHeight > 0)) {
            const txt = dialogWrap.textContent || '';
            if (/安全验证|行为验证|访问过于频繁|请完成.*验证|异常访问/.test(txt)) {
                return '检测到风控验证弹窗';
            }
        }
        return null;
    }

    function triggerRiskControlCircuitBreaker(reason) {
        if (!isRunning && !isWaitingForDetail) return;
        isRunning = false;
        isWaitingForDetail = false;
        isPausedForVisibility = false;
        currentProcessingJobId = null;
        currentStepToken++;
        clearAllTimers();
        cancelDetailPanelReading();
        detachNativeDebugger();

        const msg = `🚨 风控熔断: ${reason || '检测到验证请求'}，已自动暂停！`;
        console.warn('[Boss Scraper]', msg);
        notifyPopupStatus(msg);
        showToast(`${msg} 请手动完成验证并休息几分钟后再继续。`, 8000, '#ef4444');
    }

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            if (request.action === 'boss_start') {
                isAutoScroll = request.autoScroll !== false;
                isSkipScraped = request.skipScraped === true;
                isListOnlyMode = request.listOnly === true;
                useNativeClick = request.useNativeClick !== false;
                safetyMode = request.safetyMode === 'normal' ? 'normal' : 'safe';
                if (!isRunning) {
                    isPausedForVisibility = false;
                    if (!isSkipScraped) {
                        sessionProcessedIds.clear();
                    }
                    const profile = getSafetyProfile();
                    sessionDetailClickCount = 0;
                    nextDeepCooldownLimit = getRandomInt(profile.deepMin, profile.deepMax);
                    jobsScrapedSinceRest = 0;
                    nextRestLimit = getRandomInt(profile.restMin, profile.restMax);
                    loadCache(() => {
                        if (useNativeClick) {
                            setFocusEmulation(true);
                        }
                        startScraping();
                    });
                }
            } else if (request.action === 'boss_stop') {
                isRunning = false;
                isWaitingForDetail = false;
                isPausedForVisibility = false;
                currentProcessingJobId = null;
                currentStepToken++;
                clearAllTimers();
                cancelDetailPanelReading();
                detachNativeDebugger();
                notifyPopupStatus('已暂停');
            } else if (request.action === 'boss_clear') {
                scrapedData = [];
                scrapedIds.clear();
                sessionProcessedIds.clear();
                lastJobListHasMore = null;
            } else if (request.action === 'boss_get_status') {
                sendResponse({ isRunning, status: isRunning ? '正在运行...' : '闲置' });
            } else if (request.action === 'boss_scrape_single') {
                if (!location.href.includes('/job_detail/')) {
                    alert('当前页面不是 Boss 直聘职位详情页！');
                    sendResponse({ success: false, error: 'not_detail_page' });
                    return false;
                }
                scrapeSinglePage()
                    .then((res) => sendResponse({ success: !!(res && (res.serverSynced || res.storageSaved)), result: res }))
                    .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
                return true;
            } else if (request.action === 'boss_scan_chat_blacklist') {
                scanAndExtractChatBlacklist();
            }
        });
    } else {
        console.warn("[Boss Scraper] chrome.runtime.onMessage API 不可用");
    }

    function handleInterceptedEventPayload(payload) {
        if (!payload || !payload.type) return;

        if (payload.type === 'BOSS_RISK_CONTROL') {
            const info = payload.data || {};
            triggerRiskControlCircuitBreaker(info.message || `接口风控码 ${info.code}`);
            return;
        }

        if (payload.type === 'BOSS_JOB_LIST') {
            const data = payload.data;
            const zpData = (data && (data.zpData || data.data)) || {};
            const jobList = zpData.jobList || [];

            if (zpData.hasMore !== undefined) {
                lastJobListHasMore = zpData.hasMore;
            }
            lastJobListInterceptedTime = Date.now();
            scrollSessionInterceptedCount++;

            let hasNewInSession = false;
            jobList.forEach(job => {
                if (job.encryptJobId) {
                    interceptedListJobs.set(job.encryptJobId, job);
                    if (!sessionProcessedIds.has(job.encryptJobId)) {
                        hasNewInSession = true;
                    }
                }
            });
            if (hasNewInSession) {
                scrollSessionHasNewJobs = true;
            }
        } else if (payload.type === 'BOSS_JOB_DETAIL') {
            const data = payload.data;
            const jobInfo = data.jobInfo || (data.zpData && data.zpData.jobInfo) || (data.data && data.data.jobInfo) || {};
            const jobId = cleanStr(jobInfo.encryptId);
            if (jobId) {
                interceptedDetailJobs.set(jobId, data);
            }

            // 只有当正在等待当前卡片的详情，且拦截到的 jobId 与当前正在处理的卡片 ID 完全匹配时，才触发下一步
            if (isRunning && isWaitingForDetail && jobId && jobId === currentProcessingJobId) {
                onDetailApiCaptured(data);
            }
        }
    }

    // 监听来自 boss_interceptor.js 的隐蔽 CustomEvent 通道
    window.addEventListener('__zp_ext_bridge__', (event) => {
        if (!event || !event.detail) return;
        try {
            const payload = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            handleInterceptedEventPayload(payload);
        } catch (e) {}
    });

    // 保留对旧版 message 的兼容
    window.addEventListener('message', (event) => {
        if (event.source !== window || !event.data || !event.data.type) return;
        handleInterceptedEventPayload(event.data);
    });

    function formatActiveTime(desc) {
        let activeTime = cleanStr(desc);
        if (activeTime === '刚刚活跃' || activeTime === '今日活跃' || activeTime === '在线') {
            const today = new Date();
            const yyyy = today.getFullYear();
            const mm = String(today.getMonth() + 1).padStart(2, '0');
            const dd = String(today.getDate()).padStart(2, '0');
            activeTime = `${yyyy}-${mm}-${dd}`;
        }
        return activeTime;
    }

    // Insert or Overwrite the scraped job data
    function upsertData(jobId, row, callback) {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        const todayStr = `${yyyy}-${mm}-${dd}`;

        row.jobId = jobId;
        row['职位ID'] = row['职位ID'] || jobId;

        const existingIndex = scrapedData.findIndex(d => extractJobIdFromRow(d) === jobId);
        if (existingIndex >= 0) {
            // Keep deep fetch data if existing row has it and new row does not
            const oldRow = scrapedData[existingIndex];
            row['_fetched_companyFullName'] = row['_fetched_companyFullName'] || oldRow['_fetched_companyFullName'] || oldRow['公司全称'];
            row['_fetched_fullAddress'] = row['_fetched_fullAddress'] || oldRow['_fetched_fullAddress'] || oldRow['详细完整地址'];
            row['_fetched_updateTime'] = row['_fetched_updateTime'] || oldRow['_fetched_updateTime'] || oldRow['页面更新时间'];

            row['创建时间'] = oldRow['创建时间'] || todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'boss';
            row.platform = 'boss';

            scrapedData[existingIndex] = row;
        } else {
            row['创建时间'] = todayStr;
            row['更新时间'] = todayStr;
            row['平台'] = 'boss';
            row.platform = 'boss';

            scrapedData.push(row);
        }
        scrapedIds.add(jobId);
        saveCache(callback, row);
    }

    function completeCurrentJob(jobId, row, logMsg) {
        if (!isRunning || !isWaitingForDetail) return false;
        if (currentProcessingJobId && jobId !== currentProcessingJobId) return false;

        // 立即锁定当前步骤状态，防止后续异步响应（如二次点击 XHR 或超时定时器）重复触发 scheduleNextJob 造成跳卡
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        currentStepToken++;
        clearAllTimers();

        sessionProcessedIds.add(jobId);
        if (currentList[currentIndex] && currentList[currentIndex].jobId === jobId) {
            highlightJobCard(currentList[currentIndex].el, 'done');
        }
        upsertData(jobId, row, () => {
            if (logMsg) {
                console.log(logMsg);
            }
            scheduleNextJob();
        });
        return true;
    }

    function onDetailApiCaptured(json) {
        if (!isRunning || !isWaitingForDetail) return;

        const data = json.zpData || json.data || json;
        if (!data || !data.jobInfo) {
            return;
        }

        const job = data.jobInfo || {};
        const boss = data.bossInfo || {};
        const brand = data.brandComInfo || {};
        const jobId = cleanStr(job.encryptId) || currentProcessingJobId;

        if (!jobId || (currentProcessingJobId && jobId !== currentProcessingJobId)) {
            return;
        }

        let row;
        if (interceptedListJobs.has(jobId)) {
            // Use the list item as the base row
            row = JSON.parse(JSON.stringify(interceptedListJobs.get(jobId)));
            // Merge the detail JSON into the jobDetail property
            row.jobDetail = json;
        } else {
            // Fallback: if we didn't catch the list API, just save the detail JSON directly
            row = { ...json, jobDetail: json };
        }

        const detailSkills = Array.isArray(job.showSkills)
            ? job.showSkills.map(cleanSkillTag).filter(Boolean)
            : (typeof job.showSkills === 'string' ? job.showSkills.split(',').map(cleanSkillTag).filter(Boolean) : []);
        const detailWelfare = Array.isArray(brand.labels)
            ? brand.labels.map(cleanStr).filter(Boolean)
            : [];
        const listLocation = [row.cityName, row.areaDistrict, row.businessDistrict].filter(Boolean).join('·');
        const activeDesc = boss.activeTimeDesc || (boss.bossOnline ? '在线' : '');

        row.jobId = jobId;
        row['职位ID'] = jobId;
        row['职位名称'] = row['职位名称'] || cleanStr(job.jobName) || cleanStr(row.jobName) || '';
        row['薪资待遇'] = pickCleanSalary(job.salaryDesc || row.salaryDesc, row['薪资待遇']);
        row['工作地点'] = row['工作地点'] || listLocation || cleanStr(job.locationName) || '';
        row['工作经验'] = row['工作经验'] || cleanStr(job.experienceName) || cleanStr(row.jobExperience) || '';
        row['学历要求'] = row['学历要求'] || cleanStr(job.degreeName) || cleanStr(row.jobDegree) || '';
        row['职位描述'] = cleanMultiLineStr(job.postDescription) || row['职位描述'] || '';
        row['技能标签'] = detailSkills.join(',') || row['技能标签'] || (Array.isArray(row.skills) ? row.skills.join(',') : '');
        row['招聘状态'] = cleanStr(job.jobStatusDesc) || row['招聘状态'] || '';
        row['公司名称'] = cleanStr(brand.brandName) || cleanStr(boss.brandName) || cleanStr(row.brandName) || row['公司名称'] || '';
        row['公司全称'] = row['公司全称'] || row['公司名称'] || '';
        row['公司行业'] = cleanStr(brand.industryName) || cleanStr(row.brandIndustry) || row['公司行业'] || '';
        row['公司规模'] = cleanStr(brand.scaleName) || cleanStr(row.brandScaleName) || row['公司规模'] || '';
        row['公司福利'] = detailWelfare.join(',') || row['公司福利'] || (Array.isArray(row.welfareList) ? row.welfareList.join(',') : '');
        row['HR姓名'] = cleanStr(boss.name) || cleanStr(row.bossName) || row['HR姓名'] || '';
        row['HR职位'] = cleanStr(boss.title) || cleanStr(row.bossTitle) || row['HR职位'] || '';
        row['HR活跃度'] = formatActiveTime(activeDesc) || row['HR活跃度'] || '';
        row['详细完整地址'] = cleanStr(job.address) || row['详细完整地址'] || '';
        row['详细地址'] = cleanStr(job.address) || row['详细地址'] || '';
        row['职位链接'] = row['职位链接'] || `https://www.zhipin.com/job_detail/${jobId}.html`;
        if (brand.encryptBrandId && !row.encryptBrandId) row.encryptBrandId = brand.encryptBrandId;
        if (data.securityId && !row.securityId) row.securityId = data.securityId;
        if (data.lid && !row.lid) row.lid = data.lid;
        if (detailWelfare.length > 0 && (!Array.isArray(row.welfareList) || row.welfareList.length === 0)) {
            row.welfareList = detailWelfare;
        }
        row.platform = 'boss';
        row.dataSource = 'boss_scraped_v2';
        row['平台'] = 'boss';
        row['数据来源'] = 'boss_scraped_v2';

        completeCurrentJob(
            jobId,
            row,
            `✅ [已更新 ${scrapedData.length + (scrapedIds.has(jobId) ? 0 : 1)}] ${job.jobName || ''} | ${job.salaryDesc || ''}`
        );
    }


    async function scrapeSinglePage() {
        try {
            const m = location.href.match(/\/job_detail\/([^/?#.]+)(?:\.html)?/);
            const jobId = m ? m[1] : `ID_${Date.now()}`;

            const row = {
                '职位ID': jobId,
                '平台': 'boss',
                '数据来源': 'boss_single_details',
                'platform': 'boss',
                'dataSource': 'boss_single_details',
                '职位名称': cleanStr(document.querySelector('.info-primary .name h1')?.textContent),
                '招聘状态': cleanStr(document.querySelector('.job-status')?.textContent),
                '薪资待遇': cleanStr(document.querySelector('.info-primary .name .salary')?.textContent),
                '工作地点': '',
                '工作经验': '',
                '学历要求': '',
                '职位描述': cleanMultiLineStr(document.querySelector('.job-detail-section .job-sec-text')?.innerText),
                '技能标签': Array.from(document.querySelectorAll('.job-keyword-list li')).map(el => cleanStr(el.textContent)).join(','),
                'HR姓名': cleanStr(document.querySelector('h2.name')?.childNodes[0]?.textContent),
                'HR职位': cleanStr(document.querySelector('.boss-info-attr')?.textContent),
                'HR活跃度': formatActiveTime(document.querySelector('.boss-active-time')?.textContent || document.querySelector('.boss-online-tag')?.textContent),
                '公司名称': cleanStr(document.querySelector('.sider-company .company-info a[ka="job-detail-company_custompage"]')?.textContent) || cleanStr(document.querySelector('.sider-company .company-info a[title]')?.getAttribute('title')) || cleanStr(document.querySelector('.company-info a[ka="job-detail-company_custompage"]')?.textContent),
                '公司行业': cleanStr(document.querySelector('.sider-company .icon-industry')?.parentElement?.textContent),
                '公司规模': cleanStr(document.querySelector('.sider-company .icon-scale')?.parentElement?.textContent),
                '公司福利': Array.from(document.querySelectorAll('.tag-container-new .job-tags span')).map(el => cleanStr(el.textContent)).join(','),
                '公司全称': '',
                '法定代表人': '',
                '成立日期': '',
                '企业类型': '',
                '经营状态': '',
                '注册资金': '',
                '公司ID': '',
                '详细完整地址': cleanStr(document.querySelector('.location-address')?.textContent),
                '页面更新时间': '',
                '最后刷新时间': document.querySelector('meta[property="bytedance:lrDate_time"]')?.content || '',
                '精确更新时间': document.querySelector('meta[property="bytedance:updated_time"]')?.content || ''
            };

            const basicInfo = document.querySelector('.info-primary p')?.textContent || '';
            const basicParts = basicInfo.split(/[\s·]+/).map(cleanStr).filter(Boolean);
            if (basicParts.length >= 3) {
                row['工作地点'] = basicParts[0];
                row['工作经验'] = basicParts[1];
                row['学历要求'] = basicParts[2];
            } else if (basicParts.length >= 1) {
                row['工作地点'] = basicParts[0];
            }

            const updateNode = document.querySelector('p.gray');
            if (updateNode && updateNode.textContent && updateNode.textContent.includes('页面更新时间')) {
                row['页面更新时间'] = cleanStr(updateNode.textContent.replace('页面更新时间：', ''));
            }

            const bInfoBox = document.querySelector('.business-info-box');
            if (bInfoBox) {
                const extractLi = (className) => {
                    const node = bInfoBox.querySelector(`li.${className}`);
                    if (!node) return '';
                    let text = '';
                    node.childNodes.forEach(child => {
                        if (child.nodeType === Node.TEXT_NODE) text += child.nodeValue;
                    });
                    return cleanStr(text);
                };
                row['公司全称'] = extractLi('company-name');
                row['法定代表人'] = extractLi('company-user');
                row['成立日期'] = extractLi('res-time');
                row['企业类型'] = extractLi('company-type');
                row['经营状态'] = extractLi('manage-state');
                row['注册资金'] = extractLi('company-fund');
            }

            // 可以提取到 公司ID 的元素：优先工商框内链接，兜底侧边栏公司链接
            const comLink =
                (bInfoBox && bInfoBox.querySelector('a[ka="job-cominfo"]')) ||
                document.querySelector('a[ka="job-cominfo"]') ||
                document.querySelector('a[ka="job-detail-company_custompage"]') ||
                document.querySelector('a[ka="job-detail-company-logo_custompage"]') ||
                document.querySelector('a[ka="job-comintroduce"]');
            if (comLink) {
                const href = comLink.getAttribute('href') || '';
                const match = href.match(/\/gongsi\/([^/?#.]+)(?:\.html)?/);
                if (match && match[1]) {
                    row['公司ID'] = match[1];
                }
            }

            const nowStr = new Date().toLocaleString();
            row['抓取时间'] = nowStr;

            // 先从 DOM 数据直接组装纯净企业卡片（不依赖 chrome.storage.local 回调）
            let currentCompData = null;
            if (row['公司ID'] || row['公司全称']) {
                currentCompData = {
                    '公司ID': row['公司ID'] || '',
                    '公司全称': row['公司全称'] || '',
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
                    '平台': 'boss',
                    'platform': 'boss',
                    'sourcePlatform': 'Boss直聘',
                    '数据来源': 'boss_single_details_company_card',
                    'dataSource': 'boss_single_details_company_card',
                    '抓取时间': nowStr,
                    '更新时间': nowStr
                };
            }

            const rowToSync = {
                ...row,
                companyCard: currentCompData
            };

            console.log(`[Boss Detail Scraper] 已提取详情 DOM: ${jobId} | ${row['职位名称'] || '(无标题)'} | ${row['公司全称'] || row['公司名称'] || '(无公司)'}`);

            // 1. 独立推送到本地看板服务（不再受 chrome.storage.local 读写阻塞或异常影响）
            const serverSyncPromise = (async () => {
                if (typeof JobPilotApi === 'undefined' || typeof JobPilotApi.fetch !== 'function') {
                    console.error('[Boss Detail Scraper] JobPilotApi 未注入，请检查扩展是否已重新加载');
                    return { synced: false, error: 'JobPilotApi 不可用' };
                }
                try {
                    const resp = await JobPilotApi.fetch('/api/job-details', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify([rowToSync])
                    });
                    let data = null;
                    try {
                        data = await resp.json();
                    } catch (e) {}
                    if (!resp.ok || (data && data.success === false)) {
                        const errMsg = (data && (data.error || data.message)) || `HTTP ${resp.status}`;
                        console.warn(`[Boss Detail Scraper] 本地看板同步失败 (${jobId}):`, errMsg);
                        return { synced: false, error: errMsg };
                    }
                    console.log(`[Boss Detail Scraper] 本地看板同步成功 (${jobId}):`, data && data.message ? data.message : 'OK');
                    return { synced: true, data };
                } catch (err) {
                    const errMsg = err && err.message ? err.message : String(err);
                    console.warn(`[Boss Detail Scraper] 本地看板连接失败 (${jobId}):`, errMsg);
                    return { synced: false, error: errMsg };
                }
            })();

            // 2. 独立持久化至扩展本地存储（增加 lastError、类型校验、try/catch 与超时兜底）
            const storageSavePromise = new Promise((resolve) => {
                let settled = false;
                const done = (result) => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timeoutId);
                        resolve(result);
                    }
                };
                const timeoutId = setTimeout(() => {
                    console.warn(`[Boss Detail Scraper] chrome.storage.local 写入超时 (${jobId})`);
                    done({ saved: false, error: 'storage_timeout' });
                }, 6000);

                try {
                    chrome.storage.local.get(['boss_single_details', 'boss_companies_scraped'], (res) => {
                        const getErr = chrome.runtime && chrome.runtime.lastError;
                        if (getErr) {
                            console.warn(`[Boss Detail Scraper] chrome.storage.local.get 失败 (${jobId}):`, getErr.message);
                            done({ saved: false, error: getErr.message });
                            return;
                        }
                        try {
                            const safeRes = (res && typeof res === 'object') ? res : {};
                            const list = Array.isArray(safeRes.boss_single_details) ? safeRes.boss_single_details : [];
                            const idx = list.findIndex(item => item && item['职位ID'] === jobId);
                            if (idx >= 0) {
                                list[idx] = row;
                            } else {
                                list.push(row);
                            }

                            const compList = Array.isArray(safeRes.boss_companies_scraped) ? safeRes.boss_companies_scraped : [];
                            if (currentCompData) {
                                const cId = currentCompData['公司ID'];
                                const cName = currentCompData['公司全称'];
                                const cIdx = compList.findIndex(c => c && ((cId && c['公司ID'] === cId) || (!cId && c['公司全称'] === cName)));
                                if (cIdx >= 0) {
                                    compList[cIdx] = { ...compList[cIdx], ...currentCompData };
                                } else {
                                    compList.push({ ...currentCompData, '创建时间': nowStr });
                                }
                            }

                            chrome.storage.local.set({
                                'boss_single_details': list,
                                'boss_companies_scraped': compList
                            }, () => {
                                const setErr = chrome.runtime && chrome.runtime.lastError;
                                if (setErr) {
                                    console.warn(`[Boss Detail Scraper] chrome.storage.local.set 失败 (${jobId}):`, setErr.message);
                                    done({ saved: false, error: setErr.message });
                                } else {
                                    done({ saved: true });
                                }
                            });
                        } catch (innerErr) {
                            console.error(`[Boss Detail Scraper] 处理本地缓存数据异常 (${jobId}):`, innerErr);
                            done({ saved: false, error: innerErr && innerErr.message ? innerErr.message : String(innerErr) });
                        }
                    });
                } catch (outerErr) {
                    console.error(`[Boss Detail Scraper] 调用 chrome.storage.local 异常 (${jobId}):`, outerErr);
                    done({ saved: false, error: outerErr && outerErr.message ? outerErr.message : String(outerErr) });
                }
            });

            const [serverResult, storageResult] = await Promise.all([serverSyncPromise, storageSavePromise]);

            const isExpired = Boolean(
                (serverResult.data && serverResult.data.stats && serverResult.data.stats.expiredCount > 0) ||
                (!row['公司全称'] && !row['职位名称'] && !row['公司名称']) ||
                /职位已关闭|职位已失效|职位已下线|停止招聘/.test(row['招聘状态'] || '')
            );

            try {
                if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                    chrome.runtime.sendMessage({
                        action: 'JOB_DETAIL_SYNCED',
                        payload: {
                            platform: 'Boss直聘',
                            jobId,
                            title: row['职位名称'] || '',
                            companyName: row['公司全称'] || row['公司名称'] || '',
                            serverSynced: serverResult.synced,
                            isExpired,
                            error: serverResult.error || null
                        }
                    }).catch(() => {});
                }
            } catch (e) {}

            if (serverResult.synced && storageResult.saved) {
                showToast('✅ 职位详情已自动抓取并同步至本地看板！');
            } else if (serverResult.synced) {
                showToast('✅ 职位详情已同步至本地看板（扩展缓存写入受阻）', 4000, '#0284c7');
            } else if (storageResult.saved) {
                showToast(`⚠️ 详情已存至扩展缓存，同步本地看板失败: ${serverResult.error || '服务未连接'}`, 4500, '#f59e0b');
            } else {
                showToast(`❌ 职位详情同步失败: ${serverResult.error || storageResult.error || '未知错误'}`, 5000, '#ef4444');
            }

            return {
                ok: serverResult.synced || storageResult.saved,
                jobId,
                serverSynced: serverResult.synced,
                storageSaved: storageResult.saved,
                error: serverResult.error || storageResult.error || null
            };
        } catch (err) {
            console.error('[Boss Detail Scraper] 抓取详情页时报错:', err);
            showToast('❌ 抓取报错: ' + (err && err.message ? err.message : String(err)), 5000, '#ef4444');
            return {
                ok: false,
                serverSynced: false,
                storageSaved: false,
                error: err && err.message ? err.message : String(err)
            };
        }
    }

    // 页面提示 Toast
    function showToast(msg, duration = 3000, bgColor = '#00c2b3') {
        const div = document.createElement('div');
        div.textContent = msg;
        div.style.cssText = `
            position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
            background: ${bgColor}; color: white; padding: 12px 24px;
            border-radius: 8px; z-index: 9999999; font-size: 15px; font-weight: bold; pointer-events: none;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2); transition: opacity 0.5s;
        `;
        document.body.appendChild(div);
        setTimeout(() => {
            div.style.opacity = '0';
            setTimeout(() => div.remove(), 500);
        }, duration);
    }

    // 拟人化点击：计算目标元素真实矩形区域内的随机坐标，并拆分移入、按压(mousedown)与抬起(mouseup/click)的时间间隔
    function simulateRealClick(element, preventLinkNav = false) {
        if (!element) return;
        let preventNavHandler = null;
        if (preventLinkNav) {
            preventNavHandler = (e) => {
                e.preventDefault();
            };
            window.addEventListener('click', preventNavHandler, true);
        }

        let clientX = getRandomInt(180, 420);
        let clientY = getRandomInt(220, 560);
        try {
            const rect = element.getBoundingClientRect();
            if (rect && rect.width > 4 && rect.height > 4) {
                const offsetX = Math.floor(rect.width * (0.28 + Math.random() * 0.44));
                const offsetY = Math.floor(rect.height * (0.28 + Math.random() * 0.44));
                clientX = Math.max(1, Math.round(rect.left + offsetX));
                clientY = Math.max(1, Math.round(rect.top + offsetY));
            }
        } catch (e) {}

        const screenX = Math.round((window.screenX || 0) + clientX);
        const screenY = Math.round((window.screenY || 0) + clientY + Math.max(0, (window.outerHeight - window.innerHeight)));

        const baseEventInit = {
            view: window,
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            screenX,
            screenY
        };

        try {
            ['pointerover', 'mouseover', 'mousemove'].forEach(type => {
                element.dispatchEvent(new MouseEvent(type, { ...baseEventInit, buttons: 0 }));
            });

            const downDelay = getRandomInt(18, 45);
            const pressDuration = getRandomInt(65, 145);

            setTimeout(() => {
                try {
                    ['pointerdown', 'mousedown'].forEach(type => {
                        element.dispatchEvent(new MouseEvent(type, { ...baseEventInit, button: 0, buttons: 1 }));
                    });
                } catch (e) {}

                setTimeout(() => {
                    try {
                        ['pointerup', 'mouseup', 'click'].forEach(type => {
                            element.dispatchEvent(new MouseEvent(type, { ...baseEventInit, button: 0, buttons: 0 }));
                        });
                    } catch (e) {
                        try { element.click(); } catch (err) {}
                    } finally {
                        if (preventNavHandler) {
                            setTimeout(() => window.removeEventListener('click', preventNavHandler, true), 50);
                        }
                    }
                }, pressDuration);
            }, downDelay);
        } catch (e) {
            try { element.click(); } catch (err) {}
            if (preventNavHandler) {
                setTimeout(() => window.removeEventListener('click', preventNavHandler, true), 50);
            }
        }
    }

    // 优先使用 chrome.debugger 派发系统原生级点击 (isTrusted: true)，失败时无缝降级至 simulateRealClick
    function performCardClick(element, preventLinkNav = true) {
        if (!element) return;
        if (!useNativeClick || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
            simulateRealClick(element, preventLinkNav);
            return;
        }

        let targetX = 0;
        let targetY = 0;
        try {
            const rect = element.getBoundingClientRect();
            if (rect && rect.width > 4 && rect.height > 4) {
                targetX = Math.round(rect.left + rect.width * (0.28 + Math.random() * 0.44));
                targetY = Math.round(rect.top + rect.height * (0.28 + Math.random() * 0.44));
            }
        } catch (e) {}

        if (targetX <= 0 || targetY <= 0 || targetX >= window.innerWidth || targetY >= window.innerHeight) {
            simulateRealClick(element, preventLinkNav);
            return;
        }

        let preventNavHandler = null;
        if (preventLinkNav) {
            preventNavHandler = (e) => {
                e.preventDefault();
            };
            window.addEventListener('click', preventNavHandler, true);
        }

        const cleanupPrevent = () => {
            if (preventNavHandler) {
                setTimeout(() => window.removeEventListener('click', preventNavHandler, true), 120);
            }
        };

        try {
            chrome.runtime.sendMessage({
                action: 'BOSS_DEBUGGER_CLICK',
                x: targetX,
                y: targetY
            }, (res) => {
                if (chrome.runtime.lastError || !res || !res.success) {
                    const errMsg = chrome.runtime.lastError ? chrome.runtime.lastError.message : (res && res.error);
                    console.warn('[Boss Scraper] 原生调试点击不可用，自动降级至 DOM 模拟点击:', errMsg || 'unknown');
                    useNativeClick = false; // 本轮后续不再重复弹窗请求 debugger
                    cleanupPrevent();
                    simulateRealClick(element, preventLinkNav);
                } else {
                    cleanupPrevent();
                }
            });
        } catch (e) {
            cleanupPrevent();
            simulateRealClick(element, preventLinkNav);
        }
    }

    // ==========================================
    // 拟人化右侧详情面板阅读滚动
    // 多段「滚轮拨动 → 停顿阅读」，偶尔回滚重读，到底后停留；
    // 优先使用 chrome.debugger 原生滚轮 (isTrusted)，失败时降级为缓动 scrollTop 动画
    // ==========================================
    let detailReadSession = null;
    let detailReadSeq = 0;

    function cancelDetailPanelReading() {
        if (detailReadSession) {
            detailReadSession.cancelled = true;
            detailReadSession = null;
        }
    }

    function isReadSessionAlive(session) {
        return !!session && !session.cancelled && isRunning && detailReadSession === session;
    }

    function sleepMs(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function isScrollableY(el) {
        if (!el || el === document.body || el === document.documentElement) return false;
        if (el.scrollHeight - el.clientHeight <= 20) return false;
        try {
            const oy = getComputedStyle(el).overflowY;
            return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
        } catch (e) {
            return false;
        }
    }

    // 动态定位右侧详情真正可滚动的容器：从 JD 描述节点向上查找，兜底检查常见容器
    function findDetailScrollContainer() {
        const root = document.querySelector('.job-detail-box') || document.querySelector('.job-detail-container');
        if (!root) return null;

        const descNode = root.querySelector('.job-detail-body .desc, .job-sec-text, .job-detail-section .desc, .job-detail-body');
        let node = descNode;
        while (node && node !== document.body) {
            if (isScrollableY(node)) return node;
            node = node.parentElement;
        }

        const candidates = [
            root.querySelector('.job-detail-body'),
            root,
            document.querySelector('.job-detail-container'),
            root.parentElement
        ];
        for (const c of candidates) {
            if (isScrollableY(c)) return c;
        }
        return null;
    }

    // 在容器可见区域内选取一个偏中部的随机落点（视口坐标）
    function pickWheelPoint(el) {
        try {
            const r = el.getBoundingClientRect();
            const left = Math.max(r.left, 0);
            const top = Math.max(r.top, 0);
            const right = Math.min(r.right, window.innerWidth);
            const bottom = Math.min(r.bottom, window.innerHeight);
            if (right - left < 40 || bottom - top < 40) return null;
            return {
                x: Math.round(left + (right - left) * (0.3 + Math.random() * 0.4)),
                y: Math.round(top + (bottom - top) * (0.35 + Math.random() * 0.35))
            };
        } catch (e) {
            return null;
        }
    }

    function sendNativeWheel(x, y, deltas) {
        return new Promise(resolve => {
            try {
                chrome.runtime.sendMessage({ action: 'BOSS_DEBUGGER_WHEEL', x, y, deltas }, (res) => {
                    if (chrome.runtime.lastError || !res || !res.success) {
                        resolve(false);
                    } else {
                        resolve(true);
                    }
                });
            } catch (e) {
                resolve(false);
            }
        });
    }

    // 降级方案：缓动动画修改 scrollTop（逐帧推进，触发的是真实 scroll 事件；后台/遮挡时加超时兜底避免卡死）
    function animateScrollBy(el, delta, duration, session) {
        return new Promise(resolve => {
            const start = el.scrollTop;
            const maxTop = el.scrollHeight - el.clientHeight;
            const target = Math.max(0, Math.min(maxTop, start + delta));
            const dist = target - start;
            if (Math.abs(dist) < 1) return resolve();

            if (document.hidden) {
                if (isReadSessionAlive(session) && el.isConnected) {
                    el.scrollTop = target;
                }
                return resolve();
            }

            let settled = false;
            const finish = (snapToTarget) => {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                if (snapToTarget && isReadSessionAlive(session) && el.isConnected) {
                    el.scrollTop = target;
                }
                resolve();
            };

            const fallbackTimer = setTimeout(() => finish(true), duration + 300);
            const t0 = performance.now();
            const step = (now) => {
                if (settled) return;
                if (!isReadSessionAlive(session) || !el.isConnected) return finish(false);
                const p = Math.min(1, (now - t0) / duration);
                const eased = 1 - Math.pow(1 - p, 3); // easeOutCubic，接近滚轮惯性
                el.scrollTop = start + dist * eased;
                if (p < 1) requestAnimationFrame(step);
                else finish(false);
            };
            requestAnimationFrame(step);
        });
    }

    // 一次「滚轮拨动」：direction 1 向下 / -1 向上，ticks 为滚轮刻度数
    async function wheelFlick(el, direction, ticks, session) {
        const maxTop = el.scrollHeight - el.clientHeight;
        const room = direction > 0 ? maxTop - el.scrollTop : el.scrollTop;
        if (room <= 4) return;

        const deltas = [];
        let total = 0;
        for (let i = 0; i < ticks && total < room; i++) {
            const d = getRandomInt(80, 125);
            deltas.push(direction * d);
            total += d;
        }

        const before = el.scrollTop;
        if (useNativeClick && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
            const point = pickWheelPoint(el);
            if (point) {
                const ok = await sendNativeWheel(point.x, point.y, deltas);
                if (!isReadSessionAlive(session)) return;
                await sleepMs(getRandomInt(220, 320)); // 等待浏览器平滑滚动动画
                if (ok && Math.abs(el.scrollTop - before) > 2) return;
            }
        }
        if (!isReadSessionAlive(session)) return;
        const duration = getRandomInt(220, 380) + deltas.length * getRandomInt(60, 110);
        await animateScrollBy(el, direction * Math.min(total, room), duration, session);
    }

    async function runDetailPanelReading(session, initialDelay) {
        await sleepMs(initialDelay);
        if (!isReadSessionAlive(session)) return;

        let el = findDetailScrollContainer();
        if (!el) return;

        // 每次随机只滚动 2~3 次，模拟自然浏览而不持续长时间滚动
        const scrollCount = getRandomInt(2, 3);

        for (let i = 0; i < scrollCount; i++) {
            if (!isReadSessionAlive(session)) return;

            if (!el.isConnected) {
                el = findDetailScrollContainer();
                if (!el) return;
            }

            const remaining = (el.scrollHeight - el.clientHeight) - el.scrollTop;
            if (remaining <= 8) {
                return;
            }

            // 非首次滚动时，有 15% 概率轻微向上回滚 1 格模拟重读，其余情况向下滚动随机 1~3 格
            if (i > 0 && el.scrollTop > 120 && Math.random() < 0.15) {
                await wheelFlick(el, -1, 1, session);
            } else {
                const r = Math.random();
                const ticks = r < 0.45 ? 1 : (r < 0.85 ? 2 : 3);
                await wheelFlick(el, 1, ticks, session);
            }

            if (!isReadSessionAlive(session)) return;

            if (i < scrollCount - 1) {
                await sleepMs(getRandomInt(700, 1800));
            }
        }
    }

    // 启动一次右侧详情阅读滚动会话（会自动取消上一次会话）
    function simulateDetailPanelScroll(initialDelay = getRandomInt(500, 1200)) {
        cancelDetailPanelReading();
        const session = { id: ++detailReadSeq, cancelled: false };
        detailReadSession = session;
        runDetailPanelReading(session, initialDelay)
            .catch(() => {})
            .finally(() => {
                if (detailReadSession === session) detailReadSession = null;
            });
    }

    function getDetailBoxSignature() {
        const detailBox = document.querySelector('.job-detail-box, .job-detail-container');
        if (!detailBox) return '';
        const jobName = cleanStr(detailBox.querySelector('.job-name, .job-title')?.textContent);
        const descNode = detailBox.querySelector('.job-detail-body .desc, .job-sec-text, .job-detail-section .desc');
        const desc = descNode ? cleanStr(descNode.innerText || descNode.textContent).slice(0, 100) : '';
        return `${jobName}|${desc}`;
    }

    function extractDetailFromDOM(expectedJobId, options = {}) {
        const { requireStrictId = true, preClickSignature = null, expectedJobName = '' } = options;
        const detailBox = document.querySelector('.job-detail-box, .job-detail-container');
        if (!detailBox) return null;

        // 1. 优先从详情区域内所有包含 /job_detail/ 的链接提取当前右侧详情对应的 jobId
        let currentDetailJobId = '';
        let matchedHref = '';
        const detailLinks = detailBox.querySelectorAll('a[href*="/job_detail/"]');
        for (const link of detailLinks) {
            const href = link.getAttribute('href') || '';
            const m = href.match(/\/job_detail\/([^.?#]+)\.html/);
            if (m && m[1]) {
                currentDetailJobId = m[1];
                matchedHref = href;
                break;
            }
        }

        // 2. 其次从明确带有职位 ID 前缀的 ka 属性提取（必须严格匹配前缀，避免把普通 ka 属性值误当作 jobId）
        if (!currentDetailJobId) {
            const kaRules = [
                { sel: 'a[ka^="company_more_job_"]', prefix: 'company_more_job_' },
                { sel: 'a[ka^="popjob_interest_tosign_"]', prefix: 'popjob_interest_tosign_' },
                { sel: 'a[ka^="cpc_job_list_chat_"]', prefix: 'cpc_job_list_chat_' }
            ];
            for (const { sel, prefix } of kaRules) {
                const el = detailBox.querySelector(sel);
                const ka = el ? (el.getAttribute('ka') || '') : '';
                if (ka.startsWith(prefix) && ka.length > prefix.length) {
                    currentDetailJobId = ka.slice(prefix.length);
                    break;
                }
            }
        }

        const jobName = cleanStr(detailBox.querySelector('.job-name, .job-title')?.textContent);
        const descNode = detailBox.querySelector('.job-detail-body .desc, .job-sec-text, .job-detail-section .desc');
        const postDescription = extractCleanDescText(descNode);

        // 校验右侧详情是否确实对应当前正在处理的卡片（防止误读上一张卡片的 DOM 导致跳过当前卡片）
        if (expectedJobId) {
            if (currentDetailJobId) {
                if (currentDetailJobId !== expectedJobId) {
                    return null;
                }
            } else {
                // 如果右侧详情面板中没有提取到明确的 jobId：
                // 在点击前检查或阶段性检查（requireStrictId=true）时必须返回 null，绝不跳过点击
                if (requireStrictId) {
                    return null;
                }
                // 仅在最终兜底（requireStrictId=false）时：必须满足详情内容已发生变化且职位名一致，才允许读取
                const currentSig = `${jobName}|${cleanStr(postDescription).slice(0, 100)}`;
                if (preClickSignature !== null && currentSig === preClickSignature) {
                    return null;
                }
                if (expectedJobName && jobName && jobName !== expectedJobName) {
                    return null;
                }
            }
        }

        const actualJobId = currentDetailJobId || expectedJobId;
        if (!jobName && !actualJobId) return null;

        const domSalary = cleanStr(detailBox.querySelector('.job-salary, .salary')?.textContent);
        const tags = Array.from(detailBox.querySelectorAll('.tag-list li, .job-header-info .tag-list span')).map(el => cleanStr(el.textContent)).filter(Boolean);
        const location = tags[0] || '';
        const experience = tags[1] || '';
        const degree = tags[2] || '';

        // 技能标签（清洗 '+' 空格编码）
        const skillTags = Array.from(detailBox.querySelectorAll('.job-label-list li, .job-keyword-list li')).map(el => cleanSkillTag(el.textContent)).filter(Boolean);

        // HR 与公司信息
        const bossName = cleanStr(detailBox.querySelector('.job-boss-info .name')?.childNodes[0]?.textContent);
        const bossAttr = cleanStr(detailBox.querySelector('.job-boss-info .boss-info-attr')?.textContent);
        let compName = '';
        let bossTitle = '';
        if (bossAttr.includes('·')) {
            const parts = bossAttr.split('·').map(s => s.trim());
            compName = parts[0] || '';
            bossTitle = parts.slice(1).join('·');
        } else {
            compName = bossAttr;
        }

        const activeTime = formatActiveTime(
            detailBox.querySelector('.job-boss-info .boss-active-time')?.textContent ||
            detailBox.querySelector('.job-boss-info .boss-online-tag')?.textContent
        );
        const address = cleanStr(detailBox.querySelector('.job-address-desc, .location-address')?.textContent);

        // 如果从查看更多链接中抓取到了 securityId 和 lid，补全到缓存中
        let securityId = '';
        let lid = '';
        if (matchedHref) {
            try {
                const u = new URL(matchedHref, window.location.origin);
                securityId = u.searchParams.get('securityId') || '';
                lid = u.searchParams.get('lid') || '';
            } catch (e) {}
        }

        let baseRow = interceptedListJobs.has(actualJobId) ? JSON.parse(JSON.stringify(interceptedListJobs.get(actualJobId))) : {};
        if (securityId && !baseRow.securityId) baseRow.securityId = securityId;
        if (lid && !baseRow.lid) baseRow.lid = lid;

        // 优先使用列表 API 的明文薪资，防止 DOM 自定义字体加密乱码覆盖明文
        const salary = pickCleanSalary(baseRow.salaryDesc, domSalary);

        // 构造虚拟详情 JSON，兼容 options.js 和 normalizeJob（showSkills 保持数组类型与真实 API 一致）
        const pseudoDetail = {
            zpData: {
                jobInfo: {
                    encryptId: actualJobId,
                    jobName: jobName || baseRow.jobName || '',
                    salaryDesc: salary,
                    experienceName: experience || baseRow.jobExperience || '',
                    degreeName: degree || baseRow.jobDegree || '',
                    locationName: location || baseRow.cityName || '',
                    postDescription: postDescription,
                    showSkills: skillTags,
                    address: address,
                    securityId: securityId || baseRow.securityId || ''
                },
                bossInfo: {
                    name: bossName || baseRow.bossName || '',
                    title: bossTitle || baseRow.bossTitle || '',
                    activeTimeDesc: activeTime,
                    brandName: compName || baseRow.brandName || ''
                },
                brandComInfo: {
                    brandName: compName || baseRow.brandName || '',
                    scaleName: baseRow.brandScaleName || '',
                    stageName: baseRow.brandStageName || '',
                    industryName: baseRow.brandIndustry || ''
                }
            }
        };

        return {
            ...baseRow,
            jobId: actualJobId,
            platform: 'boss',
            dataSource: 'boss_scraped_v2',
            '平台': 'boss',
            '数据来源': 'boss_scraped_v2',
            '职位ID': actualJobId,
            '职位名称': jobName || baseRow.jobName || '',
            '薪资待遇': salary || baseRow.salaryDesc || '',
            '工作地点': location || [baseRow.cityName, baseRow.areaDistrict, baseRow.businessDistrict].filter(Boolean).join('·') || '',
            '工作经验': experience || baseRow.jobExperience || '',
            '学历要求': degree || baseRow.jobDegree || '',
            '职位描述': postDescription,
            '技能标签': skillTags.join(',') || (baseRow.skills ? baseRow.skills.join(',') : ''),
            '公司名称': compName || baseRow.brandName || '',
            '公司全称': compName || baseRow.brandName || '',
            'HR姓名': bossName || baseRow.bossName || '',
            'HR职位': bossTitle || baseRow.bossTitle || '',
            'HR活跃度': activeTime || '',
            '详细完整地址': address || '',
            '详细地址': address || '',
            '职位链接': `https://www.zhipin.com/job_detail/${actualJobId}.html`,
            jobDetail: pseudoDetail,
            _extracted_from_dom: true
        };
    }

    function extractCardFallback(job) {
        const cardEl = job.el;
        const jobId = job.jobId;
        let baseRow = interceptedListJobs.has(jobId) ? JSON.parse(JSON.stringify(interceptedListJobs.get(jobId))) : {};

        const jobName = cleanStr(cardEl?.querySelector('.job-name')?.textContent) || job.jobName || baseRow.jobName || '';
        const salary = pickCleanSalary(baseRow.salaryDesc, cardEl?.querySelector('.job-salary')?.textContent);
        const tagEls = cardEl ? cardEl.querySelectorAll('.tag-list li') : [];
        const tags = Array.from(tagEls).map(el => cleanStr(el.textContent)).filter(Boolean);
        const exp = tags[0] || baseRow.jobExperience || '';
        const deg = tags[1] || baseRow.jobDegree || '';
        const compName = cleanStr(cardEl?.querySelector('.boss-name')?.textContent) || baseRow.brandName || '';
        const location = cleanStr(cardEl?.querySelector('.company-location')?.textContent) || baseRow.cityName || '';

        return {
            ...baseRow,
            jobId: jobId,
            platform: 'boss',
            dataSource: 'boss_scraped_v2',
            '平台': 'boss',
            '数据来源': 'boss_scraped_v2',
            '职位ID': jobId,
            '职位名称': jobName,
            '薪资待遇': salary,
            '工作地点': location,
            '工作经验': exp,
            '学历要求': deg,
            '公司名称': compName,
            '公司全称': compName,
            '职位链接': `https://www.zhipin.com/job_detail/${jobId}.html`,
            _card_fallback: true
        };
    }

    function highlightJobCard(el, state) {
        if (!el || !el.style) return;
        if (state === 'processing') {
            el.style.outline = '2px solid #f59e0b';
            el.style.outlineOffset = '-2px';
            el.style.borderRadius = '8px';
        } else if (state === 'done') {
            el.style.outline = '2px solid #00bebd';
            el.style.outlineOffset = '-2px';
            el.style.borderRadius = '8px';
        }
    }

    function collectJobsFromDOM() {
        const seen = new Set();
        const list = [];
        // 兼容不同的卡片包裹元素：.job-card-wrap, .job-card-wrapper, .card-area, .job-card-box
        document.querySelectorAll('.job-card-wrap, .job-card-wrapper, .card-area, .job-card-box').forEach(cardWrap => {
            const nameLink = cardWrap.querySelector('a.job-name') || cardWrap.querySelector('a[href*="/job_detail/"]');
            if (!nameLink) return;
            const href = nameLink.getAttribute('href') || '';
            const m = href.match(/\/job_detail\/([^.?#]+)\.html/);
            if (m) {
                const jobId = m[1];
                let securityId = '';
                let lid = '';
                try {
                    // 尝试从 URL 参数中解析 securityId 和 lid
                    const urlObj = new URL(href, window.location.origin);
                    securityId = urlObj.searchParams.get('securityId') || '';
                    lid = urlObj.searchParams.get('lid') || '';
                } catch (e) { }

                if (!seen.has(jobId)) {
                    seen.add(jobId);
                    const jobName = cleanStr(nameLink.textContent);
                    const cardEl = nameLink.closest('.job-card-wrap, .job-card-wrapper, .card-area, .job-card-box') || cardWrap;
                    const listObj = interceptedListJobs.get(jobId);
                    const compEl = cardEl.querySelector('.boss-name, .company-name, .company-info a');
                    const companyName = cleanStr(compEl?.textContent) || (listObj && listObj.brandName) || '';
                    list.push({ jobId, securityId, lid, el: cardEl, link: nameLink, jobName, companyName });
                }
            }
        });
        return list;
    }

    // 过滤本轮已处理、历史已抓取（当开启 skipScraped 时）及黑名单企业的职位卡片，避免无效点击触发风控
    function filterPendingJobs(allJobs) {
        let skippedScraped = 0;
        let skippedBlacklisted = 0;
        const pending = [];

        for (const job of allJobs) {
            if (sessionProcessedIds.has(job.jobId)) continue;

            if (isSkipScraped) {
                if (scrapedIds.has(job.jobId)) {
                    sessionProcessedIds.add(job.jobId);
                    skippedScraped++;
                    continue;
                }
                if (job.companyName && isCompanyBlacklisted(job.companyName)) {
                    sessionProcessedIds.add(job.jobId);
                    skippedBlacklisted++;
                    console.log(`[Boss Scraper] 🚫 跳过黑名单企业职位: 【${job.companyName}】${job.jobName}`);
                    continue;
                }
            }
            pending.push(job);
        }

        if (skippedScraped > 0 || skippedBlacklisted > 0) {
            console.log(`[Boss Scraper] 🛡️ 防风控预筛：自动跳过已抓职位 ${skippedScraped} 个，黑名单企业职位 ${skippedBlacklisted} 个`);
        }
        return pending;
    }

    function refreshJobElementsIfDetached(job) {
        if (job.el && job.el.isConnected && job.link && job.link.isConnected) {
            return;
        }
        const liveLink = document.querySelector(`a[href*="/job_detail/${job.jobId}.html"]`);
        if (liveLink) {
            job.link = liveLink;
            job.el = liveLink.closest('.job-card-wrap, .card-area, .job-card-box') || liveLink.parentElement || job.el;
        }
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

        const allJobs = collectJobsFromDOM();
        if (allJobs.length === 0) {
            alert('未发现职位卡片！请先搜索职位，等列表加载完毕后再开始。');
            isRunning = false;
            notifyPopupStatus('出错: 未发现职位卡片');
            return;
        }

        isRunning = true;
        currentList = filterPendingJobs(allJobs);
        currentIndex = 0;

        if (currentList.length === 0) {
            if (isAutoScroll) {
                notifyPopupStatus('当前可见职位均已抓过，正在滚动加载新职位...');
                loadMoreByScroll();
            } else {
                alert('当前可见职位已全部抓取（或已在缓存/黑名单中）！');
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

        // 视线回到左侧列表，结束上一张卡片的详情阅读滚动
        cancelDetailPanelReading();

        const job = currentList[currentIndex];
        refreshJobElementsIfDetached(job);
        highlightJobCard(job.el, 'processing');

        const stepToken = ++currentStepToken;
        isWaitingForDetail = true;
        currentProcessingJobId = job.jobId;

        notifyPopupStatus(`正在处理第 ${currentIndex + 1}/${currentList.length}: ${job.jobName || job.jobId}`);

        // 零点击极速防风控模式：仅提取列表 JSON + 卡片 DOM，不发起任何卡片点击
        if (isListOnlyMode) {
            const listFallbackRow = extractCardFallback(job);
            listFallbackRow._list_only_mode = true;
            completeCurrentJob(
                job.jobId,
                listFallbackRow,
                `🛡️ [仅抓列表模式 ${scrapedData.length + (scrapedIds.has(job.jobId) ? 0 : 1)}] ${job.jobName || ''} | ${listFallbackRow['薪资待遇'] || ''}`
            );
            return;
        }

        try {
            if (job.el && job.el.scrollIntoView) {
                job.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        } catch (e) { }

        waitTimer = setTimeout(() => {
            if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

            const riskBeforeClick = detectRiskControlDOM();
            if (riskBeforeClick) {
                triggerRiskControlCircuitBreaker(riskBeforeClick);
                return;
            }

            refreshJobElementsIfDetached(job);

            // 仅在开启“跳过已抓取”时才直接命中内存详情缓存；顺序点击模式下按卡片依次真实点击获取
            if (isSkipScraped) {
                const cachedDetail = interceptedDetailJobs.get(job.jobId);
                if (cachedDetail) {
                    console.log(`[Boss Scraper] ⚡ 命中已拦截详情 JSON: ${job.jobId}`);
                    onDetailApiCaptured(cachedDetail);
                    return;
                }
            }

            // 若首张卡片右侧已默认展示详情，优先使用已拦截的完整 detail.json（明文薪资 + 完整公司信息），无缓存再回退 DOM
            if (currentIndex === 0) {
                const initialApiDetail = interceptedDetailJobs.get(job.jobId);
                if (initialApiDetail) {
                    console.log(`[Boss Scraper] ⚡ 首卡命中已拦截详情 JSON，模拟阅读并直接保存: ${job.jobId}`);
                    simulateDetailPanelScroll();
                    onDetailApiCaptured(initialApiDetail);
                    return;
                }
                const initialDomDetail = extractDetailFromDOM(job.jobId, { requireStrictId: true });
                if (initialDomDetail && (initialDomDetail['职位名称'] || initialDomDetail['职位描述'])) {
                    simulateDetailPanelScroll();
                    completeCurrentJob(
                        job.jobId,
                        initialDomDetail,
                        `[Boss Scraper] ⚡ 首卡右侧已展示详情，模拟阅读并提取 DOM: ${job.jobId}`
                    );
                    return;
                }
            }

            const preClickSignature = getDetailBoxSignature();

            // 拟人化依次点击卡片触发右侧详情加载：优先点非 <a> 的 .tag-list 区域，彻底避开标题链接跳转
            const tagListEl = job.el ? job.el.querySelector('.job-info .tag-list, .tag-list') : null;
            const boxEl = (job.el && job.el.matches && job.el.matches('.job-card-box'))
                ? job.el
                : (job.el ? job.el.querySelector('.job-card-box') : null);
            const infoEl = job.el ? job.el.querySelector('.job-info, .job-card-left, .job-card-body') : null;
            const clickTarget = tagListEl || infoEl || boxEl || job.link || job.el;

            sessionDetailClickCount++;
            jobsScrapedSinceRest++;
            performCardClick(clickTarget, true);

            // 点击后短暂等待，再模拟真人在右侧详情区分段滑动阅读 JD
            // （阅读会话独立于 stepToken：详情 API 先返回也不会中断，直到下一张卡片开始处理时才取消）
            simulateDetailPanelScroll(getRandomInt(1100, 1750));

            // 单次充足等待 (3.4s ~ 4.6s)，取消短时二次重点击，大幅降低频控风险
            waitTimer = setTimeout(() => {
                if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

                const riskCheck1 = detectRiskControlDOM();
                if (riskCheck1) {
                    triggerRiskControlCircuitBreaker(riskCheck1);
                    return;
                }

                const checkApi1 = interceptedDetailJobs.get(job.jobId);
                if (checkApi1) {
                    onDetailApiCaptured(checkApi1);
                    return;
                }

                const checkDom1 = extractDetailFromDOM(job.jobId, { requireStrictId: true });
                if (checkDom1 && (checkDom1['职位名称'] || checkDom1['职位描述'])) {
                    completeCurrentJob(
                        job.jobId,
                        checkDom1,
                        `[Boss Scraper] 🎯 DOM 捕获成功: ${job.jobId}`
                    );
                    return;
                }

                const finalDom = extractDetailFromDOM(job.jobId, {
                    requireStrictId: false,
                    preClickSignature,
                    expectedJobName: job.jobName
                });
                if (finalDom && (finalDom['职位名称'] || finalDom['职位描述'])) {
                    completeCurrentJob(
                        job.jobId,
                        finalDom,
                        `[Boss Scraper] 🎯 签名变更 DOM 捕获成功: ${job.jobId}`
                    );
                } else {
                    const cardFallback = extractCardFallback(job);
                    completeCurrentJob(
                        job.jobId,
                        cardFallback,
                        `[Boss Scraper] ⚠️ 详情未返回，使用列表+卡片基础数据兜底保存: ${job.jobId}`
                    );
                }
            }, getRandomInt(3400, 4600));

        }, getRandomInt(600, 1100));
    }

    function scheduleNextJob() {
        if (!isRunning) return;
        clearAllTimers();
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        const stepToken = ++currentStepToken;
        const profile = getSafetyProfile();

        const riskReason = detectRiskControlDOM();
        if (riskReason) {
            triggerRiskControlCircuitBreaker(riskReason);
            return;
        }

        currentIndex++;

        const proceedAfterDelay = () => {
            if (!isRunning || stepToken !== currentStepToken) return;
            if (currentIndex >= currentList.length) {
                if (isAutoScroll) {
                    loadMoreByScroll();
                } else {
                    detachNativeDebugger();
                    alert('🎉 本批职位全部抓完！');
                    isRunning = false;
                    notifyPopupStatus('完毕');
                }
            } else {
                processNext();
            }
        };

        // 如果当前列表已经到底且未开启自动翻页，直接结束，无需等待冷却
        if (currentIndex >= currentList.length && !isAutoScroll) {
            detachNativeDebugger();
            alert('🎉 本批职位全部抓完！');
            isRunning = false;
            notifyPopupStatus('完毕');
            return;
        }

        // 零点击列表模式只需极短间隔
        if (isListOnlyMode) {
            const listDelay = currentIndex >= currentList.length ? getRandomInt(1500, 2500) : getRandomInt(180, 380);
            waitTimer = setTimeout(proceedAfterDelay, listDelay);
            return;
        }

        // 全自动深度冷却续抓
        if (sessionDetailClickCount >= nextDeepCooldownLimit) {
            const reachedCount = sessionDetailClickCount;
            sessionDetailClickCount = 0;
            nextDeepCooldownLimit = getRandomInt(profile.deepMin, profile.deepMax);
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(profile.restMin, profile.restMax);

            const cooldownMs = getRandomInt(profile.deepMsMin, profile.deepMsMax);
            let remainingSec = Math.ceil(cooldownMs / 1000);

            showToast(`🧊 已连续抓取 ${reachedCount} 条，进入 ${remainingSec}s 深度冷却，倒计时结束后将自动继续！`, 6000, '#0284c7');
            notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s 后自动续抓)...`);

            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && stepToken === currentStepToken) {
                    notifyPopupStatus(`🧊 深度冷却中 (${remainingSec}s 后自动续抓)...`);
                } else if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
            }, 1000);

            waitTimer = setTimeout(() => {
                if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
                proceedAfterDelay();
            }, cooldownMs);
            return;
        }

        // 分批疲劳长休眠
        if (jobsScrapedSinceRest >= nextRestLimit) {
            jobsScrapedSinceRest = 0;
            nextRestLimit = getRandomInt(profile.restMin, profile.restMax);
            const restMs = getRandomInt(profile.restMsMin, profile.restMsMax);
            let remainingSec = Math.ceil(restMs / 1000);

            notifyPopupStatus(`☕ 防风控阶段休眠中 (${remainingSec}s)...`);
            restCountdownTimer = setInterval(() => {
                remainingSec--;
                if (remainingSec > 0 && isRunning && stepToken === currentStepToken) {
                    notifyPopupStatus(`☕ 防风控阶段休眠中 (${remainingSec}s)...`);
                } else if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
            }, 1000);

            waitTimer = setTimeout(() => {
                if (restCountdownTimer) {
                    clearInterval(restCountdownTimer);
                    restCountdownTimer = null;
                }
                proceedAfterDelay();
            }, restMs);
            return;
        }

        if (currentIndex >= currentList.length) {
            const scrollWait = getRandomInt(1800, 3000);
            waitTimer = setTimeout(proceedAfterDelay, scrollWait);
            return;
        }

        // 拟人化阅读节奏：安全档 5.0~9.5s / 常规档 3.0~5.5s，25% 概率触发深读停顿
        let delay = getRandomInt(profile.delayMin, profile.delayMax);
        if (Math.random() < 0.25) {
            delay += getRandomInt(1800, 3600);
        }
        notifyPopupStatus(`安全休眠 ${(delay / 1000).toFixed(1)}s (距小休 ${Math.max(1, nextRestLimit - jobsScrapedSinceRest)} 条 / 距大休 ${Math.max(1, nextDeepCooldownLimit - sessionDetailClickCount)} 条)`);
        waitTimer = setTimeout(proceedAfterDelay, delay);
    }

    function dispatchSyntheticScroll() {
        try {
            window.dispatchEvent(new Event('scroll'));
        } catch (e) {}
    }

    if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && isRunning && isPausedForVisibility) {
                isPausedForVisibility = false;
                const resumeToken = ++visibilityResumeToken;
                notifyPopupStatus('页面已恢复可见，即将自动继续下拉抓取...');
                showToast('▶️ 已切回 Boss 页面，自动继续下拉加载职位！', 3000, '#10b981');
                waitTimer = setTimeout(() => {
                    if (isRunning && !document.hidden && resumeToken === visibilityResumeToken) {
                        loadMoreByScroll();
                    }
                }, getRandomInt(600, 1100));
            }
        });
    }

    function pauseForHiddenVisibility() {
        if (isPausedForVisibility) return;
        isPausedForVisibility = true;
        currentStepToken++;
        clearAllTimers();
        notifyPopupStatus('页面在后台/被遮挡，已暂停下拉，切回 Boss 窗口后自动继续');
        showToast('⏸ 页面被遮挡或切到后台，已暂停下拉以防误停，切回 Boss 窗口后将自动继续！', 6000, '#f59e0b');
    }

    function loadMoreByScroll() {
        if (!isRunning) return;
        if (document.hidden) {
            pauseForHiddenVisibility();
            return;
        }
        isPausedForVisibility = false;
        clearAllTimers();
        isWaitingForDetail = false;
        currentProcessingJobId = null;
        const stepToken = ++currentStepToken;

        cancelDetailPanelReading();
        notifyPopupStatus(`正在拟人滚动加载新职位...`);

        let tries = 0;
        let bottomTries = 0;
        let stalledScrollCount = 0;
        let useInstantFallback = false;
        let hasScrolledOnce = false;
        let lastScrollY = window.scrollY;
        let duplicateBatchCount = 0;
        let lastDomCardCount = document.querySelectorAll('.card-area, .job-card-wrap').length;
        scrollSessionInterceptedCount = 0;
        scrollSessionHasNewJobs = false;

        const stepScroll = () => {
            if (!isRunning || stepToken !== currentStepToken) {
                clearAllTimers();
                return;
            }

            // 0. 后台/窗口遮挡检测：不累加 tries、不误判结束，等待切回可见自动恢复
            if (document.hidden) {
                pauseForHiddenVisibility();
                return;
            }

            const riskReason = detectRiskControlDOM();
            if (riskReason) {
                triggerRiskControlCircuitBreaker(riskReason);
                return;
            }

            // 检查上一次滚动是否真实推动了 scrollY，未推进则切换为 instant 兜底
            const currentY = window.scrollY;
            const isBottomNow = (window.innerHeight + currentY) >= (document.documentElement.scrollHeight - 150);
            if (hasScrolledOnce && !isBottomNow) {
                if (Math.abs(currentY - lastScrollY) < 4) {
                    stalledScrollCount++;
                    useInstantFallback = true;
                } else {
                    stalledScrollCount = 0;
                    useInstantFallback = false;
                }
            } else if (isBottomNow) {
                stalledScrollCount = 0;
            }

            tries++;
            lastScrollY = currentY;
            hasScrolledOnce = true;

            // 1. 拟人化随机滚动步长；平滑滚动受阻时降级为 instant 滚动并主动派发 scroll 事件
            const scrollBehavior = useInstantFallback ? 'instant' : 'smooth';
            if (useInstantFallback) {
                const delta = getRandomInt(480, 760);
                window.scrollBy({ top: delta, behavior: 'instant' });
                const allCards = document.querySelectorAll('.card-area, .job-card-wrap');
                const lastCard = allCards[allCards.length - 1];
                if (lastCard && lastCard.scrollIntoView && stalledScrollCount >= 2) {
                    try { lastCard.scrollIntoView({ behavior: 'instant', block: 'end' }); } catch (e) {}
                }
                dispatchSyntheticScroll();
            } else if (Math.random() < 0.15 && window.scrollY > 300) {
                window.scrollBy({ top: -getRandomInt(40, 95), behavior: scrollBehavior });
            } else if (tries % 5 === 0) {
                window.scrollBy({ top: getRandomInt(540, 820), behavior: scrollBehavior });
            } else {
                window.scrollBy({ top: getRandomInt(260, 510), behavior: scrollBehavior });
            }

            // 2. 检测 DOM 中是否已有未被处理（且未在已抓缓存/黑名单中）的新职位卡片
            const pendingJobs = filterPendingJobs(collectJobsFromDOM());
            if (pendingJobs.length > 0) {
                clearAllTimers();
                const wait = getRandomInt(1600, 2800);
                notifyPopupStatus(`发现 ${pendingJobs.length} 个新职位，等待 ${(wait / 1000).toFixed(1)}s`);
                waitTimer = setTimeout(() => {
                    if (isRunning && stepToken === currentStepToken) {
                        startScraping();
                    }
                }, wait);
                return;
            }

            // 2.5 检测页面是否刚刚追加了一批全是重复 ID 的卡片（Boss 推荐流常见现象：整页 15~30 张全是前面出现过的重复卡片）
            const currentDomCardCount = document.querySelectorAll('.card-area, .job-card-wrap').length;
            if (currentDomCardCount > lastDomCardCount) {
                lastDomCardCount = currentDomCardCount;
                duplicateBatchCount++;
                if (duplicateBatchCount <= 6) {
                    tries = Math.min(tries, 4);
                    bottomTries = 0;
                    const allCards = document.querySelectorAll('.card-area, .job-card-wrap');
                    const lastCard = allCards[allCards.length - 1];
                    if (lastCard && lastCard.scrollIntoView) {
                        try { lastCard.scrollIntoView({ behavior: scrollBehavior, block: 'end' }); } catch (e) {}
                    }
                    if (useInstantFallback) dispatchSyntheticScroll();
                    notifyPopupStatus(`跳过新加载的重复卡片批次 (${duplicateBatchCount})，继续下滑...`);
                    scrollPollTimer = setTimeout(stepScroll, getRandomInt(1000, 1750));
                    return;
                }
            }

            // 3. 网络延迟保护：如果滚动期间刚刚拦截到了含有新职位的 JSON 响应
            if (scrollSessionHasNewJobs && (Date.now() - lastJobListInterceptedTime < 3800)) {
                notifyPopupStatus(`已拦截新职位数据，等待页面渲染... (${tries})`);
                if (tries > 8) tries = 8;
                bottomTries = 0;
                scrollPollTimer = setTimeout(stepScroll, getRandomInt(950, 1650));
                return;
            }

            // 4. 滚动至第 12 次时做一次即时触底滚动以激活 IntersectionObserver
            if (tries === 12) {
                window.scrollTo({ top: document.body.scrollHeight - getRandomInt(20, 120), behavior: 'instant' });
                dispatchSyntheticScroll();
            }

            // 5. 收紧触底与结束判定：仅在接口明确 hasMore=false，或页面可见且真正触底时才判定结束
            const isBottom = (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 150);
            if (isBottom) {
                bottomTries++;
            } else {
                bottomTries = 0;
            }

            const apiConfirmedNoMore = lastJobListHasMore === false && tries >= 8;
            const visibleConfirmedBottom = !document.hidden && isBottom && (bottomTries >= 10 || tries >= 16);

            if (apiConfirmedNoMore || visibleConfirmedBottom) {
                clearAllTimers();
                detachNativeDebugger();
                console.log(`[Boss Scraper] 全部抓取完成判定触发: tries=${tries}, bottomTries=${bottomTries}, isBottom=${isBottom}, hasMore=${lastJobListHasMore}`);
                alert(`🎉 抓取完毕！页面已触底且未发现更多待抓新职位，共缓存 ${scrapedData.length} 条数据。`);
                isRunning = false;
                isPausedForVisibility = false;
                notifyPopupStatus('完毕');
                return;
            }

            // 6. 未触底且 API 未确认结束，但连续滚动无进展（可能窗口半遮挡或渲染受限）：降速重试，绝不误停
            if (stalledScrollCount >= 5) {
                tries = Math.min(tries, 12);
                notifyPopupStatus(`⚠️ 滚动位置未变化，可能窗口被遮挡或渲染受限，继续尝试加载...`);
                scrollPollTimer = setTimeout(stepScroll, 3000);
                return;
            }

            if (tries >= 22 && !isBottom && lastJobListHasMore !== false) {
                tries = 12;
                notifyPopupStatus(`页面尚未触底，继续尝试下拉加载...`);
                scrollPollTimer = setTimeout(stepScroll, getRandomInt(2000, 3000));
                return;
            }

            scrollPollTimer = setTimeout(stepScroll, getRandomInt(900, 1750));
        };

        scrollPollTimer = setTimeout(stepScroll, getRandomInt(600, 1100));
    }

    // === 详情页自动抓取逻辑（DOM 就绪轮询 + 等待同步完成后再隐蔽自动关闭） ===
    let isAutoScrapingDetail = false;
    let lastAutoScrapedDetailUrl = '';

    function isJobDetailPage() {
        return location.href.includes('/job_detail/');
    }

    function isDetailDomReady() {
        const titleText = cleanStr(document.querySelector('.info-primary .name h1')?.textContent);
        const descText = cleanStr(document.querySelector('.job-detail-section .job-sec-text')?.textContent);
        const statusText = cleanStr(document.querySelector('.job-status')?.textContent);
        const hasErrorBox = !!document.querySelector('.error-content, .page-not-found');
        const bodyText = (document.body && document.body.innerText) ? document.body.innerText : '';
        const hasClosedHint = /该职位已关闭|该职位已下线|职位不存在|停止招聘/.test(statusText || bodyText.slice(0, 600));
        return Boolean(titleText || descText || hasErrorBox || hasClosedHint);
    }

    function scheduleAutoCloseIfNeeded() {
        const scheduleTabClose = (delayMs) => {
            const finalDelay = (delayMs && delayMs > 0) ? delayMs : getRandomInt(2000, 4200);
            console.log(`[Boss Detail Scraper] 将在 ${finalDelay}ms 后自动关闭后台详情标签页`);
            setTimeout(() => {
                window.close();
                try {
                    chrome.runtime.sendMessage({ action: 'close_current_tab' }).catch(() => {});
                } catch (e) { }
            }, finalDelay);
        };

        // 1. 检查由 boss_interceptor.js 在 document_start 剥离并存入 sessionStorage 的自动关闭配置
        let storedAutoCloseDelay = null;
        try {
            storedAutoCloseDelay = sessionStorage.getItem('__zp_ac_delay__');
            if (storedAutoCloseDelay) {
                sessionStorage.removeItem('__zp_ac_delay__');
            }
        } catch (e) {}

        if (storedAutoCloseDelay) {
            scheduleTabClose(parseInt(storedAutoCloseDelay, 10));
        } else if (location.href.includes('auto_close=1')) {
            const match = location.href.match(/[?&]close_delay=(\d+)/);
            const closeDelay = match ? parseInt(match[1], 10) : getRandomInt(2000, 4200);
            scheduleTabClose(closeDelay);
        } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
            // 2. 向 background 查询当前标签页是否由 BOSS_OPEN_TAB 后台打开
            try {
                chrome.runtime.sendMessage({ action: 'check_boss_auto_close' }, (resp) => {
                    if (chrome.runtime.lastError) return;
                    if (resp && resp.autoClose) {
                        scheduleTabClose(resp.closeDelay);
                    }
                });
            } catch (e) {}
        }
    }

    function triggerDetailAutoScrape() {
        if (!isJobDetailPage()) return;
        const currentUrl = location.href.split('#')[0];
        if (isAutoScrapingDetail || currentUrl === lastAutoScrapedDetailUrl) return;

        isAutoScrapingDetail = true;
        console.log('[Boss Detail Scraper] 检测到进入职位详情页，等待 DOM 就绪:', currentUrl);

        let retries = 0;
        const maxRetries = 20; // 最长轮询 ~8 秒

        const pollTimer = setInterval(() => {
            retries++;

            const riskReason = detectRiskControlDOM();
            if (riskReason) {
                clearInterval(pollTimer);
                isAutoScrapingDetail = false;
                console.warn('[Boss Detail Scraper] 命中风控，跳过自动提取:', riskReason);
                showToast(`🚨 ${riskReason}，已跳过自动提取`, 6000, '#ef4444');
                try {
                    chrome.runtime.sendMessage({
                        action: 'JOB_DETAIL_RISK_ALERT',
                        payload: { platform: 'Boss直聘', reason: riskReason, url: location.href }
                    }).catch(() => {});
                } catch (e) {}
                return;
            }

            if (isDetailDomReady() || retries >= maxRetries) {
                clearInterval(pollTimer);
                lastAutoScrapedDetailUrl = currentUrl;
                const readyStateDesc = isDetailDomReady() ? `DOM 已就绪 (第 ${retries} 次检查)` : '等待 DOM 超时，尝试兜底提取';
                const settleDelay = getRandomInt(800, 1600);
                console.log(`[Boss Detail Scraper] ${readyStateDesc}，${settleDelay}ms 后开始抓取`);

                setTimeout(async () => {
                    try {
                        const finalRisk = detectRiskControlDOM();
                        if (finalRisk) {
                            console.warn('[Boss Detail Scraper] 抓取前命中风控，中止:', finalRisk);
                            showToast(`🚨 ${finalRisk}，已跳过自动提取`, 6000, '#ef4444');
                            try {
                                chrome.runtime.sendMessage({
                                    action: 'JOB_DETAIL_RISK_ALERT',
                                    payload: { platform: 'Boss直聘', reason: finalRisk, url: location.href }
                                }).catch(() => {});
                            } catch (e) {}
                            return;
                        }

                        // 等待详情抓取与 /api/job-details 推送完成后，再执行自动关页，避免竞态丢数
                        await scrapeSinglePage();
                        scheduleAutoCloseIfNeeded();
                    } catch (err) {
                        console.error('[Boss Detail Scraper] 自动抓取执行异常:', err);
                    } finally {
                        isAutoScrapingDetail = false;
                    }
                }, settleDelay);
            }
        }, 400);
    }

    if (isJobDetailPage()) {
        triggerDetailAutoScrape();
    }

    // 监听可能的单页跳转 / URL 变更，确保从列表或校验页跳转至详情页后也能自动触发
    let lastDetailHrefCheck = location.href;
    setInterval(() => {
        if (location.href !== lastDetailHrefCheck) {
            lastDetailHrefCheck = location.href;
            if (isJobDetailPage()) {
                triggerDetailAutoScrape();
            }
        }
    }, 1000);

    window.addEventListener('popstate', () => {
        if (isJobDetailPage()) {
            triggerDetailAutoScrape();
        }
    });

    // === 沟通聊天页面：一键反向提取企业黑名单 ===
    const REJECTION_KEYWORDS = [
        '不合适', '暂不匹配', '暂不考虑', '不符合', '暂不合适', '技能不符',
        '不太匹配', '不搭', '未能通过', '未通过',
        '需要本', '要求本', '必须统招', '学历不符', '要求全日制', '专业不符', '经验不符',
        '感谢关注', '很遗憾', '抱歉', '对不起', '感谢投递', '祝您早日', '祝您找到更合适',
        '招满', '招完', '已招到', '停止招聘', 'hc已满', 'HC已满', '职位已关闭', '暂无合适空缺', '岗位已停'
    ];

    const EXCLUSION_PATTERNS = [
        /不是/g, /不得不/g, /如果不/g, /不见不散/g, /不知/g,
        /不限/g, /不妨/g, /不耽误/g, /不影响/g, /不仅/g, /不论/g
    ];

    function checkRejection(msg) {
        if (!msg || typeof msg !== 'string') return false;
        let filtered = msg.trim();
        for (const pat of EXCLUSION_PATTERNS) {
            filtered = filtered.replace(pat, '');
        }
        for (const kw of REJECTION_KEYWORDS) {
            if (filtered.includes(kw)) return true;
        }
        if (/感谢.*但/i.test(filtered) || /遗憾.*无法/i.test(filtered) || /抱歉.*目前/i.test(filtered)) return true;
        return false;
    }

    function scanAndExtractChatBlacklist() {
        const chatItems = document.querySelectorAll('li[role="listitem"], .geek-chat-list li, .chat-conversation li, .item-box');
        if (!chatItems || chatItems.length === 0) {
            alert('未检测到聊天列表项，请确保当前处于 Boss 直聘沟通页面 (https://www.zhipin.com/web/geek/chat) 且列表已加载。');
            return;
        }

        const candidateCompanies = [];
        const seenCompanies = new Set();

        chatItems.forEach(item => {
            let compElem = item.querySelector('.title-box .name-box span:nth-child(2)') ||
                           item.querySelector('.name-box span:nth-child(2)') ||
                           item.querySelector('.title-box .name-box') ||
                           item.querySelector('.name-box') ||
                           item.querySelector('.company-name');
            let compName = compElem ? compElem.textContent.trim() : '';

            let msgElem = item.querySelector('.last-msg .last-msg-text') ||
                          item.querySelector('.last-msg-text') ||
                          item.querySelector('.last-msg') ||
                          item.querySelector('.text');
            let msgText = msgElem ? msgElem.textContent.trim() : '';

            if (compName) {
                compName = compName.replace(/[·.]{2,}/g, '').replace(/^[【\[(（][^】\])）]+[】\])）]/g, '').trim();
            }

            if (compName && compName.length >= 2 && !seenCompanies.has(compName)) {
                if (checkRejection(msgText)) {
                    seenCompanies.add(compName);
                    candidateCompanies.push({
                        companyName: compName,
                        message: msgText,
                        reason: `沟通婉拒: ${msgText.slice(0, 80)}`,
                        checked: true
                    });
                }
            }
        });

        showBlacklistPreviewModal(candidateCompanies, chatItems.length);
    }

    function showBlacklistPreviewModal(candidates, scannedTotal) {
        const oldModal = document.getElementById('chat-blacklist-modal');
        if (oldModal) oldModal.remove();

        const modal = document.createElement('div');
        modal.id = 'chat-blacklist-modal';
        modal.style.cssText = `
            position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
            background: rgba(15, 23, 42, 0.65); backdrop-filter: blur(8px);
            z-index: 9999999; display: flex; align-items: center; justify-content: center;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        `;

        const card = document.createElement('div');
        card.style.cssText = `
            background: #ffffff; width: 560px; max-width: 90vw; max-height: 85vh;
            border-radius: 16px; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
            display: flex; flex-direction: column; overflow: hidden; animation: modalFadeIn 0.2s ease-out;
        `;

        const header = document.createElement('div');
        header.style.cssText = `
            padding: 20px 24px; border-bottom: 1px solid #f1f5f9; display: flex;
            justify-content: space-between; align-items: center; background: #fafafa;
        `;
        header.innerHTML = `
            <div>
                <h3 style="margin: 0; font-size: 17px; font-weight: 700; color: #0f172a; display: flex; align-items: center; gap: 8px;">
                    <span>🚫 聊天反向提取企业黑名单</span>
                    <span style="font-size: 12px; font-weight: normal; background: #fee2e2; color: #b91c1c; padding: 2px 8px; border-radius: 999px;">
                        命中 ${candidates.length} 家
                    </span>
                </h3>
                <p style="margin: 4px 0 0 0; font-size: 13px; color: #64748b;">
                    共扫描当前已加载的 ${scannedTotal} 条会话，识别出 ${candidates.length} 家婉拒/停止招聘企业
                </p>
            </div>
            <button id="modal-close-btn" style="background: none; border: none; font-size: 20px; color: #94a3b8; cursor: pointer;">✕</button>
        `;

        const body = document.createElement('div');
        body.style.cssText = `padding: 16px 24px; overflow-y: auto; flex: 1; min-height: 180px;`;

        if (candidates.length === 0) {
            body.innerHTML = `
                <div style="text-align: center; padding: 40px 20px; color: #64748b;">
                    <div style="font-size: 40px; margin-bottom: 12px;">🎉</div>
                    <div style="font-weight: 600; color: #334155; margin-bottom: 6px;">未发现明确婉拒记录</div>
                    <div style="font-size: 13px;">当前已加载的对话中暂无明确拒绝、学历限制或招满信息。若有更多历史对话，可先在页面向下滑动加载更多后再点击扫描。</div>
                </div>
            `;
        } else {
            let listHtml = `
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-size: 13px; color: #475569;">
                    <label style="cursor: pointer; display: flex; align-items: center; gap: 6px;">
                        <input type="checkbox" id="modal-select-all" checked> 全选 (${candidates.length})
                    </label>
                    <span style="color: #94a3b8; font-size: 12px;">提示：可取消勾选不需要拉黑的企业</span>
                </div>
                <div style="display: flex; flex-direction: column; gap: 8px;">
            `;

            candidates.forEach((c, idx) => {
                listHtml += `
                    <div style="padding: 10px 14px; background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; display: flex; align-items: flex-start; gap: 10px;">
                        <input type="checkbox" class="candidate-chk" data-index="${idx}" ${c.checked ? 'checked' : ''} style="margin-top: 3px; cursor: pointer;">
                        <div style="flex: 1; min-width: 0;">
                            <div style="font-weight: 600; color: #1e293b; font-size: 14px;">${c.companyName}</div>
                            <div style="font-size: 12px; color: #e11d48; margin-top: 2px; word-break: break-all; line-height: 1.4;">
                                💬 ${c.message}
                            </div>
                        </div>
                    </div>
                `;
            });
            listHtml += `</div>`;
            body.innerHTML = listHtml;
        }

        const footer = document.createElement('div');
        footer.style.cssText = `
            padding: 16px 24px; border-top: 1px solid #f1f5f9; display: flex;
            justify-content: flex-end; align-items: center; gap: 12px; background: #fafafa;
        `;
        footer.innerHTML = `
            <button id="modal-cancel-btn" style="padding: 8px 16px; border: 1px solid #cbd5e1; background: #fff; color: #475569; border-radius: 8px; font-size: 14px; cursor: pointer;">关闭</button>
            ${candidates.length > 0 ? `
                <button id="modal-sync-btn" style="padding: 8px 20px; border: none; background: #ef4444; color: #fff; font-weight: 600; border-radius: 8px; font-size: 14px; cursor: pointer; display: flex; align-items: center; gap: 6px;">
                    <span>⛔ 一键同步至黑名单</span>
                </button>
            ` : ''}
        `;

        card.appendChild(header);
        card.appendChild(body);
        card.appendChild(footer);
        modal.appendChild(card);
        document.body.appendChild(modal);

        // Bind events
        const closeModal = () => modal.remove();
        header.querySelector('#modal-close-btn').addEventListener('click', closeModal);
        footer.querySelector('#modal-cancel-btn').addEventListener('click', closeModal);

        const selectAllChk = body.querySelector('#modal-select-all');
        if (selectAllChk) {
            selectAllChk.addEventListener('change', (e) => {
                const checked = e.target.checked;
                body.querySelectorAll('.candidate-chk').forEach(chk => {
                    chk.checked = checked;
                    const i = parseInt(chk.getAttribute('data-index'));
                    if (candidates[i]) candidates[i].checked = checked;
                });
            });
        }

        body.querySelectorAll('.candidate-chk').forEach(chk => {
            chk.addEventListener('change', (e) => {
                const i = parseInt(e.target.getAttribute('data-index'));
                if (candidates[i]) candidates[i].checked = e.target.checked;
            });
        });

        const syncBtn = footer.querySelector('#modal-sync-btn');
        if (syncBtn) {
            syncBtn.addEventListener('click', async () => {
                const selected = candidates.filter(c => c.checked);
                if (selected.length === 0) {
                    alert('请至少勾选一家要加入黑名单的企业！');
                    return;
                }

                syncBtn.disabled = true;
                syncBtn.textContent = '正在同步...';

                // 1. 优先写入扩展本地存储 blacklisted_companies，确保抓取列表时也能立即跳过这些黑名单企业
                chrome.storage.local.get(['blacklisted_companies'], (storageRes) => {
                    const existing = Array.isArray(storageRes.blacklisted_companies) ? storageRes.blacklisted_companies : [];
                    const mergedSet = new Set(existing);
                    selected.forEach(s => {
                        if (s.companyName) {
                            mergedSet.add(s.companyName);
                            const norm = normalizeCompanyNameForMatch(s.companyName);
                            if (norm) blacklistedCompanies.add(norm);
                        }
                    });
                    chrome.storage.local.set({ blacklisted_companies: Array.from(mergedSet) });
                });

                try {
                    const payload = {
                        companies: selected.map(s => ({
                            companyName: s.companyName,
                            reason: s.reason,
                            source: 'chat_rejection'
                        }))
                    };

                    const resp = await JobPilotApi.fetch('/api/blacklist', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });
                    const res = await resp.json();

                    if (res && res.success) {
                        alert(`✅ 成功将 ${selected.length} 家企业加入黑名单（已同步至插件本地缓存与看板服务）！`);
                        closeModal();
                    } else {
                        alert(`✅ 已将 ${selected.length} 家企业写入插件本地黑名单（本地看板服务返回: ${res?.error || '异常'}）`);
                        closeModal();
                    }
                } catch (err) {
                    alert(`✅ 已将 ${selected.length} 家企业写入插件本地黑名单！\n（注：本地看板 http://localhost:3000 未开启，仅保存在插件本地）`);
                    closeModal();
                }
            });
        }
    }

    function initBossChatBlacklistExtractor() {
        if (document.getElementById('boss-chat-blacklist-trigger')) return;

        const floatBtn = document.createElement('div');
        floatBtn.id = 'boss-chat-blacklist-trigger';
        floatBtn.innerHTML = `
            <div style="
                position: fixed; right: 28px; bottom: 85px; z-index: 99999;
                background: linear-gradient(135deg, #ef4444, #dc2626);
                color: #fff; padding: 10px 18px; border-radius: 999px;
                box-shadow: 0 10px 25px -5px rgba(239, 68, 68, 0.5), 0 8px 10px -6px rgba(239, 68, 68, 0.4);
                cursor: pointer; display: flex; align-items: center; gap: 8px;
                font-size: 14px; font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, sans-serif;
                transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
                border: 2px solid rgba(255, 255, 255, 0.2);
            " onmouseover="this.style.transform='scale(1.05) translateY(-2px)'" onmouseout="this.style.transform='none'">
                <span>🚫</span>
                <span>扫描婉拒企业拉黑</span>
            </div>
        `;

        floatBtn.addEventListener('click', () => {
            scanAndExtractChatBlacklist();
        });

        document.body.appendChild(floatBtn);
    }

    if (location.href.includes('/web/geek/chat')) {
        setTimeout(initBossChatBlacklistExtractor, 1500);
    }
})();
