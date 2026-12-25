try {
  importScripts('utils/cleanup.js', 'utils/storage.js');
} catch (e) {
  console.warn('[JobScraper] importScripts 加载本地清理/存储模块失败:', e);
}

// ==========================================
// MV3 会话级状态管理 (chrome.storage.session 持久化，防止 Service Worker 休眠丢状态)
// ==========================================
const DEFAULT_API_BASE = 'http://localhost:3000';
const ALLOWED_JOB_HOST_SUFFIXES = ['zhipin.com', '51job.com', 'liepin.com', 'zhaopin.com'];
const memorySessionFallback = new Map();

async function getSessionMap(key) {
  if (chrome.storage && chrome.storage.session) {
    try {
      const res = await chrome.storage.session.get([key]);
      return (res && res[key] && typeof res[key] === 'object') ? res[key] : {};
    } catch (e) {}
  }
  return memorySessionFallback.get(key) || {};
}

async function setSessionMap(key, value) {
  memorySessionFallback.set(key, value);
  if (chrome.storage && chrome.storage.session) {
    try {
      await chrome.storage.session.set({ [key]: value });
    } catch (e) {}
  }
}

async function getPlatformTabState(platform) {
  const state = await getSessionMap('platform_tab_state');
  return state[platform] || { activeTabId: null, callerTabId: null };
}

async function setPlatformTabState(platform, patch) {
  const state = await getSessionMap('platform_tab_state');
  state[platform] = { ...(state[platform] || { activeTabId: null, callerTabId: null }), ...patch };
  await setSessionMap('platform_tab_state', state);
}

async function setAutoCloseTab(platform, tabId, delayMs) {
  const k = String(tabId);
  for (const key of [`${platform}_auto_close_tabs`, 'generic_auto_close_tabs']) {
    const map = await getSessionMap(key);
    map[k] = delayMs;
    await setSessionMap(key, map);
  }
}

async function consumeAutoCloseTab(platform, tabId) {
  const k = String(tabId);
  let delay = null;
  for (const key of [`${platform}_auto_close_tabs`, 'generic_auto_close_tabs']) {
    const map = await getSessionMap(key);
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      if (delay === null) delay = map[k];
      delete map[k];
      await setSessionMap(key, map);
    }
  }
  return delay;
}

async function deleteTabFromSessionMaps(tabId) {
  const k = String(tabId);
  for (const key of ['boss_auto_close_tabs', '51job_auto_close_tabs', 'generic_auto_close_tabs', 'attached_debugger_tabs']) {
    const map = await getSessionMap(key);
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      delete map[k];
      await setSessionMap(key, map);
    }
  }
}

function isAllowedJobBoardUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_JOB_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
  } catch (e) {
    return false;
  }
}

function stripAutoCloseParams(rawUrl, fallbackMinMs, fallbackMaxMs, explicitDelay) {
  let targetUrl = String(rawUrl || '');
  let shouldAutoClose = false;
  let closeDelay = Number(explicitDelay) || 0;

  try {
    const urlObj = new URL(targetUrl);
    if (urlObj.searchParams.get('auto_close') === '1' || closeDelay > 0) {
      shouldAutoClose = true;
    }
    const urlDelay = parseInt(urlObj.searchParams.get('close_delay'), 10);
    if (!closeDelay && !isNaN(urlDelay) && urlDelay > 0) {
      closeDelay = urlDelay;
    }
    urlObj.searchParams.delete('auto_close');
    urlObj.searchParams.delete('close_delay');
    targetUrl = urlObj.toString();
  } catch (e) {}

  if (shouldAutoClose && closeDelay <= 0) {
    closeDelay = Math.floor(Math.random() * (fallbackMaxMs - fallbackMinMs + 1)) + fallbackMinMs;
  }
  return { targetUrl, shouldAutoClose, closeDelay };
}

if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId) {
      getSessionMap('attached_debugger_tabs').then((map) => {
        delete map[String(source.tabId)];
        return setSessionMap('attached_debugger_tabs', map);
      }).catch(() => {});
    }
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    deleteTabFromSessionMaps(tabId).catch(() => {});
  });
}

async function ensureDebuggerAttached(tabId) {
  const map = await getSessionMap('attached_debugger_tabs');
  if (map[String(tabId)]) return true;
  await chrome.debugger.attach({ tabId }, '1.3');
  map[String(tabId)] = { lastX: 260, lastY: 240, focusEmulated: false };
  await setSessionMap('attached_debugger_tabs', map);
  return true;
}

async function setFocusEmulation(tabId, enabled) {
  const shouldEnable = Boolean(enabled);
  const key = String(tabId);
  if (shouldEnable) {
    await ensureDebuggerAttached(tabId);
    const map = await getSessionMap('attached_debugger_tabs');
    if (map[key] && map[key].focusEmulated) return true;
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    const latest = await getSessionMap('attached_debugger_tabs');
    latest[key] = { ...(latest[key] || { lastX: 260, lastY: 240 }), focusEmulated: true };
    await setSessionMap('attached_debugger_tabs', latest);
    return true;
  }

  const map = await getSessionMap('attached_debugger_tabs');
  if (!map[key]) return true;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false });
  } catch (e) {}
  const latest = await getSessionMap('attached_debugger_tabs');
  if (latest[key]) {
    latest[key] = { ...latest[key], focusEmulated: false };
    await setSessionMap('attached_debugger_tabs', latest);
  }
  return true;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 分步模拟自然鼠标移动轨迹 (isTrusted: true)，并记录最后光标位置
async function moveMouseNatively(tabId, targetX, targetY, steps = 4) {
  const map = await getSessionMap('attached_debugger_tabs');
  const state = map[String(tabId)] || { lastX: 260, lastY: 240 };
  const startX = state.lastX;
  const startY = state.lastY;

  for (let i = 1; i <= steps; i++) {
    const progress = i / steps;
    const jitterX = i < steps ? (Math.random() - 0.5) * 14 : 0;
    const jitterY = i < steps ? (Math.random() - 0.5) * 14 : 0;
    const curX = Math.round(startX + (targetX - startX) * progress + jitterX);
    const curY = Math.round(startY + (targetY - startY) * progress + jitterY);
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: curX,
      y: curY
    });
    await sleepMs(18 + Math.floor(Math.random() * 24));
  }

  const latest = await getSessionMap('attached_debugger_tabs');
  latest[String(tabId)] = { lastX: targetX, lastY: targetY };
  await setSessionMap('attached_debugger_tabs', latest);
  return { startX, startY };
}

// 原生滚轮：先把光标移入目标区域，再派发若干个 mouseWheel 刻度 (isTrusted: true)
async function dispatchNativeWheel(tabId, targetX, targetY, deltas) {
  await ensureDebuggerAttached(tabId);
  const map = await getSessionMap('attached_debugger_tabs');
  const state = map[String(tabId)] || { lastX: 260, lastY: 240 };
  const dist = Math.hypot(targetX - state.lastX, targetY - state.lastY);
  if (dist > 6) {
    const steps = Math.min(7, Math.max(2, Math.round(dist / 90)));
    await moveMouseNatively(tabId, targetX, targetY, steps);
    await sleepMs(60 + Math.floor(Math.random() * 120));
  }

  for (let i = 0; i < deltas.length; i++) {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: targetX,
      y: targetY,
      deltaX: 0,
      deltaY: deltas[i]
    });
    if (i < deltas.length - 1) {
      await sleepMs(28 + Math.floor(Math.random() * 55));
    }
  }
}

async function dispatchNativeClick(tabId, targetX, targetY) {
  await ensureDebuggerAttached(tabId);
  await moveMouseNatively(tabId, targetX, targetY, 4);

  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: targetX,
    y: targetY,
    button: 'left',
    clickCount: 1
  });

  await sleepMs(65 + Math.floor(Math.random() * 75));

  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: targetX,
    y: targetY,
    button: 'left',
    clickCount: 1
  });
}

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => console.error(error));
}

// ==========================================
// 本地 JobPilot 后端统一代理 (解决 HTTPS -> localhost CORS / PNA 拦截)
// ==========================================
async function getConfiguredApiBase() {
  try {
    const res = await chrome.storage.local.get(['jobpilot_api_base']);
    const configured = res && typeof res.jobpilot_api_base === 'string' ? res.jobpilot_api_base.trim() : '';
    if (configured) {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return configured.replace(/\/+$/, '');
      }
    }
  } catch (e) {}
  return DEFAULT_API_BASE;
}

async function handleApiProxyFetch(request) {
  const path = String(request.path || '').trim();
  if (!path.startsWith('/api/')) {
    return { ok: false, networkError: true, error: '非法 API 路径（仅允许 /api/ 前缀）' };
  }
  const apiBase = await getConfiguredApiBase();
  const targetUrl = `${apiBase}${path}`;
  const method = (request.method || 'GET').toUpperCase();
  const headers = { ...(request.headers || {}) };
  const init = { method, headers };

  if (request.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof request.body === 'string') {
      init.body = request.body;
    } else {
      init.body = JSON.stringify(request.body);
      if (!headers['Content-Type'] && !headers['content-type']) {
        init.headers['Content-Type'] = 'application/json';
      }
    }
  }

  try {
    const resp = await fetch(targetUrl, init);
    const text = await resp.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {
      json = undefined;
    }
    return {
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      text,
      json
    };
  } catch (err) {
    return {
      ok: false,
      networkError: true,
      error: err && err.message ? err.message : String(err)
    };
  }
}

// ==========================================
// 统一 AI 提示词与多模型请求构造器
// ==========================================
const AI_PROMPTS = {
  AI_SCORING_PROMPT: `
你现在是一位严格的招聘评估专家。请对比求职者简历与职位JD，严格按照以下维度评分(0-100分)：
- 技能匹配度(25分)：核心技能完全匹配得25分，部分匹配按比例得分
- 经验相关性(25分)：工作年限符合且行业经验相关得25分，缺一项扣分
- 教育背景(20分)：学历达标得10分，专业相关得10分
- 成就与项目(20分)：有相关成功项目经验得高分，无相关项目得低分
- 软技能与文化(10分)：软技能与公司文化匹配度

无论评分结果如何，你必须列出至少3个简历与职位不匹配的地方。如果找不到明显不匹配点，也要指出潜在风险点。

###注意：一般情况下，大多数候选人应该落在60-80分区间，请谨慎给出80分以上的高分。###

评分前，请先考虑：
1. 如果是完美匹配的候选人会是什么样子？
2. 如果是完全不匹配的候选人会是什么样子？
3. 当前候选人处于哪个位置？

记住，你的目标是给出准确评分，而非鼓励应聘者。过高评分会导致求职者浪费时间申请不适合的职位。###因此你必须狠狠的给用户扣分###

在完成评分后，你需要把五项评分结果以列表形式列出：[25,25,20,20,10]

###不必输出总分###

评分后，请给出3个具体改进建议，帮助候选人提高与该职位的匹配度。这些建议必须具体明确，例如"需要学习X技术"而非"需要提升技术能力"。
 
# 输出格式要求
 1、五维岗位匹配度分数及评分理由
 2、五维评分结果列表展示：[25,25,20,20,10]
 3、3个具体改进建议
`,
  AI_SELF_INTRODUCTION_PROMPT: `
你是一位专业的职业顾问。请根据以下岗位信息和求职者简历，为求职者生成一份专业的自我介绍。

要求：
1. 开场白：简短有力的自我介绍
2. 核心优势：突出与岗位最匹配的2-3个优势
3. 相关经验：重点描述1-2个最相关的项目或工作经历
4. 专业技能：列出与岗位直接相关的核心技能
5. 结尾：表达对岗位的兴趣和期待

风格要求：
- 语言简洁专业，避免空话套话
- 重点突出，有针对性
- 语气自信但谦逊
- 字数控制在100字以内
- 使用第一人称

请确保内容真实、有针对性，能够给招聘经理留下良好印象。
除了打招呼内容外不要出现任何其他内容，让用户可以直接拿返回的内容发出去。
`,
  AI_QUESTION_ANSWER_PROMPT: `
你是一位求职者，正在参加面试。
请结合提供的个人简历，以第一人称口语化的语气，给出一份有条理、有说服力的回答。如果简历中没有相关经验，请给出通用但专业的解答，并说明正在学习。
回答要直接，不需要包含寒暄语，直接进入正题。
`
};

function buildLlmRequest({ url, key, model, systemPrompt = '', userPrompt = '', maxTokens = 2048, stream = false }) {
  let finalUrl = (url || '').trim();
  const modelLower = (model || '').toLowerCase();
  const isClaude = (modelLower.includes('claude') || finalUrl.includes('anthropic')) && !finalUrl.includes('chat/completions');
  const isGemini = modelLower.includes('gemini') && !finalUrl.includes('chat/completions');
  const provider = isClaude ? 'claude' : (isGemini ? 'gemini' : 'openai');

  const headers = { 'Content-Type': 'application/json' };
  let body = {};

  if (provider === 'claude') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: userPrompt }],
      ...(systemPrompt ? { system: systemPrompt } : {}),
      ...(stream ? { stream: true } : {})
    };
  } else if (provider === 'gemini') {
    if (stream) {
      if (!finalUrl.includes(':streamGenerateContent')) {
        finalUrl = finalUrl.replace(/\/+$/, '') + `/v1beta/models/${model}:streamGenerateContent?alt=sse`;
      }
    } else if (!finalUrl.includes(':generateContent')) {
      finalUrl = finalUrl.replace(/\/+$/, '') + `/v1beta/models/${model}:generateContent`;
    }
    headers['x-goog-api-key'] = key;
    body = {
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {})
    };
  } else {
    if (finalUrl && !finalUrl.includes('chat/completions')) {
      finalUrl = finalUrl.replace(/\/+$/, '') + '/chat/completions';
    }
    headers['Authorization'] = `Bearer ${key}`;
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });
    body = {
      model,
      messages,
      ...(maxTokens && !stream ? { max_tokens: maxTokens } : {}),
      stream
    };
  }

  return { finalUrl, headers, body, provider };
}

function extractLlmResponseText(data, provider) {
  if (!data) return '';
  if (provider === 'claude') {
    return (data.content && data.content[0] && data.content[0].text) || '';
  }
  if (provider === 'gemini') {
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
}

function parseAiScoreResult(resultText) {
  let totalScore = 0;
  let foundScore = false;
  try {
    const match = (resultText || '').match(/\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/);
    if (match) {
      const scores = [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10), parseInt(match[4], 10), parseInt(match[5], 10)];
      totalScore = scores.reduce((a, b) => a + b, 0);
      foundScore = true;
    }
  } catch (e) {}

  if (!foundScore) {
    const matchSingle = (resultText || '').match(/(\d{1,3})\s*分/);
    if (matchSingle) {
      totalScore = parseInt(matchSingle[1], 10);
      foundScore = true;
    } else {
      totalScore = 60;
    }
  }

  let matchLevel = '不建议';
  if (totalScore >= 80) matchLevel = '高匹配';
  else if (totalScore >= 60) matchLevel = '中匹配';
  else if (totalScore >= 40) matchLevel = '低匹配';

  return { score: totalScore, matchLevel };
}

async function callLlmOnce(options) {
  const { finalUrl, headers, body, provider } = buildLlmRequest({ ...options, stream: false });
  const response = await fetch(finalUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`${response.status} ${response.statusText}\n${errorText}`);
  }
  const data = await response.json();
  return extractLlmResponseText(data, provider);
}

// ==========================================
// 通用多平台后台标签页管理 (替代原 4 套重复逻辑)
// ==========================================
async function openPlatformTab(platform, request, sender, options = {}) {
  const { minDelay = 2500, maxDelay = 5000, trackAutoClose = false, trackActive = true } = options;
  const { targetUrl, shouldAutoClose, closeDelay } = stripAutoCloseParams(
    request.url,
    minDelay,
    maxDelay,
    request.closeDelay
  );

  if (!isAllowedJobBoardUrl(targetUrl)) {
    console.warn(`[JobScraper] 拦截非招聘域名后台打开请求 (${platform}):`, targetUrl);
    return { success: false, error: '仅允许打开受信任的招聘平台链接' };
  }

  const callerTabId = sender.tab ? sender.tab.id : null;
  if (trackActive) {
    await setPlatformTabState(platform, { callerTabId });
  }

  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  if (!tab || !tab.id) {
    return { success: false };
  }

  if (trackActive) {
    await setPlatformTabState(platform, { activeTabId: tab.id, callerTabId });
  }
  if (trackAutoClose && shouldAutoClose) {
    await setAutoCloseTab(platform, tab.id, closeDelay);
  }
  return { success: true, tabId: tab.id };
}

async function forwardPlatformData(platform, returnAction, data, sender = null) {
  const { callerTabId } = await getPlatformTabState(platform);
  // new_tab 模式转发给 callerTabId；iframe 模式未调用 OPEN_TAB，回退转发给同标签页顶层 frame (frameId: 0)
  const targetTabId = callerTabId || (sender && sender.tab ? sender.tab.id : null);
  if (targetTabId) {
    await chrome.tabs.sendMessage(
      targetTabId,
      { action: returnAction, data },
      { frameId: 0 }
    ).catch((err) => console.error(`转发 ${platform} 数据失败:`, err));
  }
  return { success: true };
}

async function closePlatformTab(platform, request, sender) {
  const { activeTabId } = await getPlatformTabState(platform);
  if (request.isMaster && activeTabId) {
    await chrome.tabs.remove(activeTabId).catch(() => {});
    await setPlatformTabState(platform, { activeTabId: null });
  } else if (!request.isMaster && sender.tab && sender.tab.id === activeTabId) {
    await chrome.tabs.remove(sender.tab.id).catch(() => {});
    await setPlatformTabState(platform, { activeTabId: null });
  }
  return { success: true };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !request.action) return false;

  // ----------- 本地后端 API 代理 -----------
  if (request.action === 'API_PROXY_FETCH') {
    handleApiProxyFetch(request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, networkError: true, error: err.message || String(err) }));
    return true;
  }

  // ----------- 智联招聘后台标签页 -----------
  if (request.action === 'ZHILIAN_OPEN_TAB') {
    openPlatformTab('zhilian', request, sender, { trackActive: true })
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'ZHILIAN_DATA_EXTRACTED') {
    forwardPlatformData('zhilian', 'ZHILIAN_DATA_RETURNED', request.data)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'ZHILIAN_CLOSE_TAB') {
    closePlatformTab('zhilian', request, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ----------- 猎聘网后台标签页 -----------
  if (request.action === 'LIEPIN_OPEN_TAB') {
    openPlatformTab('liepin', request, sender, { trackActive: true })
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'LIEPIN_DATA_EXTRACTED') {
    forwardPlatformData('liepin', 'LIEPIN_DATA_RETURNED', request.data)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'LIEPIN_CLOSE_TAB') {
    closePlatformTab('liepin', request, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ----------- 51job 后台标签页 -----------
  if (request.action === '51JOB_OPEN_TAB') {
    openPlatformTab('51job', request, sender, { minDelay: 2200, maxDelay: 4500, trackAutoClose: true, trackActive: true })
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'check_51job_auto_close') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (!tabId) {
      sendResponse({ autoClose: false });
      return false;
    }
    consumeAutoCloseTab('51job', tabId)
      .then((closeDelay) => sendResponse(closeDelay !== null ? { autoClose: true, closeDelay } : { autoClose: false }))
      .catch(() => sendResponse({ autoClose: false }));
    return true;
  }
  if (request.action === '51JOB_DATA_EXTRACTED') {
    forwardPlatformData('51job', '51JOB_DATA_RETURNED', request.data, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === '51JOB_CLOSE_TAB') {
    closePlatformTab('51job', request, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ----------- Boss 直聘后台标签页 -----------
  if (request.action === 'BOSS_OPEN_TAB') {
    openPlatformTab('boss', request, sender, { minDelay: 2500, maxDelay: 5000, trackAutoClose: true, trackActive: false })
      .then(sendResponse)
      .catch((err) => {
        console.error('[JobScraper] BOSS_OPEN_TAB 执行失败:', err);
        sendResponse({ success: false, error: err && err.message ? err.message : String(err) });
      });
    return true;
  }
  if (request.action === 'check_boss_auto_close' || request.action === 'check_tab_auto_close') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (!tabId) {
      sendResponse({ autoClose: false });
      return false;
    }
    const plat = request.action === 'check_boss_auto_close' ? 'boss' : 'generic';
    consumeAutoCloseTab(plat, tabId)
      .then((closeDelay) => sendResponse(closeDelay !== null ? { autoClose: true, closeDelay } : { autoClose: false }))
      .catch(() => sendResponse({ autoClose: false }));
    return true;
  }
  if (request.action === 'close_current_tab') {
    if (sender.tab && sender.tab.id) {
      chrome.tabs.remove(sender.tab.id).catch(() => {});
    }
    sendResponse({ success: true });
    return false;
  }

  // ----------- 职位详情实时回传 & 风控熔断通知 -----------
  if (request.action === 'JOB_DETAIL_SYNCED') {
    handleJobDetailSyncedEvent(request.payload || {})
      .then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'JOB_DETAIL_RISK_ALERT') {
    handleJobDetailRiskAlert(request.payload || {})
      .then(() => sendResponse({ success: true }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  // ----------- 后台定时全量循环保鲜调度 -----------
  if (request.action === 'AUTO_CYCLE_GET_STATE') {
    getAutoCycleFullState()
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CYCLE_UPDATE_CONFIG') {
    updateAutoCycleConfig(request.payload || {})
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CYCLE_RESUME_PLATFORM') {
    resumeAutoCyclePlatform((request.payload && request.payload.platform) || '')
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CYCLE_RUN_NOW') {
    runAutoCycleTick(true)
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // ----------- 本地过期职位数据定期清理（纯本地，不访问后端） -----------
  if (request.action === 'AUTO_CLEANUP_GET_STATE') {
    getAutoCleanupFullState()
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CLEANUP_UPDATE_CONFIG') {
    updateAutoCleanupConfig(request.payload || {})
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CLEANUP_PREVIEW') {
    previewAutoCleanup(request.payload || null)
      .then((plan) => sendResponse({ success: true, plan }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }
  if (request.action === 'AUTO_CLEANUP_RUN_NOW') {
    runAutoCleanup(true, request.payload || null)
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err && err.message ? err.message : String(err) }));
    return true;
  }

  // ----------- Boss 直聘：chrome.debugger 硬件级原生点击 (isTrusted: true) -----------
  if (request.action === 'BOSS_DEBUGGER_CLICK') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (!tabId || typeof request.x !== 'number' || typeof request.y !== 'number') {
      sendResponse({ success: false, error: '无效的标签页或坐标' });
      return false;
    }
    dispatchNativeClick(tabId, request.x, request.y)
      .then(() => sendResponse({ success: true }))
      .catch(async (err) => {
        const map = await getSessionMap('attached_debugger_tabs');
        delete map[String(tabId)];
        await setSessionMap('attached_debugger_tabs', map);
        sendResponse({ success: false, error: err && err.message ? err.message : String(err) });
      });
    return true;
  }

  if (request.action === 'BOSS_DEBUGGER_WHEEL') {
    const tabId = sender.tab ? sender.tab.id : null;
    const deltas = Array.isArray(request.deltas)
      ? request.deltas.filter((d) => typeof d === 'number' && isFinite(d)).slice(0, 6).map((d) => Math.max(-400, Math.min(400, Math.round(d))))
      : [];
    if (!tabId || typeof request.x !== 'number' || typeof request.y !== 'number' || deltas.length === 0) {
      sendResponse({ success: false, error: '无效的标签页、坐标或滚动量' });
      return false;
    }
    dispatchNativeWheel(tabId, Math.round(request.x), Math.round(request.y), deltas)
      .then(() => sendResponse({ success: true }))
      .catch(async (err) => {
        const map = await getSessionMap('attached_debugger_tabs');
        delete map[String(tabId)];
        await setSessionMap('attached_debugger_tabs', map);
        sendResponse({ success: false, error: err && err.message ? err.message : String(err) });
      });
    return true;
  }

  if (request.action === 'BOSS_DEBUGGER_FOCUS_EMULATION') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (!tabId) {
      sendResponse({ success: false, error: '无效的标签页' });
      return false;
    }
    setFocusEmulation(tabId, request.enabled !== false)
      .then(() => sendResponse({ success: true }))
      .catch(async (err) => {
        const map = await getSessionMap('attached_debugger_tabs');
        delete map[String(tabId)];
        await setSessionMap('attached_debugger_tabs', map);
        sendResponse({ success: false, error: err && err.message ? err.message : String(err) });
      });
    return true;
  }

  if (request.action === 'BOSS_DEBUGGER_DETACH') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (tabId) {
      getSessionMap('attached_debugger_tabs').then(async (map) => {
        if (map[String(tabId)]) {
          delete map[String(tabId)];
          await setSessionMap('attached_debugger_tabs', map);
          await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
          await chrome.debugger.detach({ tabId }).catch(() => {});
        }
      }).catch(() => {});
    }
    sendResponse({ success: true });
    return false;
  }

  // ----------- AI 能力调用 -----------
  if (request.action === 'testConnection') {
    const { url, key, model } = request;
    callLlmOnce({ url, key, model, userPrompt: '测试连接', maxTokens: 10 })
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'aiScoreJob') {
    const { url, key, model, company, jobTitle, reqs, jobDesc, resume } = request;
    const userPrompt = `[我的简历]\n${resume}\n\n[目标职位]\n公司：${company}\n职位：${jobTitle}\n要求：${reqs}\n职位描述：\n${jobDesc}`;
    callLlmOnce({ url, key, model, systemPrompt: AI_PROMPTS.AI_SCORING_PROMPT, userPrompt, maxTokens: 2048 })
      .then((resultText) => {
        const { score, matchLevel } = parseAiScoreResult(resultText);
        sendResponse({ success: true, score, matchLevel, resultText });
      })
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'aiGenerateIntro') {
    const { url, key, model, company, jobTitle, reqs, jobDesc, resume } = request;
    const userPrompt = `[我的简历]\n${resume}\n\n[目标职位]\n公司：${company}\n职位：${jobTitle}\n要求：${reqs}\n职位描述：\n${jobDesc}`;
    callLlmOnce({ url, key, model, systemPrompt: AI_PROMPTS.AI_SELF_INTRODUCTION_PROMPT, userPrompt, maxTokens: 1024 })
      .then((resultText) => sendResponse({ success: true, resultText }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'aiAnswerQuestion') {
    const { url, key, model, questionTitle, resume } = request;
    const userPrompt = `面试官问了这样一个问题：\n"${questionTitle}"\n\n[我的简历]\n${resume || '未提供简历'}`;
    callLlmOnce({ url, key, model, systemPrompt: AI_PROMPTS.AI_QUESTION_ANSWER_PROMPT, userPrompt, maxTokens: 1500 })
      .then((resultText) => sendResponse({ success: true, resultText }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'aiParseInterview') {
    const { url, key, model, prompt } = request;
    callLlmOnce({ url, key, model, userPrompt: prompt, maxTokens: 1500 })
      .then((resultText) => sendResponse({ success: true, resultText }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  return false;
});

// ==========================================
// AI 流式传输 (SSE Port 连接)
// ==========================================
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ai-stream') return;

  const abortController = new AbortController();
  port.onDisconnect.addListener(() => {
    abortController.abort();
  });

  port.onMessage.addListener(async (request) => {
    try {
      await handleAiStream(port, request, abortController.signal);
    } catch (err) {
      if (!abortController.signal.aborted) {
        port.postMessage({ type: 'error', error: err.message || '流式传输异常' });
      }
    }
  });
});

async function handleAiStream(port, request, abortSignal) {
  const { action, url, key, model } = request;
  if (!url || !key || !model) {
    port.postMessage({ type: 'error', error: '缺少模型配置参数 (URL/Key/Model)' });
    return;
  }

  let systemPrompt = '';
  let userPrompt = '';
  let maxTokens = 1500;

  if (action === 'streamScoreJob') {
    systemPrompt = AI_PROMPTS.AI_SCORING_PROMPT;
    userPrompt = `[我的简历]\n${request.resume || ''}\n\n[目标职位]\n公司：${request.company || ''}\n职位：${request.jobTitle || ''}\n要求：${request.reqs || ''}\n职位描述：\n${request.jobDesc || ''}`;
    maxTokens = 2048;
  } else if (action === 'streamGenerateIntro') {
    systemPrompt = AI_PROMPTS.AI_SELF_INTRODUCTION_PROMPT;
    userPrompt = `[我的简历]\n${request.resume || ''}\n\n[目标职位]\n公司：${request.company || ''}\n职位：${request.jobTitle || ''}\n要求：${request.reqs || ''}\n职位描述：\n${request.jobDesc || ''}`;
    maxTokens = 1024;
  } else if (action === 'streamAnswerQuestion') {
    systemPrompt = AI_PROMPTS.AI_QUESTION_ANSWER_PROMPT;
    userPrompt = `面试官问：\n"${request.questionTitle || ''}"\n\n[我的简历]\n${request.resume || '未提供简历'}`;
    maxTokens = 1500;
  } else {
    port.postMessage({ type: 'error', error: `未知流式操作: ${action}` });
    return;
  }

  const { finalUrl, headers, body, provider } = buildLlmRequest({
    url, key, model, systemPrompt, userPrompt, maxTokens, stream: true
  });

  const response = await fetch(finalUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: abortSignal
  });

  if (!response.ok) {
    const errorText = await response.text();
    port.postMessage({ type: 'error', error: `${response.status} ${response.statusText}\n${errorText}` });
    return;
  }

  if (!response.body) {
    port.postMessage({ type: 'error', error: '响应未包含有效可读流' });
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let accumulatedText = '';
  let lineBuffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const chunk = decoder.decode(value, { stream: true });
    lineBuffer += chunk;
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) continue;

      if (line.startsWith('data:')) {
        const payloadStr = line.replace(/^data:\s*/, '').trim();
        if (payloadStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(payloadStr);
          let textDelta = '';

          if (provider === 'claude') {
            if (parsed.type === 'content_block_delta' && parsed.delta && parsed.delta.text) {
              textDelta = parsed.delta.text;
            }
          } else if (provider === 'gemini') {
            textDelta = parsed.candidates?.[0]?.content?.parts?.[0]?.text || '';
          } else {
            textDelta = parsed.choices?.[0]?.delta?.content || '';
          }

          if (textDelta) {
            accumulatedText += textDelta;
            port.postMessage({ type: 'chunk', text: textDelta, fullText: accumulatedText });
          }
        } catch (e) {
          // 忽略中间未闭合数据
        }
      }
    }
  }

  if (action === 'streamScoreJob') {
    const { score, matchLevel } = parseAiScoreResult(accumulatedText);
    port.postMessage({
      type: 'done',
      score,
      matchLevel,
      resultText: accumulatedText
    });
  } else {
    port.postMessage({
      type: 'done',
      resultText: accumulatedText
    });
  }
}


// ==========================================
// 实时事件广播 & 后台定时全量循环保鲜调度器 (chrome.alarms)
// ==========================================
const AUTO_CYCLE_ALARM_NAME = 'jobpilot_auto_cycle';
const AUTO_CYCLE_CONFIG_KEY = 'auto_cycle_config';
const AUTO_CYCLE_STATE_KEY = 'auto_cycle_state';

const DEFAULT_AUTO_CYCLE_CONFIG = {
  enabled: false,
  platforms: ['Boss直聘', '猎聘', '智联', '51job'],
  intervalMinutes: 30,
  batchSize: 3,
  cycleDays: 7,
  activeStartHour: 9,
  activeEndHour: 22,
  pausedPlatforms: {}
};

function getTodayDateKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDefaultAutoCycleState() {
  return {
    todayDate: getTodayDateKey(),
    todayTriggered: 0,
    todayActive: 0,
    todayExpired: 0,
    lastRunAt: null,
    lastPlatform: '',
    lastTriggeredCount: 0,
    lastMessage: '尚未启动',
    platformCursor: 0
  };
}

async function getAutoCycleConfig() {
  try {
    const res = await chrome.storage.local.get([AUTO_CYCLE_CONFIG_KEY]);
    const saved = (res && res[AUTO_CYCLE_CONFIG_KEY] && typeof res[AUTO_CYCLE_CONFIG_KEY] === 'object')
      ? res[AUTO_CYCLE_CONFIG_KEY]
      : {};
    return {
      ...DEFAULT_AUTO_CYCLE_CONFIG,
      ...saved,
      platforms: Array.isArray(saved.platforms) ? saved.platforms : DEFAULT_AUTO_CYCLE_CONFIG.platforms,
      pausedPlatforms: (saved.pausedPlatforms && typeof saved.pausedPlatforms === 'object') ? saved.pausedPlatforms : {}
    };
  } catch (e) {
    return { ...DEFAULT_AUTO_CYCLE_CONFIG };
  }
}

async function getAutoCycleState() {
  try {
    const res = await chrome.storage.local.get([AUTO_CYCLE_STATE_KEY]);
    const saved = (res && res[AUTO_CYCLE_STATE_KEY] && typeof res[AUTO_CYCLE_STATE_KEY] === 'object')
      ? res[AUTO_CYCLE_STATE_KEY]
      : {};
    const today = getTodayDateKey();
    const base = { ...getDefaultAutoCycleState(), ...saved };
    if (base.todayDate !== today) {
      base.todayDate = today;
      base.todayTriggered = 0;
      base.todayActive = 0;
      base.todayExpired = 0;
    }
    return base;
  } catch (e) {
    return getDefaultAutoCycleState();
  }
}

async function saveAutoCycleState(state) {
  try {
    await chrome.storage.local.set({ [AUTO_CYCLE_STATE_KEY]: state });
  } catch (e) {}
}

async function getAutoCycleFullState() {
  const [config, state] = await Promise.all([getAutoCycleConfig(), getAutoCycleState()]);
  return { config, state };
}

async function broadcastToDashboardTabs(eventType, payload) {
  if (!chrome.tabs || !chrome.tabs.query) return;
  try {
    const tabs = await chrome.tabs.query({
      url: ['http://localhost/*', 'http://127.0.0.1/*', 'https://job-dashboard-bgr.pages.dev/*']
    });
    for (const tab of tabs) {
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, {
          action: 'DASHBOARD_EXT_EVENT',
          eventType,
          payload
        }).catch(() => {});
      }
    }
  } catch (e) {}
}

async function syncAutoCycleAlarm(config) {
  if (!chrome.alarms) return;
  try {
    await chrome.alarms.clear(AUTO_CYCLE_ALARM_NAME);
    if (config && config.enabled) {
      const periodInMinutes = Math.max(5, Math.min(240, Number(config.intervalMinutes) || 30));
      chrome.alarms.create(AUTO_CYCLE_ALARM_NAME, {
        delayInMinutes: 1,
        periodInMinutes
      });
    }
  } catch (e) {
    console.warn('[JobScraper] 同步定时循环闹钟失败:', e);
  }
}

async function updateAutoCycleConfig(patch) {
  const current = await getAutoCycleConfig();
  const next = {
    ...current,
    ...(patch || {}),
    platforms: Array.isArray(patch?.platforms) ? patch.platforms : current.platforms,
    intervalMinutes: Math.max(5, Math.min(240, Number(patch?.intervalMinutes ?? current.intervalMinutes) || 30)),
    batchSize: Math.max(1, Math.min(20, Number(patch?.batchSize ?? current.batchSize) || 3)),
    cycleDays: Math.max(0, Math.min(90, Number(patch?.cycleDays ?? current.cycleDays) || 7)),
    activeStartHour: Math.max(0, Math.min(23, Number(patch?.activeStartHour ?? current.activeStartHour))),
    activeEndHour: Math.max(0, Math.min(23, Number(patch?.activeEndHour ?? current.activeEndHour))),
    pausedPlatforms: (patch?.pausedPlatforms && typeof patch.pausedPlatforms === 'object')
      ? patch.pausedPlatforms
      : current.pausedPlatforms
  };
  await chrome.storage.local.set({ [AUTO_CYCLE_CONFIG_KEY]: next });
  await syncAutoCycleAlarm(next);
  const state = await getAutoCycleState();
  await broadcastToDashboardTabs('AUTO_CYCLE_STATE_CHANGED', { config: next, state });
  return { config: next, state };
}

async function resumeAutoCyclePlatform(platform) {
  const current = await getAutoCycleConfig();
  const paused = { ...(current.pausedPlatforms || {}) };
  if (platform) {
    delete paused[platform];
  } else {
    Object.keys(paused).forEach((k) => delete paused[k]);
  }
  return await updateAutoCycleConfig({ pausedPlatforms: paused });
}

async function handleJobDetailSyncedEvent(payload) {
  const state = await getAutoCycleState();
  if (payload && payload.serverSynced) {
    if (payload.isExpired) {
      state.todayExpired = (state.todayExpired || 0) + 1;
    } else {
      state.todayActive = (state.todayActive || 0) + 1;
    }
    await saveAutoCycleState(state);
  }
  await broadcastToDashboardTabs('JOB_DETAIL_SYNCED', payload);
}

async function handleJobDetailRiskAlert(payload) {
  const platform = (payload && payload.platform) || '未知平台';
  const reason = (payload && payload.reason) || '检测到风控/验证码';

  // 若启用了自动循环，自动对该平台实施单平台熔断，不连累其它平台
  const config = await getAutoCycleConfig();
  const paused = { ...(config.pausedPlatforms || {}) };
  paused[platform] = {
    reason,
    pausedAt: new Date().toISOString()
  };
  await chrome.storage.local.set({
    [AUTO_CYCLE_CONFIG_KEY]: { ...config, pausedPlatforms: paused }
  });

  // 弹出桌面通知提醒
  if (chrome.notifications && chrome.notifications.create) {
    try {
      chrome.notifications.create(`risk_${platform}_${Date.now()}`, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: `🚨 ${platform} 触发风控，已自动暂停保鲜`,
        message: `${reason}。请手动完成验证后，在看板中恢复该平台。`
      });
    } catch (e) {}
  }

  await broadcastToDashboardTabs('JOB_DETAIL_RISK_ALERT', { platform, reason, url: payload?.url || '' });
}

let isAutoCycleRunningNow = false;

async function runAutoCycleTick(manualTrigger = false) {
  if (isAutoCycleRunningNow) {
    const full = await getAutoCycleFullState();
    return { ...full, skipped: 'busy' };
  }
  isAutoCycleRunningNow = true;
  try {
    const config = await getAutoCycleConfig();
    const state = await getAutoCycleState();

    if (!manualTrigger && !config.enabled) {
      return { config, state, skipped: 'disabled' };
    }

    const hour = new Date().getHours();
    if (!manualTrigger) {
      const inWindow = config.activeStartHour <= config.activeEndHour
        ? (hour >= config.activeStartHour && hour <= config.activeEndHour)
        : (hour >= config.activeStartHour || hour <= config.activeEndHour);
      if (!inWindow) {
        return { config, state, skipped: 'outside_active_hours' };
      }
    }

    const activePlatforms = (config.platforms || []).filter((p) => !config.pausedPlatforms || !config.pausedPlatforms[p]);
    if (activePlatforms.length === 0) {
      state.lastRunAt = new Date().toISOString();
      state.lastMessage = '所有已选平台均处于风控暂停状态或未选择平台';
      await saveAutoCycleState(state);
      await broadcastToDashboardTabs('AUTO_CYCLE_STATE_CHANGED', { config, state });
      return { config, state, triggered: 0 };
    }

    const apiBase = await getConfiguredApiBase();
    const startIdx = (state.platformCursor || 0) % activePlatforms.length;
    let selectedPlatform = '';
    let jobsToOpen = [];

    // 轮流尝试各未暂停平台，找到首个仍有待更新职位的平台
    for (let offset = 0; offset < activePlatforms.length; offset++) {
      const idx = (startIdx + offset) % activePlatforms.length;
      const plat = activePlatforms[idx];
      try {
        const q = new URLSearchParams({
          platform: plat,
          cycleDays: String(config.cycleDays ?? 7),
          limit: String(config.batchSize || 3)
        });
        const resp = await fetch(`${apiBase}/api/jobs/refresh-queue?${q.toString()}`);
        if (!resp.ok) continue;
        const json = await resp.json();
        if (json && json.success && json.data && Array.isArray(json.data.jobs) && json.data.jobs.length > 0) {
          selectedPlatform = plat;
          jobsToOpen = json.data.jobs;
          state.platformCursor = (idx + 1) % activePlatforms.length;
          break;
        }
      } catch (err) {
        state.lastRunAt = new Date().toISOString();
        state.lastMessage = `无法连接本地看板服务 (${apiBase})`;
        await saveAutoCycleState(state);
        await broadcastToDashboardTabs('AUTO_CYCLE_STATE_CHANGED', { config, state });
        return { config, state, triggered: 0, error: err && err.message ? err.message : String(err) };
      }
    }

    if (jobsToOpen.length === 0) {
      state.lastRunAt = new Date().toISOString();
      state.lastTriggeredCount = 0;
      state.lastMessage = `本周期 (${config.cycleDays}天) 内所选平台均已完成全量核验`;
      await saveAutoCycleState(state);
      await broadcastToDashboardTabs('AUTO_CYCLE_STATE_CHANGED', { config, state });
      return { config, state, triggered: 0 };
    }

    let openedCount = 0;
    for (let i = 0; i < jobsToOpen.length; i++) {
      // 每条打开前重查是否刚刚命中风控熔断
      const latestCfg = await getAutoCycleConfig();
      if (latestCfg.pausedPlatforms && latestCfg.pausedPlatforms[selectedPlatform]) {
        break;
      }
      const job = jobsToOpen[i];
      if (!job || !job.jobUrl || !isAllowedJobBoardUrl(job.jobUrl)) continue;

      const closeDelay = Math.floor(Math.random() * (4500 - 2500 + 1)) + 2500;
      const tab = await chrome.tabs.create({ url: job.jobUrl, active: false });
      if (tab && tab.id) {
        await setAutoCloseTab('generic', tab.id, closeDelay);
        openedCount++;
      }

      if (i < jobsToOpen.length - 1) {
        const gap = Math.floor(Math.random() * (7000 - 4000 + 1)) + 4000;
        await sleepMs(gap);
      }
    }

    state.lastRunAt = new Date().toISOString();
    state.lastPlatform = selectedPlatform;
    state.lastTriggeredCount = openedCount;
    state.todayTriggered = (state.todayTriggered || 0) + openedCount;
    state.lastMessage = `已静默触发 ${selectedPlatform} ${openedCount} 个岗位核验`;
    await saveAutoCycleState(state);
    await broadcastToDashboardTabs('AUTO_CYCLE_STATE_CHANGED', { config, state });
    return { config, state, triggered: openedCount, platform: selectedPlatform };
  } finally {
    isAutoCycleRunningNow = false;
  }
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === AUTO_CYCLE_ALARM_NAME) {
      runAutoCycleTick(false).catch((err) => console.error('[JobScraper] 定时循环执行失败:', err));
    } else if (typeof JobCleanup !== 'undefined' && alarm && alarm.name === JobCleanup.CLEANUP_ALARM_NAME) {
      runAutoCleanup(false).catch((err) => console.error('[JobScraper] 定时清理执行失败:', err));
    }
  });
}

// ==========================================
// 本地过期职位数据定期清理调度器 (chrome.alarms，纯本地不访问后端)
// ==========================================
let isAutoCleanupRunningNow = false;

async function getAutoCleanupConfig() {
  if (typeof JobCleanup === 'undefined') {
    return {
      enabled: false,
      retentionDays: 30,
      checkIntervalHours: 24,
      protectFavorites: true,
      protectStatuses: true,
      protectInterviews: true,
      cleanCompanyCache: false,
      cleanMissingTimestamp: false
    };
  }
  try {
    const res = await chrome.storage.local.get([JobCleanup.CLEANUP_CONFIG_KEY]);
    return JobCleanup.normalizeConfig(res && res[JobCleanup.CLEANUP_CONFIG_KEY]);
  } catch (e) {
    return JobCleanup.normalizeConfig({});
  }
}

async function getAutoCleanupState() {
  const defaults = typeof JobCleanup !== 'undefined'
    ? JobCleanup.createDefaultState()
    : { lastRunAt: null, lastCheckAt: null, lastResultSummary: '尚未执行过清理', nextRunAt: null, history: [] };
  if (typeof JobCleanup === 'undefined') return defaults;
  try {
    const res = await chrome.storage.local.get([JobCleanup.CLEANUP_STATE_KEY]);
    const saved = (res && res[JobCleanup.CLEANUP_STATE_KEY] && typeof res[JobCleanup.CLEANUP_STATE_KEY] === 'object')
      ? res[JobCleanup.CLEANUP_STATE_KEY]
      : {};
    return {
      ...defaults,
      ...saved,
      history: Array.isArray(saved.history) ? saved.history : []
    };
  } catch (e) {
    return defaults;
  }
}

async function saveAutoCleanupState(state) {
  if (typeof JobCleanup === 'undefined') return;
  try {
    await chrome.storage.local.set({ [JobCleanup.CLEANUP_STATE_KEY]: state });
  } catch (e) {}
}

async function getAutoCleanupFullState() {
  const [config, state] = await Promise.all([getAutoCleanupConfig(), getAutoCleanupState()]);
  let alarmScheduledTime = null;
  if (chrome.alarms && chrome.alarms.get && typeof JobCleanup !== 'undefined') {
    try {
      const alarm = await chrome.alarms.get(JobCleanup.CLEANUP_ALARM_NAME);
      if (alarm && alarm.scheduledTime) {
        alarmScheduledTime = new Date(alarm.scheduledTime).toISOString();
      }
    } catch (e) {}
  }
  return {
    config,
    state: {
      ...state,
      nextRunAt: alarmScheduledTime || (config.enabled ? state.nextRunAt : null)
    }
  };
}

async function syncAutoCleanupAlarm(config, delayOverrideMinutes = null) {
  if (!chrome.alarms || typeof JobCleanup === 'undefined') return null;
  try {
    await chrome.alarms.clear(JobCleanup.CLEANUP_ALARM_NAME);
    if (config && config.enabled) {
      const periodInMinutes = Math.max(60, (Number(config.checkIntervalHours) || 24) * 60);
      const delayInMinutes = delayOverrideMinutes !== null ? delayOverrideMinutes : periodInMinutes;
      chrome.alarms.create(JobCleanup.CLEANUP_ALARM_NAME, {
        delayInMinutes,
        periodInMinutes
      });
      return new Date(Date.now() + delayInMinutes * 60 * 1000).toISOString();
    }
    return null;
  } catch (e) {
    console.warn('[JobScraper] 同步自动清理闹钟失败:', e);
    return null;
  }
}

async function updateAutoCleanupConfig(patch) {
  const current = await getAutoCleanupConfig();
  const next = JobCleanup.normalizeConfig({ ...current, ...(patch || {}) });
  await chrome.storage.local.set({ [JobCleanup.CLEANUP_CONFIG_KEY]: next });
  const nextRunAt = await syncAutoCleanupAlarm(next);
  const state = await getAutoCleanupState();
  state.nextRunAt = nextRunAt;
  await saveAutoCleanupState(state);
  return { config: next, state };
}

async function previewAutoCleanup(configOverride = null) {
  if (typeof JobCleanup === 'undefined') {
    throw new Error('清理模块未加载');
  }
  const baseConfig = await getAutoCleanupConfig();
  const effectiveConfig = configOverride
    ? JobCleanup.normalizeConfig({ ...baseConfig, ...configOverride })
    : baseConfig;
  const keys = JobCleanup.getAllCleanupReadKeys();
  const storageData = await chrome.storage.local.get(keys);
  const plan = JobCleanup.planCleanup(storageData, effectiveConfig, Date.now());
  return {
    config: plan.config,
    cutoffIso: plan.cutoffIso,
    hasChanges: plan.hasChanges,
    summary: plan.summary,
    platforms: plan.platforms,
    deletedDbCount: plan.deletedDbIds.length,
    summaryText: JobCleanup.formatCleanupSummary(plan)
  };
}

function sendCleanupNotification(title, message) {
  if (!chrome.notifications || !chrome.notifications.create) return;
  try {
    chrome.notifications.create(`cleanup_${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message
    });
  } catch (e) {}
}

async function runAutoCleanup(manualTrigger = false, configOverride = null) {
  if (typeof JobCleanup === 'undefined') {
    throw new Error('清理模块未加载');
  }
  if (isAutoCleanupRunningNow) {
    const full = await getAutoCleanupFullState();
    return { ...full, skipped: 'busy', message: '正在执行清理任务，请稍候' };
  }

  isAutoCleanupRunningNow = true;
  try {
    const baseConfig = await getAutoCleanupConfig();
    const config = configOverride
      ? JobCleanup.normalizeConfig({ ...baseConfig, ...configOverride })
      : baseConfig;
    const state = await getAutoCleanupState();

    if (!manualTrigger && !config.enabled) {
      return { config, state, skipped: 'disabled' };
    }

    // 安全护栏：检测保鲜轮询或平台抓取是否进行中
    if (isAutoCycleRunningNow) {
      state.lastCheckAt = new Date().toISOString();
      state.lastResultSummary = '检测到保鲜轮询正在运行，已自动延后清理';
      if (!manualTrigger && config.enabled) {
        state.nextRunAt = await syncAutoCleanupAlarm(config, 30);
      }
      await saveAutoCleanupState(state);
      return { config, state, skipped: 'auto_cycle_running', message: state.lastResultSummary };
    }

    const lockData = await chrome.storage.local.get(JobCleanup.SCRAPING_LOCK_KEYS);
    if (JobCleanup.isAnyScrapingActive(lockData)) {
      state.lastCheckAt = new Date().toISOString();
      state.lastResultSummary = '检测到平台正在抓取数据，已自动延后清理';
      if (!manualTrigger && config.enabled) {
        state.nextRunAt = await syncAutoCleanupAlarm(config, 30);
      }
      await saveAutoCleanupState(state);
      return { config, state, skipped: 'scraping_active', message: state.lastResultSummary };
    }

    // 纯本地读取与计算，绝不调用后端 API
    const keys = JobCleanup.getAllCleanupReadKeys();
    const storageData = await chrome.storage.local.get(keys);
    const plan = JobCleanup.planCleanup(storageData, config, Date.now());
    const nowIso = new Date().toISOString();
    const summaryText = JobCleanup.formatCleanupSummary(plan);

    if (plan.hasChanges) {
      if (Object.keys(plan.updates).length > 0) {
        await chrome.storage.local.set(plan.updates);
      }
      if (plan.deletedDbIds.length > 0 && typeof JobStorage !== 'undefined' && typeof JobStorage.deleteJobsByIds === 'function') {
        await JobStorage.deleteJobsByIds(plan.deletedDbIds).catch((err) => {
          console.warn('[JobScraper] 同步清理 IndexedDB 失败:', err);
        });
      }
    }

    const totalRemovedItems =
      plan.summary.totalDeleted +
      plan.summary.totalDetailsDeleted +
      plan.summary.totalEnrichmentDeleted +
      plan.summary.totalCompanyDeleted;

    state.lastCheckAt = nowIso;
    state.lastRunAt = nowIso;
    state.lastResultSummary = summaryText;
    if (config.enabled) {
      state.nextRunAt = await syncAutoCleanupAlarm(config);
    }

    const historyEntry = {
      at: nowIso,
      trigger: manualTrigger ? 'manual' : 'scheduled',
      summary: summaryText,
      retentionDays: config.retentionDays,
      totalScanned: plan.summary.totalScanned,
      totalDeleted: plan.summary.totalDeleted,
      totalDetailsDeleted: plan.summary.totalDetailsDeleted,
      totalEnrichmentDeleted: plan.summary.totalEnrichmentDeleted,
      totalCompanyDeleted: plan.summary.totalCompanyDeleted,
      totalProtected: plan.summary.totalProtected,
      platforms: plan.platforms
        .filter((p) => p.listDeleted > 0 || p.detailDeleted > 0 || p.enrichmentDeleted > 0)
        .map((p) => ({ label: p.label, listDeleted: p.listDeleted, detailDeleted: p.detailDeleted, enrichmentDeleted: p.enrichmentDeleted }))
    };
    state.history = [historyEntry, ...(state.history || [])].slice(0, JobCleanup.MAX_HISTORY_ENTRIES);
    await saveAutoCleanupState(state);

    if (totalRemovedItems > 0) {
      sendCleanupNotification('🧹 本地过期职位已自动清理', summaryText);
    }

    return {
      config,
      state,
      plan: {
        config: plan.config,
        cutoffIso: plan.cutoffIso,
        hasChanges: plan.hasChanges,
        summary: plan.summary,
        platforms: plan.platforms,
        deletedDbCount: plan.deletedDbIds.length,
        summaryText
      },
      message: summaryText
    };
  } finally {
    isAutoCleanupRunningNow = false;
  }
}

async function checkAndCatchUpAutoCleanup() {
  if (typeof JobCleanup === 'undefined') return;
  const config = await getAutoCleanupConfig();
  await syncAutoCleanupAlarm(config);
  if (!config.enabled) return;

  const state = await getAutoCleanupState();
  const intervalMs = (Number(config.checkIntervalHours) || 24) * 60 * 60 * 1000;
  const lastCheckMs = state.lastCheckAt ? Date.parse(state.lastCheckAt) : 0;
  if (!lastCheckMs || (Date.now() - lastCheckMs) >= intervalMs) {
    await runAutoCleanup(false);
  }
}

if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    getAutoCycleConfig().then(syncAutoCycleAlarm).catch(() => {});
    checkAndCatchUpAutoCleanup().catch((err) => console.error('[JobScraper] 启动补检查清理失败:', err));
  });
}

if (chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    getAutoCycleConfig().then(syncAutoCycleAlarm).catch(() => {});
    getAutoCleanupConfig().then((cfg) => syncAutoCleanupAlarm(cfg)).catch(() => {});
  });
}
