/**
 * BOSS直聘公司主页独立抓取数据脚本
 * 运行环境: ISOLATED world
 * 匹配路径: *://*.zhipin.com/gongsi/*
 */
(function () {
    'use strict';

    if (window !== window.parent) return; // 避免在 iframe 中重复执行

    console.log('[Boss Company Scraper] 脚本已加载，准备检测公司主页:', location.href);

    // ==========================================
    // 工具函数
    // ==========================================

    function cleanStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join(' / ');
        return String(str)
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .replace(/"/g, '""')
            .trim();
    }

    function cleanMultiLineStr(str) {
        if (str == null) return '';
        if (Array.isArray(str)) str = str.join('\n');
        return String(str)
            .replace(/\r\n/g, '\n')
            .replace(/"/g, '""')
            .trim();
    }

    function showToast(message, isSuccess = true) {
        try {
            const toastId = '__boss_company_scraper_toast__';
            let toast = document.getElementById(toastId);
            if (!toast) {
                toast = document.createElement('div');
                toast.id = toastId;
                toast.style.cssText = `
                    position: fixed;
                    bottom: 30px;
                    right: 30px;
                    z-index: 9999999;
                    padding: 12px 20px;
                    border-radius: 8px;
                    font-size: 14px;
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
                    box-shadow: 0 4px 16px rgba(0,0,0,0.18);
                    transition: all 0.3s ease;
                    pointer-events: none;
                    font-weight: 500;
                `;
                document.body.appendChild(toast);
            }
            toast.style.backgroundColor = isSuccess ? '#00bebd' : '#ff4d4f';
            toast.style.color = '#ffffff';
            toast.innerText = message;
            toast.style.opacity = '1';
            toast.style.transform = 'translateY(0)';

            setTimeout(() => {
                if (toast) {
                    toast.style.opacity = '0';
                    toast.style.transform = 'translateY(12px)';
                }
            }, 3500);
        } catch (e) {
            console.error('[Boss Company Scraper] Toast error:', e);
        }
    }

    // ==========================================
    // 核心提取逻辑
    // ==========================================

    function isCompanyPage() {
        return /\/gongsi\/(?:job\/)?[a-zA-Z0-9_~-]+\.html/.test(location.pathname);
    }

    function extractInlineScriptData() {
        const result = {};
        try {
            const scripts = document.querySelectorAll('script:not([src])');
            for (let s of scripts) {
                const text = s.innerHTML || '';
                if (text.includes('brand_id')) {
                    const match = text.match(/brand_id\s*:\s*['"]([^'"]+)['"]/);
                    if (match) result.brandId = match[1];
                }
            }
        } catch (e) {}
        return result;
    }

    function extractCompanyData() {
        const inlineData = extractInlineScriptData();

        // 1. 公司ID (brandId / companyId)
        let companyId = inlineData.brandId || '';
        if (!companyId) {
            const match = location.pathname.match(/\/gongsi\/(?:job\/)?([^.?#]+)\.html/);
            if (match) companyId = match[1];
        }

        // 2. 公司名称 (简称) 与 Logo
        let companyName = '';
        const nameEl = document.querySelector('.info-primary .info .name') || document.querySelector('.smallbanner .name');
        if (nameEl) {
            // 剔除内部的收藏、图标等元素文本
            const clone = nameEl.cloneNode(true);
            const focusBtn = clone.querySelector('.icon-focus');
            if (focusBtn) focusBtn.remove();
            const brandIcon = clone.querySelector('.icon-brand');
            if (brandIcon) brandIcon.remove();
            companyName = cleanStr(clone.textContent);
        }

        const logoEl = document.querySelector('.info-primary img.fl') || document.querySelector('.smallbanner img.fl');
        let logo = logoEl ? logoEl.src : '';
        // 获取无压缩/去缩放的原图
        if (logo && logo.includes('?x-oss-process')) {
            logo = logo.split('?')[0];
        }

        // 3. 融资阶段、人员规模、所属行业
        let stage = '';
        let scale = '';
        let industry = '';
        let industryCode = '';

        const primaryP = document.querySelector('.info-primary .info p');
        if (primaryP) {
            const indLink = primaryP.querySelector('a.industry-link');
            if (indLink) {
                industry = cleanStr(indLink.textContent);
                const codeMatch = (indLink.getAttribute('href') || '').match(/\/i(\d+)\//);
                if (codeMatch) industryCode = codeMatch[1];
            }

            // 克隆节点并在内联标签 (em/a/span) 前后插入空格，避免文本无缝粘连（如 "已上市10000人以上"）
            const cloneP = primaryP.cloneNode(true);
            cloneP.querySelectorAll('em, a, span').forEach(el => {
                el.insertAdjacentText('beforebegin', ' ');
                el.insertAdjacentText('afterend', ' ');
            });
            const rawText = cloneP.textContent || '';

            // 融资阶段精准匹配
            const stageMatch = rawText.match(/(未融资|天使轮|种子轮|A轮(?:\+)?|B轮(?:\+)?|C轮(?:\+)?|D轮(?:\+)?|D轮及以上|已上市|战略融资|战略投资|上市公司|不需要融资|不需要)/i);
            if (stageMatch) {
                stage = stageMatch[1];
            }

            // 规模精准匹配 (例: "10000人以上", "100-499人", "少于15人")
            const scaleMatch = rawText.match(/(\d+(?:-\d+)?人|\d+人以上|少于\d+人)/);
            if (scaleMatch) {
                scale = scaleMatch[1];
            }
        }

        // 4. 企业官方标签 / 荣誉资质
        const brandLabels = [];
        document.querySelectorAll('.brand-list a.brand-label').forEach(el => {
            const t = cleanStr(el.textContent);
            if (t && !brandLabels.includes(t)) brandLabels.push(t);
        });

        // 5. 在招职位数与在线BOSS数
        let activeJobsCount = 0;
        const jobStatEl = document.querySelector('.company-stat a[ka="all-jobs-top"] b');
        if (jobStatEl) {
            activeJobsCount = parseInt(jobStatEl.textContent.trim(), 10) || 0;
        } else {
            const tabEl = document.querySelector('.company-tab a[ka="company-jobs"]');
            if (tabEl) {
                const match = (tabEl.textContent || '').match(/\((\d+)\)/);
                if (match) activeJobsCount = parseInt(match[1], 10) || 0;
            }
        }

        let bossCount = 0;
        const bossStatEl = document.querySelector('.company-stat span:nth-child(2) b');
        if (bossStatEl) {
            bossCount = parseInt(bossStatEl.textContent.trim(), 10) || 0;
        }

        // 6. 公司简介
        let introduction = '';
        const introSec = document.querySelector('.company-info-box .job-sec:not(.company-photo):not(.company-talents):not(.company-products-new):not(.company-business)');
        const introTextEl = introSec ? introSec.querySelector('.text.fold-text, .text') : document.querySelector('.company-info-box .fold-text');
        if (introTextEl) {
            introduction = cleanMultiLineStr(introTextEl.innerText)
                .replace(/\s*展开\s*$/g, '')
                .replace(/\s*收起\s*$/g, '')
                .trim();
        }

        // 7. 工商信息 (Business Registration)
        const businessInfo = {};
        const bItems = document.querySelectorAll('.company-business .business-detail ul li');
        bItems.forEach(li => {
            const titleSpan = li.querySelector('span.t');
            if (titleSpan) {
                const key = cleanStr(titleSpan.textContent).replace(/[:：]/g, '');
                const val = cleanStr(li.textContent.replace(titleSpan.textContent, ''));
                if (key) businessInfo[key] = val;
            }
        });

        const companyFullName = businessInfo['企业名称'] || companyName;

        // 8. 公司地址与地图坐标 (支持多个职场)
        const locations = [];
        document.querySelectorAll('.job-location .location-item').forEach(item => {
            const addrEl = item.querySelector('.location-address');
            let addr = addrEl ? cleanStr(addrEl.textContent) : '';
            addr = addr.replace(/\s*(展开|收起)\s*/g, '').trim();

            const mapEl = item.querySelector('.map-container');
            const addressId = mapEl?.getAttribute('data-addressid') || '';
            const coordinate = mapEl?.getAttribute('data-lat') || '';
            let longitude = null;
            let latitude = null;
            if (coordinate && coordinate.includes(',')) {
                const [lng, lat] = coordinate.split(',').map(s => parseFloat(s.trim()));
                if (!isNaN(lng)) longitude = lng;
                if (!isNaN(lat)) latitude = lat;
            }

            const mapImg = mapEl?.querySelector('img')?.src || '';

            if (addr || coordinate) {
                locations.push({
                    address: addr,
                    addressId: addressId,
                    coordinate: coordinate,
                    longitude: longitude,
                    latitude: latitude,
                    mapImg: mapImg
                });
            }
        });

        // 9. 工作时间、作息与福利
        let workTime = '';
        let restSchedule = '';
        const workTimeSec = document.querySelector('.company-sider .work-time');
        if (workTimeSec) {
            const ps = workTimeSec.querySelectorAll('p span');
            if (ps[0]) workTime = cleanStr(ps[0].textContent);
            if (ps[1]) restSchedule = cleanStr(ps[1].textContent);
        }

        const welfareTags = [];
        document.querySelectorAll('.work-tags .work-tag-item').forEach(item => {
            const t = cleanStr(item.textContent);
            if (t && !welfareTags.includes(t)) welfareTags.push(t);
        });

        // 10. 人才发展
        const talentCultivation = [];
        document.querySelectorAll('.company-talents .company-talents-list li').forEach(item => {
            const t = cleanStr(item.textContent);
            if (t && !talentCultivation.includes(t)) talentCultivation.push(t);
        });

        // 11. 产品与服务介绍
        const products = [];
        document.querySelectorAll('.company-products-new ul li').forEach(li => {
            const pName = cleanStr(li.querySelector('.name a')?.textContent);
            const pLogo = li.querySelector('.figure img')?.src || '';
            const pSlogan = cleanStr(li.querySelector('.company-product-slogan')?.textContent);
            const pDescEl = li.querySelector('.company-product-intro');
            let pDesc = pDescEl ? cleanStr(pDescEl.textContent) : '';
            pDesc = pDesc.replace(/\s*(展开|收起)\s*/g, '').trim();

            if (pName || pDesc || pLogo) {
                products.push({
                    name: pName,
                    logo: pLogo,
                    slogan: pSlogan,
                    description: pDesc
                });
            }
        });

        // 12. 页面来源与更新时间
        const updateTimeText = cleanStr(document.querySelector('.update-time')?.textContent);
        const canonicalUrl = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || location.href;

        // 组装最终全景数据对象（精简掉 mediaItems、recruiters、hotJobs 等冗余大字段）
        const companyPayload = {
            // 基础通用规范
            platform: 'boss',
            dataSource: 'boss_company_details',
            '平台': 'Boss直聘',
            '数据来源': 'boss_company_details',

            // 核心主键与名称
            companyId: companyId,
            '公司ID': companyId,
            companyName: companyName,
            '公司名称': companyName,
            companyFullName: companyFullName,
            '公司全称': companyFullName,
            logo: logo,

            // 资质与特征
            stage: stage,
            '融资阶段': stage,
            scale: scale,
            '公司规模': scale,
            industry: industry,
            '公司行业': industry,
            industryCode: industryCode,
            brandLabels: brandLabels,
            '企业标签': brandLabels.join(','),

            // 统计指标
            activeJobsCount: activeJobsCount,
            '在招职位数': activeJobsCount,
            bossCount: bossCount,
            '在线Boss数': bossCount,

            // 简介与作息福利
            introduction: introduction,
            '公司简介': introduction,
            workTime: workTime,
            '工作时间': workTime,
            restSchedule: restSchedule,
            '休息时间': restSchedule,
            welfare: welfareTags,
            '公司福利': welfareTags.join(','),

            // 人才与产品
            talentCultivation: talentCultivation,
            products: products,

            // 地址矩阵
            locations: locations,
            '详细完整地址': locations.length > 0 ? locations[0].address : (businessInfo['注册地址'] || ''),

            // 工商信息
            businessInfo: businessInfo,
            '法定代表人': businessInfo['法定代表人'] || '',
            '成立日期': businessInfo['成立时间'] || '',
            '企业类型': businessInfo['企业类型'] || '',
            '经营状态': businessInfo['经营状态'] || '',
            '注册资金': businessInfo['注册资本'] || '',
            '统一社会信用代码': businessInfo['统一社会信用代码'] || '',
            '注册地址': businessInfo['注册地址'] || '',
            '经营范围': businessInfo['经营范围'] || '',

            // 页面来源与时间
            updateTime: updateTimeText,
            url: canonicalUrl,
            scrapedAt: new Date().toLocaleString()
        };

        return companyPayload;
    }

    // ==========================================
    // 存储与同步模块
    // ==========================================

    function saveAndSyncCompany(companyData) {
        if (!companyData.companyId && !companyData.companyName && !companyData.companyFullName) {
            console.warn('[Boss Company Scraper] 未检测到有效的公司ID或名称，跳过保存');
            return;
        }

        console.log('🏢 [Boss Company Scraper] 提取到的企业全景数据:', companyData);

        // 1. 同步到 chrome.storage.local
        chrome.storage.local.get(['boss_companies_scraped', 'boss_company_details'], (res) => {
            // (a) 简要表 boss_companies_scraped (兼容已有的 options.js 企业卡片列表)
            const compList = res.boss_companies_scraped || [];
            const cId = companyData.companyId;
            const cName = companyData.companyFullName || companyData.companyName;

            const existingIdx = compList.findIndex(c => (cId && c['公司ID'] === cId) || (!cId && c['公司全称'] === cName));
            const summaryRow = {
                '公司ID': cId || '',
                '公司全称': cName || '',
                '公司名称': companyData.companyName || '',
                '法定代表人': companyData['法定代表人'] || '',
                '成立日期': companyData['成立日期'] || '',
                '企业类型': companyData['企业类型'] || '',
                '经营状态': companyData['经营状态'] || '',
                '注册资金': companyData['注册资金'] || '',
                '统一社会信用代码': companyData['统一社会信用代码'] || '',
                '公司行业': companyData.industry || '',
                '公司规模': companyData.scale || '',
                '融资阶段': companyData.stage || '',
                '公司福利': companyData['公司福利'] || '',
                '详细完整地址': companyData['详细完整地址'] || '',
                '在招职位数': companyData.activeJobsCount || 0,
                'sourcePlatform': 'Boss直聘',
                'platform': 'boss',
                'dataSource': 'boss_company_details',
                '更新时间': new Date().toLocaleString()
            };

            if (existingIdx >= 0) {
                compList[existingIdx] = { ...compList[existingIdx], ...summaryRow };
            } else {
                summaryRow['创建时间'] = summaryRow['更新时间'];
                compList.push(summaryRow);
            }

            // (b) 完整全景详情库 boss_company_details (按 companyId / cName 索引)
            const compDetails = res.boss_company_details || {};
            const detailKey = cId || cName;
            if (detailKey) {
                compDetails[detailKey] = companyData;
            }

            chrome.storage.local.set({
                boss_companies_scraped: compList,
                boss_company_details: compDetails
            }, () => {
                console.log('[Boss Company Scraper] 已成功存储至本地扩展存储');
            });
        });

        // 2. 同步推送到本地 API 服务 (SQLite/企业库)
        JobPilotApi.fetch('/api/companies', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([companyData])
        })
        .then(res => res.json())
        .then(data => {
            console.log('🚀 [Boss Company Scraper] 本地服务器同步成功:', data);
            showToast(`🏢 已抓取企业 [${companyData.companyName || companyData.companyFullName}] 并同步到本地库`, true);
        })
        .catch(err => {
            console.log('[Boss Company Scraper] 本地服务器未启动 (正常现象，已保存至插件存储):', err);
            showToast(`🏢 已成功抓取企业 [${companyData.companyName || companyData.companyFullName}]`, true);
        });

        // 3. 发送扩展内部广播消息
        try {
            chrome.runtime.sendMessage({
                action: 'BOSS_COMPANY_EXTRACTED',
                data: companyData
            }).catch(() => {});
        } catch (e) {}
    }

    // ==========================================
    // 页面悬浮操作栏 (快捷手动抓取/状态指示)
    // ==========================================

    function injectFloatingButton() {
        if (document.getElementById('__boss_company_scrape_btn__')) return;

        const btn = document.createElement('div');
        btn.id = '__boss_company_scrape_btn__';
        btn.style.cssText = `
            position: fixed;
            bottom: 80px;
            right: 24px;
            z-index: 999999;
            background: linear-gradient(135deg, #00bebd 0%, #008f8e 100%);
            color: #ffffff;
            padding: 10px 18px;
            border-radius: 24px;
            cursor: pointer;
            box-shadow: 0 4px 14px rgba(0, 190, 189, 0.4);
            font-size: 13px;
            font-weight: 600;
            display: flex;
            align-items: center;
            gap: 6px;
            transition: all 0.25s ease;
            user-select: none;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
        `;
        btn.innerHTML = `<span>🏢</span><span>抓取公司全景数据</span>`;

        btn.onmouseenter = () => {
            btn.style.transform = 'scale(1.05)';
            btn.style.boxShadow = '0 6px 18px rgba(0, 190, 189, 0.55)';
        };
        btn.onmouseleave = () => {
            btn.style.transform = 'scale(1)';
            btn.style.boxShadow = '0 4px 14px rgba(0, 190, 189, 0.4)';
        };

        btn.onclick = () => {
            btn.style.opacity = '0.7';
            btn.innerHTML = `<span>⏳</span><span>正在抓取...</span>`;
            setTimeout(() => {
                try {
                    const data = extractCompanyData();
                    saveAndSyncCompany(data);
                    btn.innerHTML = `<span>✅</span><span>抓取成功</span>`;
                    setTimeout(() => {
                        btn.style.opacity = '1';
                        btn.innerHTML = `<span>🏢</span><span>更新公司全景数据</span>`;
                    }, 2000);
                } catch (e) {
                    console.error('[Boss Company Scraper] 手动提取失败:', e);
                    showToast('❌ 提取失败: ' + e.message, false);
                    btn.style.opacity = '1';
                    btn.innerHTML = `<span>❌</span><span>提取失败，重试</span>`;
                }
            }, 300);
        };

        document.body.appendChild(btn);
        injectClickCaptureToggleButton();
    }

    // ==========================================
    // 公司页「点击职位卡片即采集」模块
    // ==========================================

    const CLICK_CAPTURE_STORAGE_KEY = 'boss_company_click_capture_enabled';
    let clickCaptureEnabled = true;
    let clickCaptureToken = 0;
    let pendingClickCapture = null;
    let pendingClickTimer = null;

    const interceptedListJobs = new Map();
    const interceptedDetailJobs = new Map();
    const capturedJobIds = new Set();

    function loadClickCapturePrefsAndIds() {
        try {
            chrome.storage.local.get([CLICK_CAPTURE_STORAGE_KEY, 'boss_scraped_v2', 'boss_single_details'], (res) => {
                if (chrome.runtime && chrome.runtime.lastError) return;
                const safe = (res && typeof res === 'object') ? res : {};
                if (typeof safe[CLICK_CAPTURE_STORAGE_KEY] === 'boolean') {
                    clickCaptureEnabled = safe[CLICK_CAPTURE_STORAGE_KEY];
                }
                [safe.boss_scraped_v2, safe.boss_single_details].forEach(arr => {
                    if (!Array.isArray(arr)) return;
                    arr.forEach(d => {
                        if (!d || typeof d !== 'object') return;
                        const id = cleanStr(d.jobId || d['职位ID'] || d.encryptJobId || d?.zpData?.jobInfo?.encryptId);
                        if (id) capturedJobIds.add(id);
                    });
                });
                updateClickCaptureToggleUI();
                markExistingCapturedCards();
            });
        } catch (e) {}
    }

    function updateClickCaptureToggleUI() {
        const toggleBtn = document.getElementById('__boss_company_click_capture_btn__');
        if (!toggleBtn) return;
        if (clickCaptureEnabled) {
            toggleBtn.style.background = 'linear-gradient(135deg, #10b981 0%, #059669 100%)';
            toggleBtn.style.boxShadow = '0 4px 14px rgba(16, 185, 129, 0.4)';
            toggleBtn.innerHTML = `<span>👆</span><span>点卡采集: 开启</span>`;
        } else {
            toggleBtn.style.background = 'linear-gradient(135deg, #64748b 0%, #475569 100%)';
            toggleBtn.style.boxShadow = '0 4px 12px rgba(71, 85, 105, 0.35)';
            toggleBtn.innerHTML = `<span>⏸️</span><span>点卡采集: 关闭</span>`;
        }
    }

    function injectClickCaptureToggleButton() {
        if (document.getElementById('__boss_company_click_capture_btn__')) return;
        const toggleBtn = document.createElement('div');
        toggleBtn.id = '__boss_company_click_capture_btn__';
        toggleBtn.style.cssText = `
            position: fixed;
            bottom: 132px;
            right: 24px;
            z-index: 999999;
            color: #ffffff;
            padding: 10px 18px;
            border-radius: 24px;
            cursor: pointer;
            font-size: 13px;
            font-weight: 600;
            display: flex;
            align-items: center;
            gap: 6px;
            transition: all 0.25s ease;
            user-select: none;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
        `;
        toggleBtn.onclick = () => {
            clickCaptureEnabled = !clickCaptureEnabled;
            updateClickCaptureToggleUI();
            try {
                chrome.storage.local.set({ [CLICK_CAPTURE_STORAGE_KEY]: clickCaptureEnabled });
            } catch (e) {}
            showToast(clickCaptureEnabled ? '👆 已开启：点击左侧职位卡片即自动采集' : '⏸️ 已暂停公司页点卡采集', true);
        };
        document.body.appendChild(toggleBtn);
        updateClickCaptureToggleUI();
    }

    function containsPuaChars(str) {
        return typeof str === 'string' && /[\uE000-\uF8FF]/.test(str);
    }

    function pickCleanSalary(apiSalary, domSalary) {
        const apiClean = cleanStr(apiSalary);
        if (apiClean && !containsPuaChars(apiClean)) return apiClean;
        const domClean = cleanStr(domSalary);
        if (domClean && !containsPuaChars(domClean)) return domClean;
        return apiClean || '';
    }

    function extractCleanDescText(descNode) {
        if (!descNode) return '';
        try {
            const rendered = typeof descNode.innerText === 'string' ? descNode.innerText.trim() : '';
            if (rendered) return cleanMultiLineStr(rendered);
            const clone = descNode.cloneNode(true);
            clone.querySelectorAll('style, script').forEach(el => el.remove());
            return cleanMultiLineStr(clone.textContent || '');
        } catch (e) {
            return cleanMultiLineStr(descNode.innerText || descNode.textContent || '');
        }
    }

    function extractJobIdFromCard(cardEl) {
        if (!cardEl) return '';
        const link = cardEl.querySelector('a[href*="/job_detail/"]');
        if (link) {
            const href = link.getAttribute('href') || '';
            const m = href.match(/\/job_detail\/([^.?#]+)\.html/);
            if (m && m[1]) return m[1];
        }
        const ka = cardEl.getAttribute('ka') || '';
        if (ka && ka.length > 20) return ka;
        return '';
    }

    function markCardVisualState(cardEl, state) {
        if (!cardEl || !cardEl.style) return;
        if (state === 'loading') {
            cardEl.style.outline = '2px solid #f59e0b';
            cardEl.style.outlineOffset = '-2px';
            cardEl.style.borderRadius = '8px';
        } else if (state === 'done') {
            cardEl.style.outline = '2px solid #10b981';
            cardEl.style.outlineOffset = '-2px';
            cardEl.style.borderRadius = '8px';
            if (!cardEl.querySelector('.__boss_captured_badge__')) {
                const badge = document.createElement('span');
                badge.className = '__boss_captured_badge__';
                badge.textContent = '✅ 已采集';
                badge.style.cssText = `
                    display: inline-block; margin-left: 6px; padding: 1px 6px;
                    font-size: 11px; font-weight: 600; color: #047857;
                    background: #d1fae5; border-radius: 4px; vertical-align: middle;
                `;
                const titleBox = cardEl.querySelector('.job-title');
                if (titleBox) titleBox.appendChild(badge);
            }
        }
    }

    function markExistingCapturedCards() {
        if (capturedJobIds.size === 0) return;
        document.querySelectorAll('.job-card-box').forEach(cardEl => {
            const id = extractJobIdFromCard(cardEl);
            if (id && capturedJobIds.has(id)) {
                markCardVisualState(cardEl, 'done');
            }
        });
    }

    function buildRowFromDetailApi(jobId, detailJson) {
        const data = detailJson.zpData || detailJson.data || detailJson;
        const job = data.jobInfo || {};
        const boss = data.bossInfo || {};
        const brand = data.brandComInfo || {};

        let row = interceptedListJobs.has(jobId)
            ? JSON.parse(JSON.stringify(interceptedListJobs.get(jobId)))
            : {};

        row.jobDetail = detailJson;
        row.jobId = jobId;
        row['职位ID'] = jobId;
        row['职位名称'] = cleanStr(job.jobName || row.jobName || row['职位名称']);
        row['薪资待遇'] = pickCleanSalary(job.salaryDesc || row.salaryDesc, '');
        row['工作地点'] = cleanStr([row.cityName || job.locationName, row.areaDistrict, row.businessDistrict].filter(Boolean).join('·'));
        row['工作经验'] = cleanStr(job.experienceName || row.jobExperience);
        row['学历要求'] = cleanStr(job.degreeName || row.jobDegree);
        row['职位描述'] = cleanMultiLineStr(job.postDescription);
        row['技能标签'] = Array.isArray(job.showSkills) ? job.showSkills.map(cleanStr).filter(Boolean).join(',') : cleanStr(job.showSkills);
        row['公司名称'] = cleanStr(brand.brandName || boss.brandName || row.brandName);
        row['公司全称'] = cleanStr(brand.customerBrandName || brand.brandName || row.brandName);
        row['公司行业'] = cleanStr(brand.industryName || row.brandIndustry);
        row['公司规模'] = cleanStr(brand.scaleName || row.brandScaleName);
        row['公司福利'] = Array.isArray(brand.labels) ? brand.labels.map(cleanStr).filter(Boolean).join(',') : '';
        row['HR姓名'] = cleanStr(boss.name || row.bossName);
        row['HR职位'] = cleanStr(boss.title || row.bossTitle);
        row['HR活跃度'] = cleanStr(boss.activeTimeDesc || (boss.bossOnline ? '在线' : ''));
        row['详细完整地址'] = cleanStr(job.address);
        row['详细地址'] = cleanStr(job.address);
        row['职位链接'] = `https://www.zhipin.com/job_detail/${jobId}.html`;
        row.platform = 'boss';
        row.dataSource = 'boss_scraped_v2';
        row['平台'] = 'boss';
        row['数据来源'] = 'boss_scraped_v2';
        return row;
    }

    function extractCompanyJobDetailFromDOM(expectedJobId) {
        const detailBox = document.querySelector('.job-detail-box');
        if (!detailBox) return null;

        let domJobId = '';
        const detailLink = detailBox.querySelector('a[href*="/job_detail/"]');
        if (detailLink) {
            const m = (detailLink.getAttribute('href') || '').match(/\/job_detail\/([^.?#]+)\.html/);
            if (m && m[1]) domJobId = m[1];
        }
        if (!domJobId) {
            const kaEl = detailBox.querySelector('a[ka^="popjob_interest_tosign_"], a[ka^="cpc_job_list_chat_"]');
            const ka = kaEl ? (kaEl.getAttribute('ka') || '') : '';
            const m = ka.match(/(?:popjob_interest_tosign_|cpc_job_list_chat_)(.+)$/);
            if (m && m[1]) domJobId = m[1];
        }
        if (expectedJobId && domJobId && domJobId !== expectedJobId) return null;

        const jobName = cleanStr(detailBox.querySelector('.job-name, .job-title')?.textContent);
        const domSalary = cleanStr(detailBox.querySelector('.job-salary, .salary')?.textContent);
        const tags = Array.from(detailBox.querySelectorAll('.tag-list li')).map(el => cleanStr(el.textContent)).filter(Boolean);
        const skillTags = Array.from(detailBox.querySelectorAll('.job-label-list li, .job-keyword-list li')).map(el => cleanStr(el.textContent)).filter(Boolean);
        const descText = extractCleanDescText(detailBox.querySelector('.job-detail-body .desc, .job-sec-text'));
        const bossName = cleanStr(detailBox.querySelector('.job-boss-info .name')?.childNodes[0]?.textContent);
        const bossAttr = cleanStr(detailBox.querySelector('.job-boss-info .boss-info-attr')?.textContent);
        const address = cleanStr(detailBox.querySelector('.job-address-desc, .location-address')?.textContent);

        const baseRow = interceptedListJobs.has(expectedJobId)
            ? JSON.parse(JSON.stringify(interceptedListJobs.get(expectedJobId)))
            : {};
        const compInfo = extractCompanyData();
        const compName = cleanStr(baseRow.brandName || compInfo.companyName);
        const compFullName = cleanStr(compInfo.companyFullName || compName);
        const salary = pickCleanSalary(baseRow.salaryDesc, domSalary);

        const pseudoDetail = {
            zpData: {
                jobInfo: {
                    encryptId: expectedJobId,
                    jobName: jobName || baseRow.jobName || '',
                    salaryDesc: salary,
                    experienceName: tags[1] || baseRow.jobExperience || '',
                    degreeName: tags[2] || baseRow.jobDegree || '',
                    locationName: tags[0] || baseRow.cityName || '',
                    postDescription: descText,
                    showSkills: skillTags,
                    address: address
                },
                bossInfo: {
                    name: bossName || baseRow.bossName || '',
                    title: bossAttr || baseRow.bossTitle || '',
                    brandName: compName
                },
                brandComInfo: {
                    brandName: compName,
                    customerBrandName: compFullName,
                    industryName: baseRow.brandIndustry || compInfo.industry || '',
                    scaleName: baseRow.brandScaleName || compInfo.scale || ''
                }
            }
        };

        return {
            ...baseRow,
            jobId: expectedJobId,
            platform: 'boss',
            dataSource: 'boss_scraped_v2',
            '平台': 'boss',
            '数据来源': 'boss_scraped_v2',
            '职位ID': expectedJobId,
            '职位名称': jobName || baseRow.jobName || '',
            '薪资待遇': salary,
            '工作地点': tags[0] || [baseRow.cityName, baseRow.areaDistrict, baseRow.businessDistrict].filter(Boolean).join('·'),
            '工作经验': tags[1] || baseRow.jobExperience || '',
            '学历要求': tags[2] || baseRow.jobDegree || '',
            '职位描述': descText,
            '技能标签': skillTags.join(','),
            '公司名称': compName,
            '公司全称': compFullName,
            'HR姓名': bossName || baseRow.bossName || '',
            'HR职位': bossAttr || baseRow.bossTitle || '',
            '详细完整地址': address,
            '详细地址': address,
            '职位链接': `https://www.zhipin.com/job_detail/${expectedJobId}.html`,
            jobDetail: pseudoDetail,
            _extracted_from_dom: true
        };
    }

    function saveCapturedCompanyJob(jobId, row, cardEl) {
        const today = new Date();
        const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        row['更新时间'] = todayStr;
        row['抓取时间'] = new Date().toLocaleString();

        capturedJobIds.add(jobId);
        markCardVisualState(cardEl, 'done');

        // 1. 写入插件本地缓存 boss_scraped_v2
        try {
            chrome.storage.local.get(['boss_scraped_v2'], (res) => {
                if (chrome.runtime && chrome.runtime.lastError) return;
                const list = Array.isArray(res?.boss_scraped_v2) ? res.boss_scraped_v2 : [];
                const idx = list.findIndex(item => item && (item.jobId === jobId || item['职位ID'] === jobId));
                if (idx >= 0) {
                    row['创建时间'] = list[idx]['创建时间'] || todayStr;
                    list[idx] = row;
                } else {
                    row['创建时间'] = todayStr;
                    list.push(row);
                }
                chrome.storage.local.set({ boss_scraped_v2: list });
            });
        } catch (e) {}

        // 2. 双写本地看板 /api/jobs 与 /api/job-details（确保 Job 表和 JobDetail 表均入库）
        if (typeof JobPilotApi !== 'undefined' && typeof JobPilotApi.fetch === 'function') {
            Promise.allSettled([
                JobPilotApi.fetch('/api/jobs', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify([row])
                }),
                JobPilotApi.fetch('/api/job-details', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify([row])
                })
            ]).then(([jobsRes, detailRes]) => {
                const ok = (jobsRes.status === 'fulfilled' && jobsRes.value.ok) || (detailRes.status === 'fulfilled' && detailRes.value.ok);
                showToast(
                    ok
                        ? `✅ 已采集并同步: ${row['职位名称'] || jobId} | ${row['薪资待遇'] || ''}`
                        : `✅ 已存本地缓存: ${row['职位名称'] || jobId}`,
                    true
                );
            }).catch(() => {
                showToast(`✅ 已存本地缓存: ${row['职位名称'] || jobId}`, true);
            });
        } else {
            showToast(`✅ 已采集: ${row['职位名称'] || jobId}`, true);
        }
    }

    function finalizePendingClick(jobId, detailJson = null) {
        if (!pendingClickCapture || pendingClickCapture.jobId !== jobId) return;
        const { cardEl } = pendingClickCapture;
        pendingClickCapture = null;
        if (pendingClickTimer) {
            clearTimeout(pendingClickTimer);
            pendingClickTimer = null;
        }

        const row = detailJson
            ? buildRowFromDetailApi(jobId, detailJson)
            : extractCompanyJobDetailFromDOM(jobId);

        if (row && (row['职位名称'] || row['职位描述'])) {
            saveCapturedCompanyJob(jobId, row, cardEl);
        } else {
            showToast('⚠️ 未能提取到该职位详情，请再点击一次试试', false);
        }
    }

    // 监听 boss_interceptor.js 派发的列表与详情接口事件
    window.addEventListener('__zp_ext_bridge__', (event) => {
        if (!event || !event.detail) return;
        try {
            const payload = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
            if (!payload || !payload.type) return;

            if (payload.type === 'BOSS_JOB_LIST') {
                const zpData = (payload.data && (payload.data.zpData || payload.data.data)) || {};
                const jobList = zpData.jobList || [];
                jobList.forEach(j => {
                    if (j && j.encryptJobId) interceptedListJobs.set(String(j.encryptJobId), j);
                });
            } else if (payload.type === 'BOSS_JOB_DETAIL') {
                const data = payload.data || {};
                const jobInfo = data.jobInfo || data.zpData?.jobInfo || data.data?.jobInfo || {};
                const jobId = cleanStr(jobInfo.encryptId);
                if (jobId) {
                    interceptedDetailJobs.set(jobId, data);
                    if (pendingClickCapture && pendingClickCapture.jobId === jobId) {
                        finalizePendingClick(jobId, data);
                    }
                }
            }
        } catch (e) {}
    });

    // 捕获阶段监听左侧职位卡片点击：点哪张就采集哪张，并阻止 <a class="job-name"> 跳出当前页
    document.addEventListener('click', (e) => {
        if (!clickCaptureEnabled || !isCompanyPage()) return;
        if (e.target.closest('#__boss_company_scrape_btn__, #__boss_company_click_capture_btn__, .op-btn, .icon-focus')) return;

        const cardEl = e.target.closest('.job-card-box');
        if (!cardEl) return;

        const jobId = extractJobIdFromCard(cardEl);
        if (!jobId) return;

        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.target.closest('a[href*="/job_detail/"]')) {
            e.preventDefault();
        }

        if (pendingClickTimer) {
            clearTimeout(pendingClickTimer);
            pendingClickTimer = null;
        }

        const token = ++clickCaptureToken;
        pendingClickCapture = { jobId, cardEl, token };
        markCardVisualState(cardEl, 'loading');

        // 如果该卡片详情已在拦截缓存中（如首卡或重复点击），短暂等待确认后直接保存
        const cached = interceptedDetailJobs.get(jobId);
        if (cached) {
            pendingClickTimer = setTimeout(() => {
                if (pendingClickCapture && pendingClickCapture.token === token) {
                    finalizePendingClick(jobId, cached);
                }
            }, 180);
            return;
        }

        // 等待 seo/job/detail.json 返回；若未触发新请求（如首卡默认展示）则 1.6s 后兜底提取右侧 DOM
        pendingClickTimer = setTimeout(() => {
            if (!pendingClickCapture || pendingClickCapture.token !== token) return;
            const lateCached = interceptedDetailJobs.get(jobId);
            finalizePendingClick(jobId, lateCached || null);
        }, 1600);
    }, true);

    loadClickCapturePrefsAndIds();

    // ==========================================
    // 自动轮询与执行入口
    // ==========================================

    let isExtracting = false;
    let lastUrl = '';

    function triggerAutoExtraction() {
        if (!isCompanyPage()) return;
        if (location.href === lastUrl && !isExtracting) return;

        const currentUrl = location.href;
        isExtracting = true;
        let retries = 0;
        const maxRetries = 25;

        console.log('[Boss Company Scraper] 检测到进入公司详情页，启动抓取流程:', currentUrl);

        const timer = setInterval(() => {
            retries++;
            // 关键元素就绪判断
            const hasHeader = document.querySelector('.info-primary .info .name') || document.querySelector('.smallbanner .name');
            const hasBusiness = document.querySelector('.company-business .business-detail');
            const hasIntro = document.querySelector('.company-info-box');

            if (hasHeader || hasBusiness || hasIntro || retries >= 6) {
                clearInterval(timer);
                lastUrl = currentUrl;

                // 随机延迟 500~950ms 确保 swiper 相册和地图经纬度挂载完毕
                const settleDelay = Math.floor(Math.random() * 450) + 500;
                setTimeout(() => {
                    try {
                        if (
                            location.href.includes('verify-slider') ||
                            document.querySelector('#zp-verify-slider, .dialog-account-safe, .verify-slider-container')
                        ) {
                            showToast('🚨 检测到安全验证，暂停自动抓取企业数据', false);
                            return;
                        }
                        const data = extractCompanyData();
                        saveAndSyncCompany(data);
                        injectFloatingButton();

                        // 兼容无痕自动关闭标签页（若由后台批量任务打开）
                        let storedDelay = null;
                        try {
                            storedDelay = sessionStorage.getItem('__zp_ac_delay__');
                            if (storedDelay) sessionStorage.removeItem('__zp_ac_delay__');
                        } catch (e) {}
                        if (storedDelay) {
                            setTimeout(() => {
                                window.close();
                                try { chrome.runtime.sendMessage({ action: 'close_current_tab' }).catch(() => {}); } catch (e) {}
                            }, parseInt(storedDelay, 10) || 2800);
                        } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
                            try {
                                chrome.runtime.sendMessage({ action: 'check_boss_auto_close' }, (resp) => {
                                    if (chrome.runtime.lastError) return;
                                    if (resp && resp.autoClose) {
                                        setTimeout(() => {
                                            window.close();
                                            try { chrome.runtime.sendMessage({ action: 'close_current_tab' }).catch(() => {}); } catch (e) {}
                                        }, resp.closeDelay || 2800);
                                    }
                                });
                            } catch (e) {}
                        }
                    } catch (e) {
                        console.error('[Boss Company Scraper] 自动提取报错:', e);
                    } finally {
                        isExtracting = false;
                    }
                }, settleDelay);
            } else if (retries >= maxRetries) {
                clearInterval(timer);
                isExtracting = false;
                console.warn('[Boss Company Scraper] 等待页面 DOM 元素超时');
            }
        }, 500);
    }

    // 1. 页面加载完成执行
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', triggerAutoExtraction);
    } else {
        triggerAutoExtraction();
    }

    // 2. 监听单页路由与 URL 变动
    let currHref = location.href;
    setInterval(() => {
        if (location.href !== currHref) {
            currHref = location.href;
            if (isCompanyPage()) {
                triggerAutoExtraction();
            }
        }
    }, 1000);

    window.addEventListener('popstate', () => {
        if (isCompanyPage()) triggerAutoExtraction();
    });

    // 3. 监听来自 popup 的手动抓取消息
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            if (request.action === 'boss_scrape_company') {
                try {
                    const data = extractCompanyData();
                    saveAndSyncCompany(data);
                    sendResponse({ success: true, data: data });
                } catch (e) {
                    sendResponse({ success: false, error: e.message });
                }
            }
        });
    }

})();
