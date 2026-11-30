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
  const key = `${platform}_auto_close_tabs`;
  const map = await getSessionMap(key);
  map[String(tabId)] = delayMs;
  await setSessionMap(key, map);
}

async function consumeAutoCloseTab(platform, tabId) {
  const key = `${platform}_auto_close_tabs`;
  const map = await getSessionMap(key);
  const k = String(tabId);
  if (Object.prototype.hasOwnProperty.call(map, k)) {
    const delay = map[k];
    delete map[k];
    await setSessionMap(key, map);
    return delay;
  }
  return null;
}

async function deleteTabFromSessionMaps(tabId) {
  const k = String(tabId);
  for (const key of ['boss_auto_close_tabs', '51job_auto_close_tabs', 'attached_debugger_tabs']) {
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
  map[String(tabId)] = { lastX: 260, lastY: 240 };
  await setSessionMap('attached_debugger_tabs', map);
  return true;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function dispatchNativeClick(tabId, targetX, targetY) {
  await ensureDebuggerAttached(tabId);
  const map = await getSessionMap('attached_debugger_tabs');
  const state = map[String(tabId)] || { lastX: 260, lastY: 240 };
  const startX = state.lastX;
  const startY = state.lastY;

  // 分步模拟自然鼠标移动轨迹 (isTrusted: true)
  const steps = 4;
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

  map[String(tabId)] = { lastX: targetX, lastY: targetY };
  await setSessionMap('attached_debugger_tabs', map);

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

async function forwardPlatformData(platform, returnAction, data) {
  const { callerTabId } = await getPlatformTabState(platform);
  if (callerTabId) {
    await chrome.tabs.sendMessage(callerTabId, {
      action: returnAction,
      data
    }).catch((err) => console.error(`转发 ${platform} 数据失败:`, err));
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
    forwardPlatformData('51job', '51JOB_DATA_RETURNED', request.data)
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
      .catch(() => sendResponse({ success: false }));
    return true;
  }
  if (request.action === 'check_boss_auto_close') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (!tabId) {
      sendResponse({ autoClose: false });
      return false;
    }
    consumeAutoCloseTab('boss', tabId)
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

  if (request.action === 'BOSS_DEBUGGER_DETACH') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (tabId) {
      getSessionMap('attached_debugger_tabs').then(async (map) => {
        if (map[String(tabId)]) {
          delete map[String(tabId)];
          await setSessionMap('attached_debugger_tabs', map);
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
