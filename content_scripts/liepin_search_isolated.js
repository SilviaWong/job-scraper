(function () {
    'use strict';

    // ==========================================
    // LIEPIN SEARCH ISOLATED WORLD LOGIC (Master & Worker Mode for www.liepin.com)
    // ==========================================

    const isMaster = window.self === window.top && window.location.href.includes('liepin.com/zhaopin');
    const isDetail = location.href.includes('/job/') || location.href.includes('/a/') || location.href.includes('safecenter') || document.title.includes("安全验证");
    const isIframe = window !== window.top;

    // --- 字符串与时间清洗工具函数 (参考 Boss 直聘对齐) ---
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
            activeTime = `${yyyy}-${mm}-${dd}`;
        }
        return activeTime;
    }

    // 页面提示 Toast
    function showToast(msg) {
        if (isIframe) return; // iframe 内不显示 Toast，避免干扰
        const div = document.createElement('div');
        div.textContent = msg;
        div.style.cssText = `
            position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
            background: #ff7f00; color: white; padding: 12px 24px;
            border-radius: 8px; z-index: 99999999; font-size: 15px; font-weight: bold; pointer-events: none;
            box-shadow: 0 4px 12px rgba(0,0,0,0.25); transition: opacity 0.5s;
        `;
        document.body.appendChild(div);
        setTimeout(() => {
            div.style.opacity = '0';
            setTimeout(() => div.remove(), 500);
        }, 3000);
    }

    // --- 详情页数据解析函数 ---
    function parseLiepinDetailPage() {
        const bodyText = document.body.innerText || "";

        // 1. 安全拦截检测
        const isBlocked = bodyText.includes("发送短信获取") || bodyText.includes("安全验证") || location.href.includes("safecenter") || document.title.includes("安全拦截");
        if (isBlocked) {
            return { isBlocked: true, isClosed: false };
        }

        // 2. 职位停招/下线检测
        const isClosed = bodyText.includes("职位已停止招聘") || bodyText.includes("该职位已下线") || document.title.includes("停止招聘") || bodyText.includes("该职位已暂停招聘") || bodyText.includes("职位已关闭") || bodyText.includes("很抱歉，你所访问的页面不存在") || bodyText.includes("职位不存在");

        // 3. 提取 JSON-LD 与 cambrian.jsonld
        let ldJson = null;
        let cambrianJson = null;
        const scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (let s of scripts) {
            try {
                const parsed = JSON.parse(s.innerHTML.replace(/[\r\n\t]+/g, ' '));
                if (parsed["@type"] === "JobPosting") {
                    ldJson = parsed;
                } else if (parsed["@context"] && parsed["@context"].includes("cambrian.jsonld")) {
                    cambrianJson = parsed;
                }
            } catch (e) { }
        }
        ldJson = ldJson || {};

        // 3.1 提取猎聘官方内嵌全局配置 var $CONFIG = { ... }
        let pageConfig = {};
        try {
            const allScripts = document.querySelectorAll('script');
            for (let i = 0; i < allScripts.length; i++) {
                const sText = allScripts[i].textContent || allScripts[i].innerText || '';
                if (sText.includes('$CONFIG') && sText.includes('jobId')) {
                    const match = sText.match(/\$CONFIG\s*=\s*(\{[\s\S]*?\});/);
                    if (match) {
                        try {
                            pageConfig = JSON.parse(match[1]);
                        } catch (err) {
                            pageConfig = (new Function(`return ${match[1]}`))();
                        }
                        break;
                    }
                }
            }
        } catch (e) {
            console.warn("提取猎聘 $CONFIG 失败:", e);
        }

        // 4. 提取职位 ID (优先使用权威的 $CONFIG.jobId)
        let jobId = '';
        if (pageConfig.jobId) {
            jobId = String(pageConfig.jobId);
        } else {
            const m = location.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.s?html/);
            jobId = m ? m[1] : (ldJson.identifier || `ID_${Date.now()}`);
        }

        // 5. 提取补充 DOM 数据
        const domData = {};
        domData.pageConfig = pageConfig;
        if (cambrianJson) {
            domData.cambrianPubDate = cambrianJson.pubDate;
            domData.cambrianUpDate = cambrianJson.upDate;
        }

        const domUpdateTimeNode = document.querySelector('.time-factor-wrap') || document.querySelector('.update-time');
        if (domUpdateTimeNode) domData.domUpdateTime = (domUpdateTimeNode.innerText || "").replace("更新时间：", "").trim();

        const descNode = document.querySelector('[data-selector="job-intro-content"]') ||
            document.querySelector('.job-intro-content') ||
            document.querySelector('.job-intro') ||
            document.querySelector('.job-description') ||
            document.querySelector('.job-detail') ||
            document.querySelector('.job-desc') ||
            document.querySelector('div[class*="job-intro"]') ||
            document.querySelector('div[class*="job-desc"]');

        let rawDesc = descNode ? (descNode.innerText || "").trim() : (ldJson.description || "");
        if (isClosed && !rawDesc) {
            rawDesc = "该职位已停止招聘或下线";
        }
        ldJson.description = rawDesc;

        const salaryNode = document.querySelector('.salary') || document.querySelector('.job-apply-container-left .salary');
        if (salaryNode) domData.salary = cleanStr(salaryNode.textContent);

        const propsNode = document.querySelector('.job-properties') || document.querySelector('.job-apply-container-left .labels');
        let propTexts = [];
        if (propsNode) {
            const spans = propsNode.querySelectorAll('span');
            if (spans.length > 0) {
                propTexts = Array.from(spans).map(s => cleanStr(s.textContent)).filter(Boolean);
            } else {
                propTexts = cleanStr(propsNode.textContent).split(/[\s·/]+/).filter(Boolean);
            }
            domData.jobProperties = propTexts.join(' / ');
        }

        const welfareLabels = document.querySelectorAll('.job-apply-container-left .labels span, .welfare-list span');
        if (welfareLabels.length > 0) {
            domData.welfareTags = Array.from(welfareLabels).map(span => cleanStr(span.textContent)).filter(Boolean).join(', ');
        }

        const recruiterNode = document.querySelector('.recruiter-container');
        if (recruiterNode) {
            const infoArray = [];
            const spans = recruiterNode.querySelectorAll('.name-box .name, .recruiter-name, .title-box span, .recruiter-title');
            spans.forEach(span => {
                const text = cleanStr(span.textContent);
                if (text) infoArray.push(text);
            });
            domData.recruiterInfo = infoArray;
        }

        const companyIntroNode = document.querySelector('.company-intro-container');
        if (companyIntroNode) domData.companyIntro = cleanStr(companyIntroNode.textContent);

        domData.additionalBlocks = [];
        const dlNodes = document.querySelectorAll('dl');
        dlNodes.forEach(dl => {
            const dt = dl.querySelector('dt');
            if (dt) {
                const titleText = cleanStr(dt.textContent);
                if (titleText === "其他信息") {
                    const dds = dl.querySelectorAll('dd');
                    const contents = Array.from(dds).map(dd => cleanStr(dd.textContent)).filter(Boolean);
                    if (contents.length > 0) {
                        domData.additionalBlocks.push({ title: titleText, content: contents });
                    }
                }
            }
        });

        const compInfoNode = document.querySelector('.company-info-container');
        if (compInfoNode) {
            domData.companyExtraInfo = {};
            const labelBoxes = compInfoNode.querySelectorAll('.label-box');
            labelBoxes.forEach(box => {
                const labelEl = box.querySelector('.label');
                const textEl = box.querySelector('.text');
                if (labelEl && textEl) {
                    const label = cleanStr(labelEl.textContent).replace(/[:：]/g, "");
                    const text = cleanStr(textEl.textContent);
                    if (label) domData.companyExtraInfo[label] = text;
                }
            });
        }

        const hotCompanies = [];
        const hotLinkNodes = document.querySelectorAll('.common-hot-links-content a, .recommend-company-list a');
        hotLinkNodes.forEach(a => {
            const compLink = a.href;
            let cName = "";
            const nameEl = a.querySelector('.company-name');
            if (nameEl) {
                cName = cleanStr(nameEl.textContent);
            } else {
                cName = cleanStr(a.textContent);
            }
            const match = compLink.match(/\/company\/(\d+)\/?/);
            if (match && cName) {
                hotCompanies.push({
                    compId: match[1],
                    compLink: compLink,
                    compName: cName
                });
            }
        });
        ldJson.supplementalDomData = domData;

        // 6. 综合各维度字段构造标准化职位行
        const jobTitle = cleanStr(document.querySelector('h1[data-selector="job-intro-title"]')?.textContent || document.querySelector('.job-apply-container-left .title-box h1')?.textContent || document.querySelector('.job-title-box h1')?.textContent || document.querySelector('h1.name')?.textContent || ldJson?.title || document.querySelector('h1')?.textContent);
        const salary = domData.salary || cleanStr(ldJson?.baseSalary) || '';

        let workLocation = '';
        let workExp = '';
        let eduReq = '';

        propTexts.forEach(p => {
            if (p.includes('年') || p.includes('经验') || p.includes('应届') || p.includes('在读')) {
                if (!workExp) workExp = p;
            } else if (p.includes('专科') || p.includes('大专') || p.includes('本科') || p.includes('硕士') || p.includes('博士') || p.includes('中专') || p.includes('高中') || p.includes('学历')) {
                if (!eduReq) eduReq = p;
            } else if (!workLocation) {
                workLocation = p;
            }
        });

        if (!workLocation && ldJson.jobLocation) {
            const addr = ldJson.jobLocation.address || ldJson.jobLocation;
            workLocation = cleanStr(addr.addressLocality || addr.addressRegion || '');
        }
        if (!workExp && ldJson.experienceRequirements) workExp = cleanStr(ldJson.experienceRequirements);
        if (!eduReq && (ldJson.educationRequirements || ldJson.educationalLevel)) eduReq = cleanStr(ldJson.educationRequirements || ldJson.educationalLevel);

        let hrName = '';
        let hrTitle = '';
        let hrActive = '';
        let hrCompany = '';
        if (recruiterNode) {
            hrName = cleanStr(recruiterNode.querySelector('.name-box .name, .recruiter-name')?.textContent);
            hrTitle = cleanStr(recruiterNode.querySelector('.title-box span, .recruiter-title')?.textContent);
            hrActive = formatActiveTime(recruiterNode.querySelector('.active-time, .status-box, .recruiter-status, .time, .online-tag')?.textContent);
            if (domData.recruiterInfo && domData.recruiterInfo.length >= 3) {
                hrCompany = domData.recruiterInfo[2].replace(/^[·\s]+/, '').trim();
            }
        }

        let compName = pageConfig.compName || cleanStr(compInfoNode?.querySelector('.company-name')?.textContent || document.querySelector('.company-intro-container .company-name')?.textContent || document.querySelector('.job-apply-container-left .company-name')?.textContent || ldJson?.hiringOrganization?.name);
        let compFullName = (domData.companyExtraInfo && domData.companyExtraInfo['企业全称']) || (domData.companyExtraInfo && domData.companyExtraInfo['公司全称']) || compName;
        let compIndustry = (domData.companyExtraInfo && domData.companyExtraInfo['企业行业']) || (domData.companyExtraInfo && domData.companyExtraInfo['行业']) || cleanStr(ldJson?.industry);
        let compScale = (domData.companyExtraInfo && domData.companyExtraInfo['企业规模']) || (domData.companyExtraInfo && domData.companyExtraInfo['规模']) || '';
        let compType = (domData.companyExtraInfo && domData.companyExtraInfo['企业性质']) || (domData.companyExtraInfo && domData.companyExtraInfo['类型']) || '';

        // 优先从官方 $CONFIG.compId 提取公司 ID，次选 hiringOrganization.sameAs，彻底避免误取右侧推荐公司
        let compId = '';
        if (pageConfig.compId) {
            compId = String(pageConfig.compId);
        } else if (ldJson?.hiringOrganization?.sameAs) {
            const mC = ldJson.hiringOrganization.sameAs.match(/\/company\/(\d+)\/?/);
            if (mC) compId = mC[1];
        }
        if (!compId) {
            const compLinkEl = document.querySelector('.company-info-container a[href*="/company/"]') ||
                               document.querySelector('.company-intro-container a[href*="/company/"]') ||
                               document.querySelector('.job-apply-container-left a[href*="/company/"]');
            if (compLinkEl) {
                const mC = compLinkEl.href.match(/\/company\/(\d+)\/?/);
                if (mC) compId = mC[1];
            }
        }

        // 岗位性质与代招类型
        const jobKind = pageConfig.jobKind != null ? String(pageConfig.jobKind) : '';
        const isProxy = (jobKind === "1" || hrCompany.includes('人力') || hrCompany.includes('猎头'));
        const jobTypeProxy = isProxy ? '猎头/代招' : '';
        const hrId = pageConfig.jobOwnerId ? String(pageConfig.jobOwnerId) : '';
        const traceId = (pageConfig.traceId && typeof pageConfig.traceId === 'object') ? (pageConfig.traceId.initial || '') : (pageConfig.traceId || '');

        // 详细完整地址 (优先门牌，若无门牌且与工作地点重复则保持纯净)
        let compAddress = cleanStr(document.querySelector('.job-address, .work-address, .location-address')?.textContent || (ldJson?.jobLocation?.address?.streetAddress) || '');

        let fullDescription = cleanMultiLineStr(rawDesc);
        if (domData.additionalBlocks && domData.additionalBlocks.length > 0) {
            domData.additionalBlocks.forEach(b => {
                if (b.title && b.content && b.content.length > 0) {
                    fullDescription += `\n\n【${b.title}】\n` + b.content.join('\n');
                }
            });
        }

        // 技能标签精准提取与去重（彻底排除标题、薪资、地点、经验、学历及状态词）
        const excludeSet = new Set([
            jobTitle,
            salary,
            workLocation,
            workExp,
            eduReq,
            '招1人', '招若干人', '招人', '今日更新', '前更新', '更新', '招聘中', '猎聘'
        ]);
        propTexts.forEach(p => excludeSet.add(p));

        const skillElements = document.querySelectorAll('.job-intro-keyword span, [data-selector="job-intro-keyword"] span, .tag-box span, .tag-list span, .job-keyword-list li');
        const skillSet = new Set();
        skillElements.forEach(el => {
            if (el.closest('h1, .salary, .job-properties, .recruiter-container, .company-info-container')) return;
            const txt = cleanStr(el.textContent);
            if (!txt || excludeSet.has(txt)) return;
            if (/\d+[-~]\d+[kK]|\d+薪/.test(txt)) return;
            if (/\d+年|应届|专科|大专|本科|硕士|博士|招\d+人|更新/.test(txt)) return;
            skillSet.add(txt);
        });
        const skills = Array.from(skillSet).join(',');

        const pageUpdateTime = domData.domUpdateTime || '';
        const lastRefreshTime = (cambrianJson && (cambrianJson.upDate || cambrianJson.pubDate)) || ldJson.datePosted || '';

        const row = {
            '职位ID': jobId,
            '平台': 'liepin',
            '数据来源': 'liepin_single_details',
            'platform': 'liepin',
            'dataSource': 'liepin_single_details',
            '职位名称': jobTitle,
            '招聘状态': isClosed ? '已下线' : '招聘中',
            '薪资待遇': salary,
            '工作地点': workLocation,
            '工作经验': workExp,
            '学历要求': eduReq,
            '职位描述': fullDescription,
            '技能标签': skills,
            'HR_ID': hrId,
            'HR姓名': hrName,
            'HR职位': hrTitle,
            'HR活跃度': hrActive,
            'HR所属公司': hrCompany,
            '岗位类型_外包猎头': jobTypeProxy,
            'jobKind': jobKind,
            '公司名称': compName,
            '公司全称': compFullName,
            '公司行业': compIndustry,
            '公司规模': compScale,
            '公司福利': domData.welfareTags || '',
            '法定代表人': (domData.companyExtraInfo && domData.companyExtraInfo['法定代表人']) || '',
            '成立日期': (domData.companyExtraInfo && (domData.companyExtraInfo['成立日期'] || domData.companyExtraInfo['注册时间'])) || '',
            '企业类型': compType,
            '经营状态': (domData.companyExtraInfo && domData.companyExtraInfo['经营状态']) || '',
            '注册资金': (domData.companyExtraInfo && domData.companyExtraInfo['注册资本']) || '',
            '公司ID': compId,
            '详细完整地址': compAddress,
            '页面更新时间': pageUpdateTime,
            '最后刷新时间': lastRefreshTime,
            '精确更新时间': pageUpdateTime || lastRefreshTime,
            '抓取时间': new Date().toLocaleString(),
            'pageConfig': pageConfig,
            'traceId': traceId,
            'jobDetail': ldJson
        };

        return {
            row,
            jobId,
            ldJson,
            hotCompanies,
            isClosed,
            isBlocked
        };
    }

    // --- 保存详情至 liepin_single_details 影子库与企业库（服务端同步与本地存储解耦） ---
    async function saveLiepinSingleDetail(row, hotCompanies = [], isSilent = false) {
        const jobId = row['职位ID'];
        const cId = row['公司ID'];
        const cFullName = row['公司全称'] || row['公司名称'];
        const nowStr = new Date().toLocaleString();

        let currentCompData = null;
        if (cId || cFullName) {
            currentCompData = {
                compId: cId || '',
                '公司ID': cId || '',
                compName: row['公司名称'] || '',
                '公司名称': row['公司名称'] || '',
                compFullName: cFullName || '',
                '公司全称': cFullName || '',
                compIndustry: row['公司行业'] || '',
                '公司行业': row['公司行业'] || '',
                compScale: row['公司规模'] || '',
                '公司规模': row['公司规模'] || '',
                compType: row['企业类型'] || '',
                '企业类型': row['企业类型'] || '',
                compAddress: row['详细完整地址'] || '',
                '详细完整地址': row['详细完整地址'] || '',
                platform: 'liepin',
                '平台': 'liepin',
                sourcePlatform: '猎聘',
                dataSource: 'liepin_single_details_company_card',
                '数据来源': 'liepin_single_details_company_card',
                '抓取时间': row['抓取时间'] || nowStr,
                updateTime: nowStr
            };
        }

        const rowToSync = {
            ...row,
            companyCard: currentCompData
        };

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
                console.log('[Liepin Scraper] Local server single detail sync failed:', err);
                return { synced: false, error: err && err.message ? err.message : String(err) };
            }
        })();

        const storageSavePromise = new Promise((resolve) => {
            let settled = false;
            const done = (r) => { if (!settled) { settled = true; clearTimeout(tid); resolve(r); } };
            const tid = setTimeout(() => done({ saved: false, error: 'timeout' }), 6000);
            try {
                chrome.storage.local.get(['liepin_single_details', 'liepin_companies_db_v1'], (res) => {
                    if (chrome.runtime && chrome.runtime.lastError) {
                        done({ saved: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    try {
                        const safeRes = (res && typeof res === 'object') ? res : {};
                        const list = Array.isArray(safeRes.liepin_single_details) ? safeRes.liepin_single_details : [];
                        const idx = list.findIndex(item => item && item['职位ID'] === jobId);
                        if (idx >= 0) {
                            list[idx] = row;
                        } else {
                            list.push(row);
                        }

                        let compList = Array.isArray(safeRes.liepin_companies_db_v1) ? safeRes.liepin_companies_db_v1 : [];
                        if (currentCompData) {
                            const cIdx = compList.findIndex(c => c && ((cId && String(c.compId) === String(cId)) || (!cId && (c.compFullName === cFullName || c.compName === cFullName))));
                            if (cIdx >= 0) {
                                compList[cIdx] = { ...compList[cIdx], ...currentCompData };
                            } else {
                                compList.push({ ...currentCompData, createTime: nowStr });
                            }
                        }

                        if (hotCompanies && hotCompanies.length > 0) {
                            hotCompanies.forEach(h => {
                                if (h.compId && !compList.some(c => c && String(c.compId) === String(h.compId))) {
                                    compList.push({
                                        compId: String(h.compId),
                                        compName: h.compName,
                                        compFullName: h.compName,
                                        compLink: h.compLink,
                                        platform: 'liepin',
                                        dataSource: 'liepin_companies_db_v1',
                                        '平台': 'liepin',
                                        '数据来源': 'liepin_companies_db_v1',
                                        createTime: nowStr,
                                        updateTime: nowStr
                                    });
                                }
                            });
                        }

                        chrome.storage.local.set({
                            'liepin_single_details': list,
                            'liepin_companies_db_v1': compList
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

        if (!isSilent) {
            showToast(serverResult.synced ? '✅ 猎聘职位详情已自动抓取并同步至本地看板！' : '⚠️ 猎聘详情已抓取，但本地看板同步失败');
        }
        const isExpired = Boolean(
            (serverResult.data && serverResult.data.stats && serverResult.data.stats.expiredCount > 0) ||
            row.isClosed ||
            (!row['公司全称'] && !row['职位名称'] && !row['公司名称']) ||
            /职位已关闭|职位已失效|已下线|已下架|停止招聘/.test(row['招聘状态'] || '')
        );
        try {
            chrome.runtime.sendMessage({
                action: 'JOB_DETAIL_SYNCED',
                payload: {
                    platform: '猎聘',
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
    }

    // --- 详情页抓取主入口 ---
    if (isDetail && !isMaster) {
        if (isIframe) {
            // === 模式 1: iframe 模式 (搜索页批量抓取 worker) ===
            console.log("🤖 [Liepin Detail Worker] iframe 模式详情页面加载，准备提取...");
            const startTime = Date.now();
            const timer = setInterval(() => {
                const parsed = parseLiepinDetailPage();
                if (parsed.isBlocked) {
                    clearInterval(timer);
                    window.parent.postMessage({
                        type: 'LIEPIN_DETAIL_DATA_ERROR',
                        jobId: location.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/)?.[1] || location.href,
                        error: "BLOCKED_BY_CAPTCHA"
                    }, '*');
                    return;
                }
                if (parsed.isClosed) {
                    clearInterval(timer);
                    window.parent.postMessage({
                        type: 'LIEPIN_DETAIL_DATA_ERROR',
                        jobId: parsed.jobId,
                        error: "OFFLINE"
                    }, '*');
                    return;
                }

                if (parsed.row && (parsed.row['职位描述'] || (parsed.ldJson && parsed.ldJson.description))) {
                    clearInterval(timer);
                    // 存储至影子库
                    saveLiepinSingleDetail(parsed.row, parsed.hotCompanies, true);
                    window.parent.postMessage({
                        type: 'LIEPIN_DETAIL_DATA',
                        jobId: parsed.jobId,
                        detailJson: parsed.ldJson,
                        hotCompanies: parsed.hotCompanies
                    }, '*');
                } else if (Date.now() - startTime > 15000) {
                    clearInterval(timer);
                    window.parent.postMessage({
                        type: 'LIEPIN_DETAIL_DATA_ERROR',
                        jobId: location.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/)?.[1] || location.href,
                        error: "Timeout finding job description"
                    }, '*');
                }
            }, 500);
            return;
        } else {
            // === 模式 2: 独立标签页模式 (参考 BOSS 直聘独立职位抓取) ===
            console.log("🤖 [Liepin Single Detail] 独立职位详情页面加载，2秒后自动提取数据...");
            setTimeout(async () => {
                try {
                    const parsed = parseLiepinDetailPage();
                    if (parsed.isBlocked) {
                        console.warn("⚠️ [Liepin Detail] 遇到安全拦截或短信验证，暂缓抓取");
                        showToast("⚠️ 猎聘提示安全验证，请先在页面完成验证");
                        try {
                            chrome.runtime.sendMessage({
                                action: 'JOB_DETAIL_RISK_ALERT',
                                payload: { platform: '猎聘', reason: '猎聘详情页触发安全验证/登录拦截', url: location.href }
                            }).catch(() => {});
                        } catch (e) {}
                        return;
                    }

                    if (parsed.row) {
                        await saveLiepinSingleDetail(parsed.row, parsed.hotCompanies, false);
                    }

                    const scheduleLiepinClose = (delayMs) => {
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
                        scheduleLiepinClose(match ? parseInt(match[1], 10) : 0);
                    } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                        chrome.runtime.sendMessage({ action: 'check_tab_auto_close' }, (resp) => {
                            if (chrome.runtime.lastError) return;
                            if (resp && resp.autoClose) {
                                scheduleLiepinClose(resp.closeDelay);
                            }
                        });
                    }
                } catch (err) {
                    console.error("[Liepin Single Detail] 抓取职位详情报错:", err);
                    showToast('❌ 抓取报错: ' + err.message);
                }
            }, 2000);
            return;
        }
    }

    if (!isMaster) return;

    // --- Master 模式（支持新版「左列表无限滚动 + 右侧详情卡」与旧版「分页 + iframe」双模式） ---
    const SEARCH_BRIDGE_EVENT = '__liepin_search_bridge__';

    let isRunning = false;
    let isAutoPage = true;
    let openMode = 'iframe';
    let skipScraped = true;
    let globalJobQueue = [];
    let domCardQueue = [];
    let currentCardIndex = 0;
    let lastHasNextPage = null;

    const interceptedListMap = new Map();
    const interceptedDetailCards = new Map();

    let scrapedData = [];
    let scrapedIds = new Set();
    let blacklistedCompanies = new Set();
    let sessionProcessedIds = new Set();
    let activeIframe = null;
    let jobsScrapedSinceRest = 0;
    let nextRestLimit = getRandomInt(7, 11);
    let sessionDetailCount = 0;
    let nextDeepCooldownLimit = getRandomInt(25, 35);
    let consecutiveErrors = 0;

    let scrapedCompanies = [];
    let scrapedCompIds = new Set();

    let sessionQueuedCardIds = new Set(); // 记录本轮已入队/处理过的所有卡片 ID，防止无限滚动后跳回顶部重复处理
    let currentStepToken = 0;
    let isWaitingForDetail = false;
    let currentWaitingJobId = null;
    let waitTimer = null;
    let nextStepTimer = null;
    let restCountdownTimer = null;
    let scrollPollTimer = null;

    function getRandomInt(min, max) {
        return Math.floor(Math.random() * (max - min + 1)) + min;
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
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (nextStepTimer) { clearTimeout(nextStepTimer); nextStepTimer = null; }
        if (restCountdownTimer) { clearInterval(restCountdownTimer); restCountdownTimer = null; }
        if (scrollPollTimer) { clearTimeout(scrollPollTimer); clearInterval(scrollPollTimer); scrollPollTimer = null; }
        if (window.__CURRENT_IFRAME_TIMEOUT__) {
            clearTimeout(window.__CURRENT_IFRAME_TIMEOUT__);
            window.__CURRENT_IFRAME_TIMEOUT__ = null;
        }
    }

    function hasSplitDetailPane() {
        return Boolean(
            document.querySelector('#search-job-detail, [data-tlg-elem-id="c_pc_search_job_detail_card"], [data-tlg-elem-id="c_pc_search_rec_job_card"]')
        );
    }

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
            newRow['数据来源'] = 'liepin_search_data';
            newRow.platform = 'liepin';
            newRow.dataSource = 'liepin_search_data';

            JobPilotApi.fetch('/api/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify([newRow])
            }).then(r => r.json()).then(res => {
                if (res && res.changedJobs && res.changedJobs.length > 0) {
                    const c = res.changedJobs[0];
                    console.log(`%c[Job Monitor] ⚠️ 发现岗位变更: 【${c.companyName}】${c.title} -> ${c.reason || '内容更新'}`, 'color: #ea580c; font-weight: bold;');
                }
            }).catch(err => {
                // 如果本地服务器未开启，这里会忽略错误，不影响原有逻辑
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
            //     // 如果远程服务器未开启，这里会忽略错误，不影响原有逻辑
            //     console.log('[Liepin Scraper] Remote server company sync failed (expected if not running):', err);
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

    // 拟人化点击左侧卡片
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

    // 模拟真人在新版右侧 #search-job-detail 面板内随机分段滚动 2~3 次
    let detailScrollSession = null;
    let detailScrollSeq = 0;

    function cancelRightDetailScroll() {
        if (detailScrollSession) {
            detailScrollSession.cancelled = true;
            detailScrollSession = null;
        }
    }

    function findSplitDetailScrollContainer() {
        const root = document.querySelector('#search-job-detail, [data-tlg-elem-id="c_pc_search_job_detail_card"]');
        if (!root) return null;
        let node = root;
        while (node && node !== document.body) {
            if (node.scrollHeight - node.clientHeight > 20) {
                try {
                    const oy = getComputedStyle(node).overflowY;
                    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node;
                } catch (e) {}
            }
            node = node.parentElement;
        }
        const innerCandidates = Array.from(root.querySelectorAll('div')).filter(el => {
            if (el.scrollHeight - el.clientHeight <= 20) return false;
            try {
                const oy = getComputedStyle(el).overflowY;
                return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
            } catch (e) { return false; }
        });
        return innerCandidates[0] || null;
    }

    function simulateRightDetailScroll(initialDelay = getRandomInt(800, 1400)) {
        cancelRightDetailScroll();
        const session = { id: ++detailScrollSeq, cancelled: false };
        detailScrollSession = session;

        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        (async () => {
            await sleep(initialDelay);
            if (!isRunning || detailScrollSession !== session || session.cancelled) return;
            const container = findSplitDetailScrollContainer();
            if (!container) return;

            const scrollCount = getRandomInt(2, 3);
            for (let i = 0; i < scrollCount; i++) {
                if (!isRunning || detailScrollSession !== session || session.cancelled || !container.isConnected) return;
                const maxTop = container.scrollHeight - container.clientHeight;
                const remaining = maxTop - container.scrollTop;
                if (remaining <= 8) return;

                const delta = (i > 0 && container.scrollTop > 120 && Math.random() < 0.15)
                    ? -getRandomInt(80, 160)
                    : Math.min(remaining, getRandomInt(180, 380));
                if (typeof container.scrollBy === 'function') {
                    container.scrollBy({ top: delta, behavior: 'smooth' });
                } else {
                    container.scrollTop += delta;
                }
                if (i < scrollCount - 1) {
                    await sleep(getRandomInt(650, 1500));
                }
            }
        })().catch(() => {});
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'liepin_start') {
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
                isWaitingForDetail = false;
                currentWaitingJobId = null;
                sessionQueuedCardIds.clear();
                jobsScrapedSinceRest = 0;
                nextRestLimit = getRandomInt(7, 11);
                sessionDetailCount = 0;
                nextDeepCooldownLimit = getRandomInt(25, 35);
                consecutiveErrors = 0;
                loadCache(() => {
                    startScraping();
                });
            }
        } else if (request.action === 'liepin_stop') {
            isRunning = false;
            isWaitingForDetail = false;
            currentWaitingJobId = null;
            currentStepToken++;
            clearAllTimers();
            cancelRightDetailScroll();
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
            handleSearchPayload(request.data);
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

    function enqueueSearchList(newList) {
        if (!Array.isArray(newList) || newList.length === 0) return 0;
        let added = 0;
        for (const j of newList) {
            const jid = extractQueueJobId(j);
            if (jid) {
                interceptedListMap.set(jid, j);
                if (!sessionProcessedIds.has(jid)) {
                    globalJobQueue.push(j);
                    sessionProcessedIds.add(jid);
                    added++;
                }
            }
        }
        return added;
    }

    function handleSearchPayload(data) {
        if (!data || !data.type) return;

        if (data.type === 'LIEPIN_LIST_DATA') {
            if (data.hasNextPage !== undefined) {
                lastHasNextPage = data.hasNextPage;
            }
            const newList = data.data || [];
            const added = enqueueSearchList(newList);
            console.log(`📥 [搜索隔离层] 接收到猎聘列表数据: ${newList.length} 条，新增入队 ${added} 条，缓存总计 ${interceptedListMap.size} 条`);
        } else if (data.type === 'LIEPIN_SEARCH_API_CACHE_RETURNED') {
            if (data.hasNextPage !== undefined && data.hasNextPage !== null) {
                lastHasNextPage = data.hasNextPage;
            }
            const added = enqueueSearchList(data.listData || []);
            if (Array.isArray(data.detailCards)) {
                data.detailCards.forEach(dc => {
                    if (dc && dc.jobId != null) {
                        interceptedDetailCards.set(String(dc.jobId), dc);
                    }
                });
            }
            if (added > 0 || (data.detailCards && data.detailCards.length > 0)) {
                console.log(`📥 [搜索隔离层] 从缓存补回首屏列表 ${added} 条、详情卡 ${data.detailCards ? data.detailCards.length : 0} 条`);
            }
        } else if (data.type === 'LIEPIN_SEARCH_DETAIL_CARD') {
            const jobId = data.jobId != null ? String(data.jobId) : '';
            if (jobId && data.data) {
                interceptedDetailCards.set(jobId, data.data);
                if (isRunning && isWaitingForDetail && currentWaitingJobId === jobId) {
                    onSplitDetailCaptured(jobId, data.data);
                }
            }
        } else if (data.type === 'LIEPIN_DETAIL_DATA') {
            handleDetailData(data.jobId, data.detailJson, data.hotCompanies);
        } else if (data.type === 'LIEPIN_DETAIL_DATA_ERROR') {
            handleDetailDataError(data.jobId, data.error);
        }
    }

    window.addEventListener(SEARCH_BRIDGE_EVENT, (event) => {
        try {
            const data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            handleSearchPayload(data);
        } catch (e) {}
    });

    window.addEventListener('message', (event) => {
        if (event.data && event.data.type) {
            handleSearchPayload(event.data);
        }
    });

    function requestSearchApiCache() {
        try {
            window.dispatchEvent(new CustomEvent(SEARCH_BRIDGE_EVENT, {
                detail: JSON.stringify({ type: 'LIEPIN_SEARCH_REQUEST_API_CACHE' })
            }));
        } catch (e) {}
    }
    requestSearchApiCache();

    function extractCardJobId(c) {
        if (!c) return null;
        const a = c.querySelector('a[href*="/job/"], a[href*="/a/"]');
        if (a) {
            const match = a.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
            if (match) return match[1];
        }
        if (c.tagName && c.tagName.toLowerCase() === 'a') {
            const match = c.href.match(/\/(?:job|a)\/([a-zA-Z0-9_]+)\.shtml/);
            if (match) return match[1];
        }
        const scmHolder = (c.hasAttribute && c.hasAttribute('data-tlg-scm')) ? c : c.querySelector('[data-tlg-scm]');
        if (scmHolder) {
            const scm = scmHolder.getAttribute('data-tlg-scm') || '';
            const m = scm.match(/cid=\d+_([a-zA-Z0-9_]+)/);
            if (m) return m[1];
        }
        const extHolder = (c.hasAttribute && c.hasAttribute('data-tlg-ext')) ? c : c.querySelector('[data-tlg-ext]');
        if (extHolder) {
            try {
                const rawExt = extHolder.getAttribute('data-tlg-ext') || '';
                const decodedExt = rawExt.includes('%7B') ? decodeURIComponent(rawExt) : rawExt;
                const ext = JSON.parse(decodedExt || '{}');
                if (ext.jobId != null) return String(ext.jobId);
            } catch (e) {}
        }
        return null;
    }

    function startScraping() {
        if (interceptedListMap.size === 0) {
            requestSearchApiCache();
        }

        const cards = Array.from(document.querySelectorAll('.job-list-item, [data-tlg-elem-id="c_pc_search_rec_job_card"], [data-tlg-elem-id="c_pc_search_job_listcard"], .job-card-pc-container, .jobCardPcContainer'));
        const seenInScan = new Set();
        domCardQueue = [];
        let missingJsonCount = 0;

        for (let c of cards) {
            if (c.offsetWidth === 0 && c.offsetHeight === 0) {
                continue;
            }
            const jobId = extractCardJobId(c);
            if (jobId && !seenInScan.has(String(jobId))) {
                seenInScan.add(String(jobId));
                sessionQueuedCardIds.add(String(jobId));
                const jsonItem = interceptedListMap.get(String(jobId)) || globalJobQueue.find(j => extractQueueJobId(j) === String(jobId));
                domCardQueue.push({ card: c, jobId: String(jobId), jsonItem: jsonItem });
                if (!jsonItem) {
                    missingJsonCount++;
                }
            }
        }

        if (domCardQueue.length === 0) {
            if (globalJobQueue.length > 0) {
                console.warn('[回退机制] 未在页面上找到职位卡片，回退到按 JSON 队列执行。');
                domCardQueue = globalJobQueue.map(item => ({
                    jobId: extractQueueJobId(item),
                    card: null,
                    jsonItem: item
                })).filter(x => x.jobId);
            } else {
                alert('未发现猎聘职位数据！请先进行职位搜索或刷新页面。');
                isRunning = false;
                notifyPopupStatus('出错: 无数据');
                return;
            }
        }

        console.log(`[DOM扫描] 页面共找到 ${domCardQueue.length} 个职位卡片，其中 ${missingJsonCount} 个缺失JSON数据。`);

        currentCardIndex = 0;
        isRunning = true;
        processNext();
    }

    // 新版右侧详情卡数据整合（兼容 API 拦截与 #search-job-detail DOM 兜底）
    function buildSplitDetailRow(jobId, jsonItem, detailCard) {
        const base = jsonItem || {};
        const job = base.job || {};
        const comp = base.comp || {};
        const rec = base.recruiter || {};
        const dc = detailCard || {};
        const ecomp = dc.ecompDto || {};
        const hunter = dc.hunterDto || {};

        const isHeadhunter = String(dc.jobKind || job.jobKind) === '1';
        const compDisplay = cleanStr(comp.compName || ecomp.compName);
        const compFull = cleanStr(hunter.hunterCompany || comp.fullCompanyName || compDisplay);
        const detailUrl = job.link ? job.link.split('?')[0] : `https://www.liepin.com/${isHeadhunter ? 'a' : 'job'}/${jobId}.shtml`;

        const dutyText = cleanMultiLineStr(dc.jobDuty || '');
        const reqText = cleanMultiLineStr(dc.jobRequires || '');
        const fullDesc = [dutyText, reqText].filter(Boolean).join('\n\n');

        return {
            ...base,
            '平台': 'liepin',
            '职位ID': String(jobId),
            '职位名称': cleanStr(dc.jobTitle || job.title),
            '薪资待遇': cleanStr(dc.salaryName || job.salary),
            '工作地点': cleanStr(dc.workArea || job.dq || job.dqCityName),
            '工作经验': cleanStr(dc.requireWorkYears || job.requireWorkYears),
            '学历要求': cleanStr(dc.requireEduLevel || job.requireEduLevel),
            '招聘人数': cleanStr(dc.recruitCntShow),
            '职位描述': fullDesc,
            '招聘状态': dc.expired ? '已下线' : '招聘中',
            '公司名称': compDisplay,
            '公司全称': compFull,
            '公司行业': cleanStr(ecomp.compIndustry || comp.compIndustry),
            '公司规模': cleanStr(ecomp.compScale || comp.compScale),
            '融资阶段': cleanStr(comp.compStage),
            '岗位类型_外包猎头': isHeadhunter ? '猎头/代招' : '企业直招',
            'HR姓名': cleanStr(hunter.hunterName || rec.recruiterName),
            'HR职位': cleanStr(hunter.hunterTitle || rec.recruiterTitle),
            'HR活跃度': formatActiveTime(dc.imOnlineTime || rec.imShowText || (dc.imOnline || rec.imStatus ? '在线' : '')),
            '刷新时间': cleanStr(dc.refreshTime || dc.updateTimeShow || job.refreshTime),
            '职位链接': detailUrl,
            searchDetailCard: dc,
            jobDetailJson: {
                title: cleanStr(dc.jobTitle || job.title),
                description: fullDesc,
                hiringOrganization: {
                    name: compFull || compDisplay
                }
            }
        };
    }

    function extractSplitDetailFromDOM(expectedJobId) {
        const panel = document.querySelector('#search-job-detail, [data-tlg-elem-id="c_pc_search_job_detail_card"]');
        if (!panel) return null;
        const domJobId = panel.getAttribute('data-job-id');
        if (expectedJobId && domJobId && String(domJobId) !== String(expectedJobId)) {
            return null;
        }
        const title = cleanStr(panel.querySelector('h2')?.textContent);
        const descText = cleanMultiLineStr(panel.innerText || '');
        if (!title && !descText) return null;

        return {
            jobId: expectedJobId,
            jobTitle: title,
            jobDuty: descText
        };
    }

    function onSplitDetailCaptured(jobId, detailCard) {
        if (!isRunning || !isWaitingForDetail) return;
        if (currentWaitingJobId && String(jobId) !== String(currentWaitingJobId)) return;

        isWaitingForDetail = false;
        currentWaitingJobId = null;
        currentStepToken++;
        clearAllTimers();
        consecutiveErrors = 0;

        const currentJobData = domCardQueue[currentCardIndex - 1] || {};
        const jsonItem = currentJobData.jsonItem || interceptedListMap.get(String(jobId)) || {};
        const targetCard = currentJobData.card;

        const row = buildSplitDetailRow(jobId, jsonItem, detailCard);

        if (targetCard) {
            targetCard.style.boxShadow = '0 0 20px rgba(0, 255, 0, 0.8)';
            targetCard.style.border = '2px solid green';
        }

        upsertData(jobId, row, () => {
            console.log(`✅ [猎聘搜索页已抓取] ${row['职位名称'] || jobId} | ${row['薪资待遇'] || ''}`);
            scheduleNextJob();
        });
    }

    function processNext() {
        if (!isRunning) return;
        clearAllTimers();
        cancelRightDetailScroll();

        if (performance && performance.memory) {
            const memoryLimit = performance.memory.jsHeapSizeLimit;
            const memoryUsed = performance.memory.usedJSHeapSize;
            const usageRatio = memoryUsed / memoryLimit;
            if (usageRatio > 0.85) {
                console.log(`⚠️ 浏览器内存占用过高 (${(usageRatio * 100).toFixed(1)}%)，正在保存进度并自动刷新页面...`);
                isRunning = false;
                notifyPopupStatus('内存极高，自动刷新重载...');
                if (activeIframe) { activeIframe.src = 'about:blank'; activeIframe.remove(); activeIframe = null; }
                chrome.storage.local.set({ 'liepin_auto_resume_v1': { autoScroll: isAutoPage } }, () => {
                    location.reload();
                });
                return;
            }
        }

        const splitMode = hasSplitDetailPane();

        if (currentCardIndex >= domCardQueue.length) {
            if (activeIframe) { activeIframe.src = 'about:blank'; activeIframe.remove(); activeIframe = null; }
            if (isAutoPage) {
                if (splitMode) {
                    goToNextPageSplit();
                } else {
                    globalJobQueue = [];
                    goToNextPage();
                }
            } else {
                alert('🎉 当前页面职位抓取完毕！');
                isRunning = false;
                notifyPopupStatus('完毕');
            }
            return;
        }

        const currentJobData = domCardQueue[currentCardIndex];
        currentCardIndex++;

        const jobId = String(currentJobData.jobId);
        const targetCard = currentJobData.card;
        let jsonItem = currentJobData.jsonItem || interceptedListMap.get(jobId);

        // 分栏模式下即使列表 JSON 缺失（如插件刚重载未拦到首屏），也从卡片 DOM 构造基础信息并照常点击抓取，绝不跳卡
        if (!jsonItem) {
            if (splitMode && targetCard) {
                const domTitle = cleanStr(targetCard.querySelector('.search-job-card-name-text, .ellipsis-1[title]')?.textContent);
                const domSalary = cleanStr(targetCard.querySelector('.search-job-card-salary')?.textContent);
                const domComp = cleanStr(targetCard.querySelector('.search-job-card-comp-name')?.textContent);
                const domLoc = cleanStr(targetCard.querySelector('.search-job-card-location')?.textContent);
                jsonItem = {
                    job: { jobId, title: domTitle, salary: domSalary, dq: domLoc },
                    comp: { compName: domComp, fullCompanyName: domComp },
                    recruiter: {}
                };
            } else {
                console.log(`⚠️ [跳过] 职位卡片 ${jobId} 未在拦截的JSON队列中找到匹配数据，跳过。`);
                if (targetCard) {
                    targetCard.style.boxShadow = '0 0 20px rgba(128, 128, 128, 0.8)';
                    targetCard.style.border = '2px solid gray';
                }
                notifyPopupStatus(`跳过无数据卡片 ${currentCardIndex}/${domCardQueue.length}`);
                scheduleNextJob(true);
                return;
            }
        }

        const job = jsonItem.job || {};
        const comp = jsonItem.comp || {};

        if (isCompanyBlacklisted(comp.fullCompanyName) || isCompanyBlacklisted(comp.compName)) {
            console.log(`[猎聘搜索页] 🚫 跳过黑名单企业职位: 【${comp.fullCompanyName || comp.compName}】${job.title}`);
            if (targetCard) {
                targetCard.style.boxShadow = '0 0 0 2px #9ca3af';
                targetCard.style.opacity = '0.6';
            }
            notifyPopupStatus(`跳过黑名单 ${currentCardIndex}/${domCardQueue.length}`);
            scheduleNextJob(true);
            return;
        }

        if (skipScraped && scrapedIds.has(jobId)) {
            console.log(`[查重跳过] 职位 ${jobId} 已经存在本地缓存中。`);
            notifyPopupStatus(`跳过已存在职位 ${currentCardIndex}/${domCardQueue.length}`);
            scheduleNextJob(true);
            return;
        }

        notifyPopupStatus(`正在抓取 ${currentCardIndex}/${domCardQueue.length}: ${cleanStr(job.title) || jobId}`);

        if (targetCard) {
            window.__CURRENT_TARGET_CARD__ = targetCard;
            targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
            targetCard.style.transition = 'all 0.3s ease';
            targetCard.style.boxShadow = '0 0 20px rgba(255, 0, 0, 0.8)';
            targetCard.style.border = '2px solid red';
            targetCard.style.transform = 'scale(1.02)';
        }

        // === 新版分栏搜索页：点击左侧卡片 -> 拦截 search-job-detail-card ===
        if (splitMode && targetCard) {
            const stepToken = ++currentStepToken;
            isWaitingForDetail = true;
            currentWaitingJobId = jobId;

            nextStepTimer = setTimeout(() => {
                if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

                const detailPanel = document.querySelector('#search-job-detail');
                const isAlreadyShown = detailPanel && String(detailPanel.getAttribute('data-job-id')) === jobId;
                const cachedDetail = interceptedDetailCards.get(jobId);
                if (isAlreadyShown && cachedDetail) {
                    simulateRightDetailScroll(400);
                    onSplitDetailCaptured(jobId, cachedDetail);
                    return;
                }

                const clickTarget = targetCard.querySelector('.search-job-card, .job-card-pc-container') || targetCard;
                simulateRealClick(clickTarget);
                simulateRightDetailScroll(getRandomInt(1000, 1650));

                waitTimer = setTimeout(() => {
                    if (!isRunning || !isWaitingForDetail || stepToken !== currentStepToken) return;

                    const lateApi = interceptedDetailCards.get(jobId);
                    if (lateApi) {
                        onSplitDetailCaptured(jobId, lateApi);
                        return;
                    }
                    const domFallback = extractSplitDetailFromDOM(jobId);
                    if (domFallback) {
                        onSplitDetailCaptured(jobId, domFallback);
                    } else {
                        onSplitDetailCaptured(jobId, {});
                    }
                }, getRandomInt(3800, 5000));
            }, getRandomInt(750, 1150));
            return;
        }

        // === 旧版搜索页兜底：iframe 加载详情页 ===
        const row = {
            ...jsonItem,
            '平台': 'liepin',
            '职位ID': jobId,
            '职位名称': cleanStr(job.title),
            '薪资待遇': cleanStr(job.salary),
            '公司名称': cleanStr(comp.compName),
            '公司全称': cleanStr(comp.fullCompanyName || comp.compName)
        };
        const detailUrl = job.link ? job.link.split('?')[0] : `https://www.liepin.com/job/${jobId}.shtml`;

        if (activeIframe) { activeIframe.src = 'about:blank'; activeIframe.remove(); }
        activeIframe = document.createElement('iframe');
        activeIframe.style.cssText = 'position: fixed; right: 20px; bottom: 20px; width: 600px; height: 500px; z-index: 99999999; border: 3px solid #ff9800; background: white; box-shadow: 0 0 15px rgba(0,0,0,0.3); border-radius: 8px;';
        activeIframe.src = detailUrl;
        document.body.appendChild(activeIframe);

        window.__CURRENT_PROCESSING_ROW__ = row;
        const legacyToken = ++currentStepToken;
        window.__CURRENT_IFRAME_TIMEOUT__ = setTimeout(() => {
            if (!isRunning || legacyToken !== currentStepToken) return;
            console.warn(`[超时报警] 职位 ${jobId} 提取失败，可能已停止招聘或触发反爬。`);
            handleDetailDataError(jobId);
        }, 25000);
    }

    function handleDetailData(jobId, detailJson, hotCompanies) {
        if (window.__CURRENT_IFRAME_TIMEOUT__) {
            clearTimeout(window.__CURRENT_IFRAME_TIMEOUT__);
            window.__CURRENT_IFRAME_TIMEOUT__ = null;
        }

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
            console.log(`✅ [猎聘已抓取] ${row['职位名称'] || row['职位ID']} (含深层描述)`);
            scheduleNextJob();
        });
    }

    function handleDetailDataError(jobId, errorReason) {
        if (!isRunning) return;
        if (window.__CURRENT_IFRAME_TIMEOUT__) {
            clearTimeout(window.__CURRENT_IFRAME_TIMEOUT__);
            window.__CURRENT_IFRAME_TIMEOUT__ = null;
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

        let delay = getRandomInt(3200, 6200);
        if (Math.random() < 0.2) {
            delay += getRandomInt(1800, 3500);
        }
        notifyPopupStatus(`模拟阅读 (${(delay / 1000).toFixed(1)}s)`);
        nextStepTimer = setTimeout(() => {
            if (isRunning && token === currentStepToken) processNext();
        }, delay);
    }

    // 新版分栏搜索页：左侧列表瀑布流无限滚动加载
    function findSplitListScrollContainer() {
        const listEl = document.querySelector('#lp-search-job-list');
        if (!listEl) return null;
        let node = listEl;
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

    function goToNextPageSplit() {
        clearAllTimers();
        cancelRightDetailScroll();
        const token = ++currentStepToken;
        notifyPopupStatus('正在拟人滚动加载更多职位...');

        const cardSel = '.job-list-item, [data-tlg-elem-id="c_pc_search_rec_job_card"], .search-job-card';
        domCardQueue.forEach(x => {
            if (x && x.jobId) sessionQueuedCardIds.add(String(x.jobId));
        });
        let tries = 0;

        const stepScroll = () => {
            if (!isRunning || token !== currentStepToken) return;
            tries++;

            const scrollBox = findSplitListScrollContainer();
            const delta = getRandomInt(450, 900);
            if (scrollBox) {
                if (typeof scrollBox.scrollBy === 'function') {
                    scrollBox.scrollBy({ top: delta, behavior: 'smooth' });
                } else {
                    scrollBox.scrollTop += delta;
                }
            } else {
                window.scrollBy({ top: delta, behavior: 'smooth' });
            }

            const sentinel = document.querySelector('.job-list-sentinel');
            if (sentinel && tries % 4 === 0) {
                try { sentinel.scrollIntoView({ behavior: 'smooth', block: 'end' }); } catch (e) {}
            }

            const cardsNow = Array.from(document.querySelectorAll(cardSel));
            let hasNewCard = false;
            for (const c of cardsNow) {
                if (c.offsetWidth === 0 && c.offsetHeight === 0) continue;
                const jid = extractCardJobId(c);
                if (jid && !sessionQueuedCardIds.has(String(jid))) {
                    hasNewCard = true;
                    break;
                }
            }

            if (hasNewCard) {
                const waitMs = getRandomInt(1400, 2300);
                notifyPopupStatus(`发现新职位，${(waitMs / 1000).toFixed(1)}s 后继续抓取...`);
                nextStepTimer = setTimeout(() => {
                    if (!isRunning || token !== currentStepToken) return;
                    const newQueue = [];
                    const seen = new Set();
                    for (const c of Array.from(document.querySelectorAll(cardSel))) {
                        if (c.offsetWidth === 0 && c.offsetHeight === 0) continue;
                        const jid = extractCardJobId(c);
                        if (jid && !sessionQueuedCardIds.has(String(jid)) && !seen.has(String(jid))) {
                            seen.add(String(jid));
                            sessionQueuedCardIds.add(String(jid));
                            const jsonItem = interceptedListMap.get(String(jid)) || globalJobQueue.find(j => extractQueueJobId(j) === String(jid));
                            newQueue.push({ card: c, jobId: String(jid), jsonItem });
                        }
                    }
                    if (newQueue.length > 0) {
                        domCardQueue = newQueue;
                        currentCardIndex = 0;
                        processNext();
                    } else {
                        goToNextPageSplit();
                    }
                }, waitMs);
                return;
            }

            if (tries >= 12 && (lastHasNextPage === false || tries >= 16)) {
                alert(`🎉 猎聘搜索结果已全部抓取完毕！共缓存 ${scrapedData.length} 条数据。`);
                isRunning = false;
                notifyPopupStatus('全部完毕');
                return;
            }

            scrollPollTimer = setTimeout(stepScroll, getRandomInt(1000, 1750));
        };

        scrollPollTimer = setTimeout(stepScroll, getRandomInt(600, 1100));
    }

    function goToNextPage() {
        clearAllTimers();
        const token = ++currentStepToken;
        const nextBtn = document.querySelector('li[title="下一页"]') || document.querySelector('.ant-pagination-next');
        if (nextBtn && !nextBtn.className.includes('ant-pagination-disabled') && nextBtn.querySelector('button') && !nextBtn.querySelector('button').disabled) {
            notifyPopupStatus('正在翻页...');

            const clickEl = nextBtn.querySelector('a') || nextBtn.querySelector('button') || nextBtn;
            clickEl.click();

            nextStepTimer = setTimeout(() => {
                if (!isRunning || token !== currentStepToken) return;
                scrollPollTimer = setInterval(() => {
                    if (!isRunning || token !== currentStepToken) {
                        clearInterval(scrollPollTimer);
                        scrollPollTimer = null;
                        return;
                    }
                    if (globalJobQueue.length > 0) {
                        clearInterval(scrollPollTimer);
                        scrollPollTimer = null;
                        nextStepTimer = setTimeout(() => {
                            if (isRunning && token === currentStepToken) {
                                startScraping();
                            }
                        }, 2000);
                    }
                }, 1000);

                waitTimer = setTimeout(() => {
                    if (globalJobQueue.length === 0 && isRunning && token === currentStepToken) {
                        clearAllTimers();
                        notifyPopupStatus('翻页超时');
                        isRunning = false;
                    }
                }, 15000);
            }, 3000);
        } else {
            alert('🎉 所有可用页面均已抓取完毕，或已到达最后一页！');
            isRunning = false;
            notifyPopupStatus('全部完毕');
        }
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
