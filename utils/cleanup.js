/**
 * 本地过期职位数据定期清理引擎 (Pure-local Retention Cleanup Engine)
 *
 * 严格约束：
 * - 纯本地操作，不发起任何网络请求，不与后端同步。
 * - 不修改 ai_job_scores、ai_job_intros、user_job_tags、blacklisted_companies 等键。
 * - 兼容 Node.js (单元测试)、Service Worker (importScripts) 与浏览器页面 (<script>)。
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.JobCleanup = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const CLEANUP_CONFIG_KEY = 'auto_cleanup_config';
    const CLEANUP_STATE_KEY = 'auto_cleanup_state';
    const CLEANUP_ALARM_NAME = 'jobpilot_auto_cleanup';
    const MAX_HISTORY_ENTRIES = 20;
    const MS_PER_DAY = 24 * 60 * 60 * 1000;

    const DEFAULT_CLEANUP_CONFIG = {
        enabled: false,
        retentionDays: 30,
        checkIntervalHours: 24,
        protectFavorites: true,
        protectStatuses: true,
        protectInterviews: true,
        cleanCompanyCache: false,
        cleanMissingTimestamp: false
    };

    const PLATFORM_SPECS = [
        {
            id: 'boss',
            label: 'Boss直聘',
            listKeys: ['boss_scraped_v2'],
            detailKey: 'boss_single_details'
        },
        {
            id: '51job',
            label: '51job',
            listKeys: ['51job_scraped_v2'],
            detailKey: '51job_single_details'
        },
        {
            id: 'liepin',
            label: '猎聘',
            listKeys: ['liepin_scraped_data_v1'],
            detailKey: 'liepin_single_details'
        },
        {
            id: 'zhilian',
            label: '智联招聘',
            listKeys: ['zhilian_scraped_v2', 'zhilian_scraped_data_v2', 'zhilian_scraped_data_v1'],
            detailKey: 'zhilian_single_details',
            enrichmentCacheKey: 'zhilian_enrichment_cache'
        }
    ];

    const COMPANY_ARRAY_KEYS = [
        'boss_companies_scraped',
        '51job_companies_scraped',
        'liepin_companies_db_v1'
    ];

    const COMPANY_OBJECT_KEYS = [
        'boss_company_details',
        'liepin_company_details',
        'zhilian_company_cache'
    ];

    const PROTECTED_SOURCE_KEYS = [
        'favorited_jobs',
        'job_statuses',
        'job_interviews'
    ];

    const SCRAPING_LOCK_KEYS = [
        'is51jobScraping',
        'isZhilianScraping',
        'liepin_auto_resume_v1'
    ];

    function getAllCleanupReadKeys() {
        const keys = new Set();
        PLATFORM_SPECS.forEach((spec) => {
            spec.listKeys.forEach((k) => keys.add(k));
            if (spec.detailKey) keys.add(spec.detailKey);
            if (spec.enrichmentCacheKey) keys.add(spec.enrichmentCacheKey);
        });
        COMPANY_ARRAY_KEYS.forEach((k) => keys.add(k));
        COMPANY_OBJECT_KEYS.forEach((k) => keys.add(k));
        PROTECTED_SOURCE_KEYS.forEach((k) => keys.add(k));
        return Array.from(keys);
    }

    function normalizeConfig(raw) {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const parsedDays = parseInt(src.retentionDays, 10);
        const retentionDays = Number.isFinite(parsedDays)
            ? Math.max(1, Math.min(3650, parsedDays))
            : DEFAULT_CLEANUP_CONFIG.retentionDays;
        const parsedHours = parseInt(src.checkIntervalHours, 10);
        const checkIntervalHours = Number.isFinite(parsedHours)
            ? Math.max(1, Math.min(168, parsedHours))
            : DEFAULT_CLEANUP_CONFIG.checkIntervalHours;

        return {
            enabled: Boolean(src.enabled),
            retentionDays,
            checkIntervalHours,
            protectFavorites: src.protectFavorites !== undefined ? Boolean(src.protectFavorites) : DEFAULT_CLEANUP_CONFIG.protectFavorites,
            protectStatuses: src.protectStatuses !== undefined ? Boolean(src.protectStatuses) : DEFAULT_CLEANUP_CONFIG.protectStatuses,
            protectInterviews: src.protectInterviews !== undefined ? Boolean(src.protectInterviews) : DEFAULT_CLEANUP_CONFIG.protectInterviews,
            cleanCompanyCache: Boolean(src.cleanCompanyCache),
            cleanMissingTimestamp: Boolean(src.cleanMissingTimestamp)
        };
    }

    function createDefaultState() {
        return {
            lastRunAt: null,
            lastCheckAt: null,
            lastResultSummary: '尚未执行过清理',
            nextRunAt: null,
            history: []
        };
    }

    /**
     * 解析本地时间字符串或时间戳为 epoch ms；无法解析返回 null。
     * 支持 ISO、YYYY-MM-DD、YYYY/MM/DD HH:mm:ss、中文上午/下午/年月日格式、toLocaleString() 等。
     */
    function parseTimestampValue(value) {
        if (value === null || value === undefined || value === '') return null;
        if (typeof value === 'number') {
            if (!Number.isFinite(value) || value <= 0) return null;
            // 兼容秒级时间戳
            return value < 1e11 ? value * 1000 : value;
        }
        if (typeof value !== 'string') return null;

        let s = value.trim();
        if (!s) return null;

        // 纯数字时间戳字符串
        if (/^\d{10,13}$/.test(s)) {
            const n = Number(s);
            return n < 1e11 ? n * 1000 : n;
        }

        // ISO 8601 含时区信息（如 Z / +08:00）
        if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
            const parsed = Date.parse(s);
            return Number.isFinite(parsed) ? parsed : null;
        }

        // 中文日期与时段：2026年12月25日 上午10:52:12 / 2026/12/25 下午2:30:00
        let meridiemOffset = 0;
        let hasMeridiem = false;
        let isAm = false;
        if (/上午/.test(s)) {
            hasMeridiem = true;
            isAm = true;
            s = s.replace(/上午\s*/g, '');
        } else if (/(下午|晚上|傍晚)/.test(s)) {
            hasMeridiem = true;
            meridiemOffset = 12;
            s = s.replace(/(下午|晚上|傍晚)\s*/g, '');
        } else if (/中午/.test(s)) {
            hasMeridiem = true;
            s = s.replace(/中午\s*/g, '');
        } else if (/凌晨/.test(s)) {
            hasMeridiem = true;
            isAm = true;
            s = s.replace(/凌晨\s*/g, '');
        }

        s = s.replace(/年/g, '-').replace(/月/g, '-').replace(/日/g, ' ').replace(/\s+/g, ' ').trim();

        const ymdMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
        if (ymdMatch) {
            const year = parseInt(ymdMatch[1], 10);
            const month = parseInt(ymdMatch[2], 10);
            const day = parseInt(ymdMatch[3], 10);
            let hour = ymdMatch[4] !== undefined ? parseInt(ymdMatch[4], 10) : 0;
            const minute = ymdMatch[5] !== undefined ? parseInt(ymdMatch[5], 10) : 0;
            const second = ymdMatch[6] !== undefined ? parseInt(ymdMatch[6], 10) : 0;

            if (hasMeridiem) {
                if (isAm && hour === 12) hour = 0;
                else if (meridiemOffset === 12 && hour < 12) hour += 12;
            }

            if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
                return null;
            }
            const dt = new Date(year, month - 1, day, hour, minute, second, 0);
            if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
                return null;
            }
            return dt.getTime();
        }

        // 回退标准 Date.parse（如 12/25/2026, 10:52:12 AM）
        const fallback = Date.parse(s);
        return Number.isFinite(fallback) ? fallback : null;
    }

    /**
     * 按优先级提取职位本地采集/更新时间：更新时间 -> 抓取时间 -> 创建时间
     */
    function extractJobTimestamp(record) {
        if (!record || typeof record !== 'object') return null;
        const fields = ['更新时间', '抓取时间', '创建时间'];
        for (const field of fields) {
            const ts = parseTimestampValue(record[field]);
            if (ts !== null) return ts;
        }
        return null;
    }

    /**
     * 计算某条记录的所有可能 ID（覆盖 options.js 与 storage.js 的各种 ID 口径）
     */
    function extractJobIds(job) {
        const ids = new Set();
        if (!job || typeof job !== 'object') return [];

        const add = (val) => {
            if (val === null || val === undefined) return;
            const str = String(val).trim();
            if (str) ids.add(str);
        };

        add(job['职位ID']);
        add(job.jobId);
        add(job.encryptJobId);
        add(job.number);
        add(job.positionNumber);
        if (job.job && job.job.jobId) add(job.job.jobId);
        if (job.zpData && job.zpData.jobInfo && job.zpData.jobInfo.encryptId) {
            add(job.zpData.jobInfo.encryptId);
        }
        if (job.jobInfo && job.jobInfo.encryptId) add(job.jobInfo.encryptId);

        add(job['干净链接']);
        add(job['职位链接']);

        const title = job['职位名称'] || job.jobTitle || job.jobName || '';
        const compShort = job['公司名称'] || job.companyName || '';
        const compFull = job['公司全称'] || compShort;
        if (title || compShort) {
            add(`${title}-${compShort}`);
        }
        if (title || compFull) {
            add(`${compFull}|||${title}`);
        }
        if (title && compShort && compShort !== compFull) {
            add(`${compShort}|||${title}`);
        }
        return Array.from(ids);
    }

    /**
     * 与 utils/storage.js getStandardJobId 完全一致，用于 IndexedDB 精确删键
     */
    function getStandardJobId(job) {
        if (!job || typeof job !== 'object') return '';
        return String(
            job['职位ID'] ||
            job.jobId ||
            job.encryptJobId ||
            (job.zpData && job.zpData.jobInfo && job.zpData.jobInfo.encryptId) ||
            (job.jobInfo && job.jobInfo.encryptId) ||
            ((job['公司全称'] || job['公司名称'] || '') + '|||' + (job['职位名称'] || ''))
        ).trim();
    }

    function buildProtectedIdSet(storageData, config) {
        const protectedSet = new Set();
        if (!storageData || typeof storageData !== 'object') return protectedSet;

        if (config.protectFavorites && Array.isArray(storageData.favorited_jobs)) {
            storageData.favorited_jobs.forEach((id) => {
                const s = String(id || '').trim();
                if (s) protectedSet.add(s);
            });
        }
        if (config.protectStatuses && storageData.job_statuses && typeof storageData.job_statuses === 'object') {
            Object.keys(storageData.job_statuses).forEach((id) => {
                const val = storageData.job_statuses[id];
                if (val !== null && val !== undefined && String(val).trim() !== '') {
                    const s = String(id).trim();
                    if (s) protectedSet.add(s);
                }
            });
        }
        if (config.protectInterviews && storageData.job_interviews && typeof storageData.job_interviews === 'object') {
            Object.keys(storageData.job_interviews).forEach((id) => {
                const val = storageData.job_interviews[id];
                if (val) {
                    const s = String(id).trim();
                    if (s) protectedSet.add(s);
                }
            });
        }
        return protectedSet;
    }

    function isJobProtected(job, protectedIds) {
        if (!protectedIds || protectedIds.size === 0) return false;
        const ids = extractJobIds(job);
        return ids.some((id) => protectedIds.has(id));
    }

    function extractCompanyKeysFromJob(job) {
        const keys = [];
        if (!job || typeof job !== 'object') return keys;
        ['公司ID', 'companyId', 'encryptCompanyId', 'companyNumber', '公司全称', '公司名称', 'companyName'].forEach((k) => {
            const v = job[k];
            if (v !== null && v !== undefined && String(v).trim() !== '') {
                keys.push(String(v).trim());
            }
        });
        return keys;
    }

    function extractCompanyKeysFromEntry(entry, objKey) {
        const keys = [];
        if (objKey) keys.push(String(objKey).trim());
        if (entry && typeof entry === 'object') {
            ['公司ID', 'companyId', 'encryptCompanyId', 'companyNumber', 'number', '公司全称', '公司名称', 'companyName'].forEach((k) => {
                const v = entry[k];
                if (v !== null && v !== undefined && String(v).trim() !== '') {
                    keys.push(String(v).trim());
                }
            });
        }
        return keys;
    }

    /**
     * 核心纯函数：评估并生成清理计划（不修改入参 storageData）
     * @param {Object} storageData - 从 chrome.storage.local 读取的全量相关键值
     * @param {Object} rawConfig - 清理配置
     * @param {number} [nowMs=Date.now()] - 当前时间戳（便于测试注入）
     */
    function planCleanup(storageData, rawConfig, nowMs = Date.now()) {
        const config = normalizeConfig(rawConfig);
        const data = (storageData && typeof storageData === 'object') ? storageData : {};
        const cutoffMs = nowMs - config.retentionDays * MS_PER_DAY;
        const protectedIds = buildProtectedIdSet(data, config);

        const updates = {};
        const platformReports = [];
        const deletedDbIdsCandidate = new Set();
        const keptDbIds = new Set();
        const keptCompanyKeys = new Set();

        let totalScanned = 0;
        let totalDeleted = 0;
        let totalKept = 0;
        let totalProtected = 0;
        let totalMissingTimestampKept = 0;
        let totalMissingTimestampDeleted = 0;
        let totalDetailsDeleted = 0;
        let totalEnrichmentDeleted = 0;
        let totalCompanyDeleted = 0;

        for (const spec of PLATFORM_SPECS) {
            const report = {
                id: spec.id,
                label: spec.label,
                listScanned: 0,
                listDeleted: 0,
                listKept: 0,
                listProtected: 0,
                missingKept: 0,
                missingDeleted: 0,
                detailScanned: 0,
                detailDeleted: 0,
                enrichmentDeleted: 0
            };

            const platformKeptIds = new Set();
            const platformDeletedIds = new Set();

            // 1. 清理职位列表
            for (const listKey of spec.listKeys) {
                const list = data[listKey];
                if (!Array.isArray(list)) continue;

                const nextList = [];
                let changed = false;

                for (const job of list) {
                    report.listScanned++;
                    totalScanned++;

                    const jobIds = extractJobIds(job);
                    const stdId = getStandardJobId(job);

                    if (isJobProtected(job, protectedIds)) {
                        nextList.push(job);
                        report.listProtected++;
                        report.listKept++;
                        totalProtected++;
                        totalKept++;
                        jobIds.forEach((id) => platformKeptIds.add(id));
                        if (stdId) keptDbIds.add(stdId);
                        extractCompanyKeysFromJob(job).forEach((ck) => keptCompanyKeys.add(ck));
                        continue;
                    }

                    const ts = extractJobTimestamp(job);
                    if (ts === null) {
                        if (config.cleanMissingTimestamp) {
                            changed = true;
                            report.listDeleted++;
                            report.missingDeleted++;
                            totalDeleted++;
                            totalMissingTimestampDeleted++;
                            jobIds.forEach((id) => platformDeletedIds.add(id));
                            if (stdId) deletedDbIdsCandidate.add(stdId);
                        } else {
                            nextList.push(job);
                            report.listKept++;
                            report.missingKept++;
                            totalKept++;
                            totalMissingTimestampKept++;
                            jobIds.forEach((id) => platformKeptIds.add(id));
                            if (stdId) keptDbIds.add(stdId);
                            extractCompanyKeysFromJob(job).forEach((ck) => keptCompanyKeys.add(ck));
                        }
                        continue;
                    }

                    if (ts < cutoffMs) {
                        changed = true;
                        report.listDeleted++;
                        totalDeleted++;
                        jobIds.forEach((id) => platformDeletedIds.add(id));
                        if (stdId) deletedDbIdsCandidate.add(stdId);
                    } else {
                        nextList.push(job);
                        report.listKept++;
                        totalKept++;
                        jobIds.forEach((id) => platformKeptIds.add(id));
                        if (stdId) keptDbIds.add(stdId);
                        extractCompanyKeysFromJob(job).forEach((ck) => keptCompanyKeys.add(ck));
                    }
                }

                if (changed) {
                    updates[listKey] = nextList;
                }
            }

            // 2. 联动清理详情影子库
            if (spec.detailKey && Array.isArray(data[spec.detailKey])) {
                const details = data[spec.detailKey];
                const nextDetails = [];
                let changed = false;

                for (const detail of details) {
                    report.detailScanned++;
                    const dIds = extractJobIds(detail);
                    const stdId = getStandardJobId(detail);

                    // 受保护的详情直接保留
                    if (isJobProtected(detail, protectedIds)) {
                        nextDetails.push(detail);
                        dIds.forEach((id) => platformKeptIds.add(id));
                        if (stdId) keptDbIds.add(stdId);
                        extractCompanyKeysFromJob(detail).forEach((ck) => keptCompanyKeys.add(ck));
                        continue;
                    }

                    // 关联列表项仍保留，保留详情
                    if (dIds.some((id) => platformKeptIds.has(id))) {
                        nextDetails.push(detail);
                        if (stdId) keptDbIds.add(stdId);
                        extractCompanyKeysFromJob(detail).forEach((ck) => keptCompanyKeys.add(ck));
                        continue;
                    }

                    const ts = extractJobTimestamp(detail);
                    const linkedToDeletedList = dIds.some((id) => platformDeletedIds.has(id));

                    if (ts !== null && ts >= cutoffMs) {
                        // 详情本身仍是近期的，保留
                        nextDetails.push(detail);
                        dIds.forEach((id) => platformKeptIds.add(id));
                        if (stdId) keptDbIds.add(stdId);
                        extractCompanyKeysFromJob(detail).forEach((ck) => keptCompanyKeys.add(ck));
                    } else if (linkedToDeletedList) {
                        // 关联列表项已过期删除且详情也已过期或无时间
                        changed = true;
                        report.detailDeleted++;
                        totalDetailsDeleted++;
                        dIds.forEach((id) => platformDeletedIds.add(id));
                        if (stdId) deletedDbIdsCandidate.add(stdId);
                    } else if (ts === null) {
                        // 孤立无时间详情
                        if (config.cleanMissingTimestamp) {
                            changed = true;
                            report.detailDeleted++;
                            totalDetailsDeleted++;
                            dIds.forEach((id) => platformDeletedIds.add(id));
                            if (stdId) deletedDbIdsCandidate.add(stdId);
                        } else {
                            nextDetails.push(detail);
                            if (stdId) keptDbIds.add(stdId);
                            extractCompanyKeysFromJob(detail).forEach((ck) => keptCompanyKeys.add(ck));
                        }
                    } else {
                        // 孤立已过期详情
                        changed = true;
                        report.detailDeleted++;
                        totalDetailsDeleted++;
                        dIds.forEach((id) => platformDeletedIds.add(id));
                        if (stdId) deletedDbIdsCandidate.add(stdId);
                    }
                }

                if (changed) {
                    updates[spec.detailKey] = nextDetails;
                }
            }

            // 3. 联动清理智联增强缓存 (对象: key = positionNumber)
            if (spec.enrichmentCacheKey && data[spec.enrichmentCacheKey] && typeof data[spec.enrichmentCacheKey] === 'object' && !Array.isArray(data[spec.enrichmentCacheKey])) {
                const cache = data[spec.enrichmentCacheKey];
                const nextCache = {};
                let changed = false;

                for (const key of Object.keys(cache)) {
                    const entry = cache[key];
                    const keepProtected = protectedIds.has(key);
                    const keepLinked = platformKeptIds.has(key);
                    if (keepProtected || keepLinked) {
                        nextCache[key] = entry;
                        continue;
                    }

                    const linkedDeleted = platformDeletedIds.has(key);
                    const ts = extractJobTimestamp(entry);

                    if (linkedDeleted) {
                        changed = true;
                        report.enrichmentDeleted++;
                        totalEnrichmentDeleted++;
                    } else if (ts !== null && ts < cutoffMs) {
                        changed = true;
                        report.enrichmentDeleted++;
                        totalEnrichmentDeleted++;
                    } else if (ts === null && config.cleanMissingTimestamp) {
                        changed = true;
                        report.enrichmentDeleted++;
                        totalEnrichmentDeleted++;
                    } else {
                        nextCache[key] = entry;
                    }
                }

                if (changed) {
                    updates[spec.enrichmentCacheKey] = nextCache;
                }
            }

            platformReports.push(report);
        }

        // 4. 可选清理公司缓存
        if (config.cleanCompanyCache) {
            for (const key of COMPANY_ARRAY_KEYS) {
                const arr = data[key];
                if (!Array.isArray(arr)) continue;
                const nextArr = [];
                let changed = false;
                for (const entry of arr) {
                    const cKeys = extractCompanyKeysFromEntry(entry, '');
                    const referenced = cKeys.some((ck) => keptCompanyKeys.has(ck));
                    if (referenced) {
                        nextArr.push(entry);
                        continue;
                    }
                    const ts = extractJobTimestamp(entry);
                    if (ts !== null && ts < cutoffMs) {
                        changed = true;
                        totalCompanyDeleted++;
                    } else if (ts === null && config.cleanMissingTimestamp) {
                        changed = true;
                        totalCompanyDeleted++;
                    } else {
                        nextArr.push(entry);
                    }
                }
                if (changed) {
                    updates[key] = nextArr;
                }
            }

            for (const key of COMPANY_OBJECT_KEYS) {
                const obj = data[key];
                if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
                const nextObj = {};
                let changed = false;
                for (const k of Object.keys(obj)) {
                    const entry = obj[k];
                    const cKeys = extractCompanyKeysFromEntry(entry, k);
                    const referenced = cKeys.some((ck) => keptCompanyKeys.has(ck));
                    if (referenced) {
                        nextObj[k] = entry;
                        continue;
                    }
                    const ts = extractJobTimestamp(entry);
                    if (ts !== null && ts < cutoffMs) {
                        changed = true;
                        totalCompanyDeleted++;
                    } else if (ts === null && config.cleanMissingTimestamp) {
                        changed = true;
                        totalCompanyDeleted++;
                    } else {
                        nextObj[k] = entry;
                    }
                }
                if (changed) {
                    updates[key] = nextObj;
                }
            }
        }

        // 5. 计算需要从 IndexedDB 删除的 ID（确保不误删任何平台仍保留的 ID）
        const deletedDbIds = [];
        deletedDbIdsCandidate.forEach((id) => {
            if (!keptDbIds.has(id)) {
                deletedDbIds.push(id);
            }
        });

        const hasChanges = Object.keys(updates).length > 0 || deletedDbIds.length > 0;

        return {
            config,
            cutoffMs,
            cutoffIso: new Date(cutoffMs).toISOString(),
            hasChanges,
            summary: {
                totalScanned,
                totalDeleted,
                totalKept,
                totalProtected,
                totalMissingTimestampKept,
                totalMissingTimestampDeleted,
                totalDetailsDeleted,
                totalEnrichmentDeleted,
                totalCompanyDeleted
            },
            platforms: platformReports,
            updates,
            deletedDbIds
        };
    }

    function formatCleanupSummary(plan) {
        if (!plan || !plan.summary) return '未产生清理结果';
        const s = plan.summary;
        const parts = [];
        if (s.totalDeleted > 0) parts.push(`删除职位 ${s.totalDeleted} 条`);
        if (s.totalDetailsDeleted > 0) parts.push(`详情缓存 ${s.totalDetailsDeleted} 条`);
        if (s.totalEnrichmentDeleted > 0) parts.push(`增强缓存 ${s.totalEnrichmentDeleted} 条`);
        if (s.totalCompanyDeleted > 0) parts.push(`公司缓存 ${s.totalCompanyDeleted} 条`);
        if (parts.length === 0) {
            return `无需清理（共检查 ${s.totalScanned} 条，受保护 ${s.totalProtected} 条）`;
        }
        const platformParts = (plan.platforms || [])
            .filter((p) => p.listDeleted > 0 || p.detailDeleted > 0 || p.enrichmentDeleted > 0)
            .map((p) => `${p.label} -${p.listDeleted + p.detailDeleted + p.enrichmentDeleted}`);
        const detailSuffix = platformParts.length > 0 ? `（${platformParts.join('、')}）` : '';
        return `已${parts.join('，')}${detailSuffix}；受保护保留 ${s.totalProtected} 条`;
    }

    function isAnyScrapingActive(lockData) {
        if (!lockData || typeof lockData !== 'object') return false;
        return Boolean(
            lockData.is51jobScraping === true ||
            lockData.isZhilianScraping === true ||
            lockData.liepin_auto_resume_v1
        );
    }

    return {
        CLEANUP_CONFIG_KEY,
        CLEANUP_STATE_KEY,
        CLEANUP_ALARM_NAME,
        MAX_HISTORY_ENTRIES,
        DEFAULT_CLEANUP_CONFIG,
        PLATFORM_SPECS,
        COMPANY_ARRAY_KEYS,
        COMPANY_OBJECT_KEYS,
        PROTECTED_SOURCE_KEYS,
        SCRAPING_LOCK_KEYS,
        getAllCleanupReadKeys,
        normalizeConfig,
        createDefaultState,
        parseTimestampValue,
        extractJobTimestamp,
        extractJobIds,
        getStandardJobId,
        buildProtectedIdSet,
        planCleanup,
        formatCleanupSummary,
        isAnyScrapingActive
    };
});
