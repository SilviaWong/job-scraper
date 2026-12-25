'use strict';

const assert = require('assert');
const JobCleanup = require('../utils/cleanup.js');

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime(); // 2026-12-25 12:00:00 local

function daysAgoStr(days, hour = 10, minute = 0) {
    const d = new Date(NOW - days * 24 * 60 * 60 * 1000);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(hour).padStart(2, '0');
    const mi = String(minute).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:00`;
}

function test(name, fn) {
    try {
        fn();
        console.log(`✅ ${name}`);
    } catch (err) {
        console.error(`❌ ${name}`);
        console.error(err);
        process.exitCode = 1;
    }
}

test('时间解析兼容多种中文/英文/ISO/时间戳格式', () => {
    assert.strictEqual(JobCleanup.parseTimestampValue(''), null);
    assert.strictEqual(JobCleanup.parseTimestampValue(null), null);
    assert.strictEqual(JobCleanup.parseTimestampValue('无效时间'), null);

    const ymd = JobCleanup.parseTimestampValue('2026-12-25');
    assert.strictEqual(new Date(ymd).getFullYear(), 2026);
    assert.strictEqual(new Date(ymd).getMonth(), 11);
    assert.strictEqual(new Date(ymd).getDate(), 25);

    const cnAm = JobCleanup.parseTimestampValue('2026/12/25 上午9:05:10');
    assert.strictEqual(new Date(cnAm).getHours(), 9);
    assert.strictEqual(new Date(cnAm).getMinutes(), 5);

    const cnPm = JobCleanup.parseTimestampValue('2026/12/25 下午2:30:00');
    assert.strictEqual(new Date(cnPm).getHours(), 14);
    assert.strictEqual(new Date(cnPm).getMinutes(), 30);

    const cnFull = JobCleanup.parseTimestampValue('2026年12月25日 18:10:00');
    assert.strictEqual(new Date(cnFull).getHours(), 18);

    const iso = JobCleanup.parseTimestampValue('2026-12-01T08:00:00.000Z');
    assert.ok(Number.isFinite(iso));

    const sec = JobCleanup.parseTimestampValue(1700000000);
    assert.strictEqual(sec, 1700000000 * 1000);
});

test('时间优先级为 更新时间 -> 抓取时间 -> 创建时间，忽略页面更新时间', () => {
    const rec1 = {
        '更新时间': '2026-12-20',
        '抓取时间': '2026-10-01',
        '创建时间': '2026-09-01',
        '页面更新时间': '2025-01-01'
    };
    assert.strictEqual(
        JobCleanup.extractJobTimestamp(rec1),
        JobCleanup.parseTimestampValue('2026-12-20')
    );

    const rec2 = {
        '更新时间': '坏数据',
        '抓取时间': '2026-12-10 10:00:00',
        '创建时间': '2026-08-01'
    };
    assert.strictEqual(
        JobCleanup.extractJobTimestamp(rec2),
        JobCleanup.parseTimestampValue('2026-12-10 10:00:00')
    );

    const rec3 = { '页面更新时间': '2020-01-01' };
    assert.strictEqual(JobCleanup.extractJobTimestamp(rec3), null);
});

test('配置归一化与默认值安全边界', () => {
    const def = JobCleanup.normalizeConfig();
    assert.strictEqual(def.enabled, false);
    assert.strictEqual(def.retentionDays, 30);
    assert.strictEqual(def.protectFavorites, true);
    assert.strictEqual(def.protectStatuses, true);
    assert.strictEqual(def.protectInterviews, true);
    assert.strictEqual(def.cleanCompanyCache, false);
    assert.strictEqual(def.cleanMissingTimestamp, false);

    const clamped = JobCleanup.normalizeConfig({ retentionDays: 0, checkIntervalHours: 999 });
    assert.strictEqual(clamped.retentionDays, 1);
    assert.strictEqual(clamped.checkIntervalHours, 168);
});

test('滚动清理：删除过期、保留近期、保护收藏/投递状态/面试、保留无时间记录', () => {
    const storage = {
        boss_scraped_v2: [
            { '职位ID': 'b_old', '公司名称': '旧公司A', '更新时间': daysAgoStr(40) },
            { '职位ID': 'b_new', '公司名称': '新公司B', '更新时间': daysAgoStr(5) },
            { '职位ID': 'b_fav', '公司名称': '收藏公司', '更新时间': daysAgoStr(90) },
            { '职位ID': 'b_status', '公司名称': '投递公司', '更新时间': daysAgoStr(80) },
            { '职位ID': 'b_int', '公司名称': '面试公司', '更新时间': daysAgoStr(70) },
            { '职位ID': 'b_no_ts', '公司名称': '历史无时间' }
        ],
        favorited_jobs: ['b_fav'],
        job_statuses: { b_status: '已投递', b_old: '' },
        job_interviews: { b_int: { round: 1 } },
        ai_job_scores: { b_old: { score: 85 } },
        ai_job_intros: { b_old: 'intro' },
        user_job_tags: { b_old: ['标签'] },
        blacklisted_companies: ['某黑名单']
    };

    const plan = JobCleanup.planCleanup(storage, { retentionDays: 30 }, NOW);
    assert.strictEqual(plan.summary.totalScanned, 6);
    assert.strictEqual(plan.summary.totalDeleted, 1);
    assert.strictEqual(plan.summary.totalProtected, 3);
    assert.strictEqual(plan.summary.totalMissingTimestampKept, 1);

    const remainingIds = plan.updates.boss_scraped_v2.map((j) => j['职位ID']);
    assert.deepStrictEqual(remainingIds, ['b_new', 'b_fav', 'b_status', 'b_int', 'b_no_ts']);
    assert.deepStrictEqual(plan.deletedDbIds, ['b_old']);

    // 确认绝不触碰 AI 评分、自我介绍、个人标签、黑名单
    assert.strictEqual('ai_job_scores' in plan.updates, false);
    assert.strictEqual('ai_job_intros' in plan.updates, false);
    assert.strictEqual('user_job_tags' in plan.updates, false);
    assert.strictEqual('blacklisted_companies' in plan.updates, false);
});

test('可选开关：cleanMissingTimestamp 清理无时间记录', () => {
    const storage = {
        '51job_scraped_v2': [
            { '职位ID': 'j1', '更新时间': daysAgoStr(2) },
            { '职位ID': 'j2' }
        ]
    };

    const plan = JobCleanup.planCleanup(storage, { retentionDays: 30, cleanMissingTimestamp: true }, NOW);
    assert.strictEqual(plan.summary.totalDeleted, 1);
    assert.strictEqual(plan.summary.totalMissingTimestampDeleted, 1);
    assert.deepStrictEqual(plan.updates['51job_scraped_v2'].map((j) => j['职位ID']), ['j1']);
});

test('详情影子库与智联增强缓存联动清理', () => {
    const storage = {
        zhilian_scraped_v2: [
            { '职位ID': 'zl_old', '更新时间': daysAgoStr(45) },
            { '职位ID': 'zl_fresh', '更新时间': daysAgoStr(3) },
            { '职位ID': 'zl_old_fresh_detail', '更新时间': daysAgoStr(45) }
        ],
        zhilian_single_details: [
            { '职位ID': 'zl_old', '更新时间': daysAgoStr(45) },
            { '职位ID': 'zl_fresh', '更新时间': daysAgoStr(40) }, // 列表仍保留，应保留详情
            { '职位ID': 'zl_old_fresh_detail', '更新时间': daysAgoStr(1) }, // 详情很新，应保留
            { '职位ID': 'zl_orphan_old', '更新时间': daysAgoStr(60) }, // 孤立过期，应删除
            { '职位ID': 'zl_orphan_no_ts' } // 孤立无时间，默认保留
        ],
        zhilian_enrichment_cache: {
            zl_old: { positionNumber: 'zl_old' },
            zl_fresh: { positionNumber: 'zl_fresh' },
            zl_orphan_keep: { positionNumber: 'zl_orphan_keep' }
        }
    };

    const plan = JobCleanup.planCleanup(storage, { retentionDays: 30 }, NOW);
    assert.deepStrictEqual(
        plan.updates.zhilian_single_details.map((d) => d['职位ID']),
        ['zl_fresh', 'zl_old_fresh_detail', 'zl_orphan_no_ts']
    );
    assert.deepStrictEqual(Object.keys(plan.updates.zhilian_enrichment_cache), ['zl_fresh', 'zl_orphan_keep']);
    assert.strictEqual(plan.summary.totalDetailsDeleted, 2);
    assert.strictEqual(plan.summary.totalEnrichmentDeleted, 1);
});

test('公司缓存默认保留；开启 cleanCompanyCache 时保留被引用公司并清理过期未引用公司', () => {
    const storage = {
        boss_scraped_v2: [
            { '职位ID': 'b_keep', '公司名称': '保留公司', '更新时间': daysAgoStr(2) },
            { '职位ID': 'b_del', '公司名称': '过期公司', '更新时间': daysAgoStr(60) }
        ],
        boss_companies_scraped: [
            { '公司名称': '保留公司', '更新时间': daysAgoStr(90) }, // 被保留职位引用，不应删
            { '公司名称': '过期公司', '更新时间': daysAgoStr(90) }, // 未被引用且过期，应删
            { '公司名称': '新公司', '更新时间': daysAgoStr(5) }
        ],
        zhilian_company_cache: {
            c_old: { companyName: '旧智联公司', '更新时间': daysAgoStr(90) },
            c_no_ts: { companyName: '无时间公司' }
        }
    };

    const defaultPlan = JobCleanup.planCleanup(storage, { retentionDays: 30 }, NOW);
    assert.strictEqual('boss_companies_scraped' in defaultPlan.updates, false);
    assert.strictEqual('zhilian_company_cache' in defaultPlan.updates, false);

    const cleanCompPlan = JobCleanup.planCleanup(storage, { retentionDays: 30, cleanCompanyCache: true }, NOW);
    assert.deepStrictEqual(
        cleanCompPlan.updates.boss_companies_scraped.map((c) => c['公司名称']),
        ['保留公司', '新公司']
    );
    assert.deepStrictEqual(Object.keys(cleanCompPlan.updates.zhilian_company_cache), ['c_no_ts']);
    assert.strictEqual(cleanCompPlan.summary.totalCompanyDeleted, 2);
});

test('跨列表重复 ID 若在一处保留，不应进入 deletedDbIds', () => {
    const storage = {
        zhilian_scraped_v2: [
            { '职位ID': 'dup_id', '更新时间': daysAgoStr(2) }
        ],
        zhilian_scraped_data_v1: [
            { '职位ID': 'dup_id', '更新时间': daysAgoStr(60) }
        ]
    };

    const plan = JobCleanup.planCleanup(storage, { retentionDays: 30 }, NOW);
    assert.deepStrictEqual(plan.updates.zhilian_scraped_data_v1, []);
    assert.deepStrictEqual(plan.deletedDbIds, []);
});

test('抓取中锁检测', () => {
    assert.strictEqual(JobCleanup.isAnyScrapingActive({}), false);
    assert.strictEqual(JobCleanup.isAnyScrapingActive({ is51jobScraping: false, isZhilianScraping: false }), false);
    assert.strictEqual(JobCleanup.isAnyScrapingActive({ is51jobScraping: true }), true);
    assert.strictEqual(JobCleanup.isAnyScrapingActive({ isZhilianScraping: true }), true);
    assert.strictEqual(JobCleanup.isAnyScrapingActive({ liepin_auto_resume_v1: { autoScroll: true } }), true);
});
