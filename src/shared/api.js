/*
 * GLM API client helpers (translation + ASR), retry logic, prompts and parsing.
 * Pure enough to mock fetch in unit tests; runs in the MV3 service worker.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.API_BASE ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.cleanTranslation ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  class GlmApiError extends Error {
    constructor(code, message, extra) {
      super(message || code);
      this.name = 'GlmApiError';
      this.code = code || 'api_error';
      this.status = extra && extra.status != null ? extra.status : 0;
      this.retryable = !!(extra && extra.retryable);
      this.detail = extra && extra.detail ? extra.detail : '';
      // 429 细分：'model_busy'（模型限流/繁忙，可换模型重试）| 'quota'（账户额度不足，换模型无效）
      this.rateLimitKind = extra && extra.rateLimitKind ? extra.rateLimitKind : '';
      // 该错误是“这个模型不可用”（404/模型不存在）：换下一个模型可能解决
      this.modelUnavailable = !!(extra && extra.modelUnavailable);
      // 智谱内容安全拦截（HTTP 400）：可改用无上下文最小提示单独重试当前句一次
      this.contentSafety = !!(extra && extra.contentSafety);
      // 回退链失败时已尝试过的模型列表
      this.triedModels = extra && Array.isArray(extra.triedModels) ? extra.triedModels.slice() : [];
    }
  }

  // 429 且 body 指向账户额度/余额（与“模型繁忙”不同，重试或换模型都无效）
  function isQuotaErrorBody(detail, errorCode) {
    const text = String(detail || '');
    return /余额不足|额度|欠费|余额|quota|insufficient|balance|billing|arrears/i.test(text) ||
      String(errorCode || '') === '1113';
  }

  // 智谱内容安全 400：与限流（429）、额度不足、模型不可用和其他参数 400 区分开。
  function isContentSafetyErrorBody(detail, errorCode) {
    const text = String(detail || '');
    if (String(errorCode || '') === '1301') return true;
    return /不安全或敏感内容|敏感内容|内容安全|违规内容|content[ _-]?safety|content[ _-]?moderation|sensitive content|unsafe content|inappropriate content/i.test(text);
  }

  function isContentSafetyError(err) {
    return !!(err && (err.code === 'content_safety' || err.contentSafety));
  }

  // 400/404 body 中指向“该模型不存在/无权限”的特征：换下一个免费模型可能解决
  function isModelUnavailableBody(detail) {
    return /模型不存在|无权限使用该模型|model (does not exist|not (?:found|exist|available))|does not exist|unknown model/i.test(String(detail || ''));
  }

  function authError(message) {
    return new GlmApiError('auth', message || 'GLM API Key 未填写或无效（401），请在扩展 popup 中填写/检查 Key', { retryable: false, status: 401 });
  }

  function cancelledError(message) {
    return new GlmApiError('cancelled', message || '请求已取消', { retryable: false });
  }

  function isAbortError(err) {
    return !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  function linkAbort(source, target) {
    if (!source || !target) return function () {};
    if (source.aborted) {
      try { target.abort(); } catch (e) {}
      return function () {};
    }
    const onAbort = function () {
      try { target.abort(); } catch (e) {}
    };
    try {
      source.addEventListener('abort', onAbort, { once: true });
      return function () {
        try { source.removeEventListener('abort', onAbort); } catch (e) {}
      };
    } catch (e) {
      return function () {};
    }
  }

  // 博客模式翻译指令：整段忠实翻译——去掉逐句模式的「尽量简短/不超过可朗读时长」压缩倾向
  //（会导致整段翻译丢句），改为完整保留原文信息与句子切分。
  function translateSystemPromptBlog() {
    return [
      '你是一名专业的英译中口播翻译。用户给出的是一段完整的英文文本（可能包含多句话），请把它翻译成自然、口语化的中文，供语音朗读直接使用。',
      '必须遵守：',
      '1. 只输出中文译文本身，不要解释、不要总结、不要加引号、括号、markdown、编号或英文原文。',
      '2. 忠实完整翻译：不压缩、不省略、不概括、不合并原句；保持原文的句子切分与顺序，逐句对应输出。',
      '3. 人名、品牌、产品名保留英文或采用通行译名，不要硬译。',
      '4. 数字、单位、年份转成中文口语读法，例如 “1998 年”写成“一九九八年”，“3.5 million”写成“三百五十万”。',
      '5. 不添油加醋：口误或重复可以在翻译时顺带修正，但不得增删实质信息。',
      '6. 不要输出任何不可朗读的符号（括号、星号、井号、列表符号等）。',
      '7. 删除口头填充词：源文里的 um、uh、er、you know、I mean、like（作口头禅时）以及对应的“呃”“嗯”“那个”“就是说”等，一律不译不出；有语法功能的语气词（疑问“吗”、感叹“啊”等）正常保留。'
    ].join('\n');
  }

  function translateSystemPrompt() {
    return [
      '你是一名专业的英译中口播翻译。把用户给出的英文字幕翻译成自然、口语化的中文，供语音朗读直接使用。',
      '必须遵守：',
      '1. 只输出中文译文本身，不要解释、不要总结、不要加引号、括号、markdown、编号或英文原文。',
      '2. 口语化、自然、适合朗读；不要书面语腔调；在语义准确的前提下尽量简短，不超过原句可朗读时长；不要为了口语化而添加冗余语气词。',
      '3. 人名、品牌、产品名保留英文或采用通行译名，不要硬译；利用视频标题和简介统一人名、术语译法。',
      '4. 数字、单位、年份转成中文口语读法，例如 “1998 年”写成“一九九八年”，“3.5 million”写成“三百五十万”。',
      '5. 不添油加醋：不总结、不解释、不省略信息；口误或重复可以在翻译时顺带修正。',
      '6. 不要输出任何不可朗读的符号（括号、星号、井号、列表符号等）。',
      '7. 删除口头填充词：源文里的 um、uh、er、you know、I mean、like（作口头禅时）以及对应的“呃”“嗯”“那个”“就是说”等，一律不译不出；有语法功能的语气词（疑问“吗”、感叹“啊”等）正常保留。'
    ].join('\n');
  }

  // 按视频记住“内容安全拦截过”：之后该视频的翻译直接走最小提示、不携带共享标题/简介，
  // 避免被拦截句或触发审核的元数据继续污染后续句子。也用于测试级联恢复。
  function createVideoContextPolicy() {
    const minimalVideos = new Map();
    return {
      isMinimal: function (videoId) {
        return minimalVideos.has(String(videoId || 'unknown'));
      },
      markContentSafety: function (videoId) {
        const id = String(videoId || 'unknown');
        minimalVideos.delete(id);
        minimalVideos.set(id, true);
        while (minimalVideos.size > 50) {
          const first = minimalVideos.keys().next().value;
          minimalVideos.delete(first);
        }
      },
      forRequest: function (videoId, message) {
        const minimal = this.isMinimal(videoId);
        return {
          title: minimal ? '' : String((message && message.title) || ''),
          description: minimal ? '' : String((message && message.description) || ''),
          minimalPrompt: minimal
        };
      }
    };
  }

  function trimContext(title, description, maxLen) {
    const limit = maxLen != null ? maxLen : C.CONTEXT_DESC_CHARS;
    const t = U.truncate ? U.truncate(String(title || '').replace(/\s+/g, ' ').trim(), 200) : String(title || '').slice(0, 200);
    const d = U.truncate ? U.truncate(String(description || '').replace(/\s+/g, ' ').trim(), limit) : String(description || '').slice(0, limit);
    return { title: t, description: d };
  }

  function translateMinimalSystemPrompt() {
    return '你是一名专业的英译中口播翻译。把用户给出的英文字幕翻译成自然的简体中文口语，只输出中文译文本身，不要解释、总结、引号、括号、markdown 或英文原文。';
  }

  // 内容安全拦截后的隔离重试：不携带视频标题/简介、不含此前句或本次被拦截内容，
  // 只发送当前一句及其最小翻译指令，避免共享上下文让后续句子继续被拦截。
  function buildMinimalTranslationMessages(input) {
    const user = [
      '英文字幕：',
      String(input.text || '').trim(),
      '',
      '请只输出这一句的中文口语译文：'
    ].join('\n');
    return [
      { role: 'system', content: translateMinimalSystemPrompt() },
      { role: 'user', content: user }
    ];
  }

  // 同传模式翻译指令：译员式三原则（信息主体完整 / 省略修饰与填充 / 按窗口预算压缩）。
  // 预算数字由 user 消息携带（原声 N 秒 → 中文 ≈ N×3 字）。
  function translateSystemPromptSimultaneous() {
    return [
      '你是一名专业中文同声传译。用户给出的英文文本对应的原声马上就要说完，你需要立刻给出中文译文。',
      '三原则：',
      '1. 信息主体完整：不丢主干信息（谁、做了什么、关键数字与结论）。',
      '2. 省略修饰：填充词、重复、客套、次要从句一律舍弃；用最紧凑的中文表达同样的事实。',
      '3. 严格按预算控制长度：用户会给出原声时长预算，译文宁可概括，也绝不能超长——超长意味着下一句还没说完你这句还在说。',
      '4. 只输出中文译文本身；不要解释、引号、markdown、编号或英文原文。',
      '5. 删除口头填充词：um、uh、er、you know、I mean、like（作口头禅时）一律不译；有语法功能的语气词正常保留。',
      '6. 人名、品牌、数字沿用通行读法。'
    ].join('\n');
  }

  function buildTranslationMessages(input) {
    if (input && input.dubMode === 'simultaneous') {
      const win = Number(input.windowSec) > 0 ? Number(input.windowSec) : 8;
      const budgetChars = Math.round(win * 3);
      return [
        { role: 'system', content: translateSystemPromptSimultaneous() },
        { role: 'user', content: '原声约 ' + win + ' 秒，中文译文控制在约 ' + budgetChars + ' 字以内（宁可概括，不可超长）。英文原文：\n' + String(input.text || '').trim() }
      ];
    }
    if (input && input.blogMode) {
      // 博客模式：整段忠实翻译，无标题/简介上下文、无逐句压缩指令
      return [
        { role: 'system', content: translateSystemPromptBlog() },
        { role: 'user', content: '需要翻译的英文文本：\n' + String(input.text || '').trim() + '\n\n请只输出这段文本的中文口语译文，按原句顺序完整翻译：' }
      ];
    }
    if (input && (input.minimalPrompt || input.isolatedRetry)) {
      return buildMinimalTranslationMessages(input);
    }
    const ctx = trimContext(input.title, input.description);
    const user = [
      '视频标题：' + (ctx.title || '（未知）'),
      '视频简介（节选）：' + (ctx.description || '（无）'),
      '',
      '需要翻译的英文字幕：',
      String(input.text || '').trim(),
      '',
      '请只输出这一句的中文口语译文：'
    ].join('\n');
    return [
      { role: 'system', content: translateSystemPrompt() },
      { role: 'user', content: user }
    ];
  }

  // 推理模型（如 z1 系列）内置深度思考，不接受 thinking 关闭参数；其余默认关闭 thinking 换取低延迟。
  function modelSupportsThinkingControl(model) {
    const m = String(model || '');
    const prefixes = (C.THINKING_UNSUPPORTED_MODEL_PREFIXES || ['glm-z1']);
    for (let i = 0; i < prefixes.length; i++) {
      if (m.indexOf(prefixes[i]) === 0) return false;
    }
    return true;
  }

  function buildTranslationRequestBody(input) {
    const model = input.model || C.TRANSLATION_MODEL || 'glm-4.7-flash';
    const body = {
      model: model,
      messages: buildTranslationMessages(input),
      temperature: 0.3,
      max_tokens: input && input.blogMode ? (C.MAX_OUTPUT_TOKENS_BLOG || 768) : (C.MAX_OUTPUT_TOKENS || 384),
      stream: false
    };
    if (modelSupportsThinkingControl(model)) body.thinking = { type: 'disabled' };
    return body;
  }

  function parseTranslationResponse(json) {
    let content = '';
    try {
      const msg = json && json.choices && json.choices[0] && json.choices[0].message;
      if (msg) {
        if (typeof msg.content === 'string') content = msg.content;
        else if (Array.isArray(msg.content)) {
          content = msg.content.map(function (p) { return typeof p === 'string' ? p : (p && p.text) || ''; }).join('');
        }
      }
    } catch (e) { content = ''; }
    return U.cleanTranslation ? U.cleanTranslation(content) : String(content || '').trim();
  }

  function classifyHttpError(status, bodyText) {
    const body = String(bodyText || '').slice(0, 500);
    let detail = body;
    let upstreamErrorCode = '';
    try {
      const j = JSON.parse(bodyText);
      if (j && j.error) {
        detail = j.error.message || j.error.code || body;
        upstreamErrorCode = String(j.error.code || '');
      }
    } catch (e) { /* keep raw body */ }
    if (status === 401) {
      return new GlmApiError('auth', 'GLM API Key 无效或已过期（HTTP 401），请在扩展 popup 检查/重新保存 Key' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
    }
    if (status === 403) {
      return new GlmApiError('auth', 'GLM API 拒绝访问（HTTP 403）：Key 无权限、账户受限或欠费，请检查 Key 与账户状态' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
    }
    if (status === 404) {
      return new GlmApiError('not_found', 'GLM API 接口或模型不存在（HTTP 404），请确认扩展版本与模型配置' + (detail ? '：' + detail : ''), { status: status, retryable: false, modelUnavailable: true, detail: detail });
    }
    if (status === 400 && isContentSafetyErrorBody(detail, upstreamErrorCode)) {
      return new GlmApiError('content_safety', '智谱内容安全拦截（HTTP 400）：' + (detail || '输入或生成内容可能包含不安全或敏感内容'), { status: status, retryable: false, contentSafety: true, detail: detail });
    }
    if (status === 429) {
      if (isQuotaErrorBody(detail, upstreamErrorCode)) {
        return new GlmApiError('quota', '智谱账户额度不足或欠费（HTTP 429），与模型限流无关，请前往智谱开放平台检查余额/充值' + (detail ? '：' + detail : ''), { status: status, retryable: false, rateLimitKind: 'quota', detail: detail });
      }
      return new GlmApiError('rate_limit', '免费翻译模型当前限流/繁忙（HTTP 429：该模型访问量过大），将自动尝试下一个免费模型，请稍后重试' + (detail ? '：' + detail : ''), { status: status, retryable: true, rateLimitKind: 'model_busy', detail: detail });
    }
    if (status >= 500) {
      return new GlmApiError('server', '智谱 API 服务错误（HTTP ' + status + '），请稍后重试' + (detail ? '：' + detail : ''), { status: status, retryable: true, detail: detail });
    }
    if (isModelUnavailableBody(detail)) {
      return new GlmApiError('not_found', '该模型不存在或当前 Key 无权使用（HTTP ' + status + '），将自动尝试下一个免费模型' + (detail ? '：' + detail : ''), { status: status, retryable: false, modelUnavailable: true, detail: detail });
    }
    return new GlmApiError('api_error', '智谱 API 请求失败（HTTP ' + status + '）' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
  }

  async function fetchWithTimeout(url, options, timeoutMs, fetchImpl, externalSignal) {
    const f = fetchImpl || fetch;
    const ms = timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    let timer = null;
    let controller = null;
    let abortedExternally = !!(externalSignal && externalSignal.aborted);
    let unlink = function () {};
    const opts = Object.assign({}, options || {});
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      opts.signal = controller.signal;
      if (externalSignal) {
        const onExternalAbort = function () {
          abortedExternally = true;
          try { controller.abort(); } catch (e) {}
        };
        if (externalSignal.aborted) {
          return Promise.reject(cancelledError());
        }
        try {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          unlink = function () {
            try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (e) {}
          };
        } catch (e) {}
      }
      timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, ms);
    }
    try {
      return await f(url, opts);
    } catch (err) {
      if (abortedExternally || (externalSignal && externalSignal.aborted)) throw cancelledError();
      if (isAbortError(err)) {
        throw new GlmApiError('timeout', 'GLM 请求超时（' + Math.round(ms / 1000) + ' 秒），请检查网络/代理后重试', { retryable: true });
      }
      throw new GlmApiError('network', '网络请求失败（无法连接 open.bigmodel.cn）：' + (err && err.message ? err.message : String(err)), { retryable: true });
    } finally {
      if (timer) clearTimeout(timer);
      // 保留一次性的 externalSignal 监听：响应头到达后 body 读取阶段被取消/超时时，
      // 仍需要中止底层 fetch。监听器 once=true 且 signal 生命周期随单次请求结束。
    }
  }

  // The fetch abort timer stops once response headers arrive; a server can still stall while
  // sending the body. Guard the whole attempt so the MV3 message port always gets a response.
  // On timeout/cancel the internal abort controller is aborted so the underlying request stops.
  function withHardTimeout(promise, ms, label, abortController, externalSignal) {
    const limit = ms || C.TRANSLATE_TIMEOUT_MS || 15000;
    return new Promise(function (resolve, reject) {
      let settled = false;
      let timer = null;
      let unlink = function () {};
      function cleanup() {
        if (timer) { clearTimeout(timer); timer = null; }
        unlink();
      }
      function finishReject(err, abort) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
        if (abort && abortController) {
          try { abortController.abort(); } catch (e) {}
        }
      }
      timer = setTimeout(function () {
        finishReject(new GlmApiError('timeout', (label || 'GLM 请求') + '超时（' + Math.round(limit / 1000) + ' 秒），请检查网络/代理后重试', { retryable: true }), true);
      }, limit);
      if (externalSignal) {
        unlink = linkAbort(externalSignal, abortController);
        if (externalSignal.aborted) {
          // 先挂一个空 handler：调用方可能在参数求值阶段就同步触发取消，promise 已经 rejected，
          // 若不消费会产生 unhandledRejection。
          try { Promise.resolve(promise).catch(function () {}); } catch (e) {}
          finishReject(cancelledError(), true);
          return;
        }
        try {
          externalSignal.addEventListener('abort', function () {
            finishReject(cancelledError(), true);
          }, { once: true });
        } catch (e) {}
      }
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }, function (err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    });
  }

  async function withRetries(fn, options) {
    const opts = options || {};
    const retryCount = opts.retryCount != null ? opts.retryCount : (C.RETRY_COUNT != null ? C.RETRY_COUNT : 2);
    const baseDelay = opts.baseDelayMs != null ? opts.baseDelayMs : (C.RETRY_BASE_MS || 600);
    const sleepFn = opts.sleepFn || (U.sleep ? U.sleep : function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); });
    const signal = opts.signal || null;
    const deadlineAt = Number.isFinite(Number(opts.deadlineAt)) ? Number(opts.deadlineAt) : null;
    // 默认沿用旧行为：按 retryable 标记决定重试；调用方可传 shouldRetry 进一步收窄
    // （翻译回退链用它排除“模型限流 429”——429 不在同模型上重试，直接换下一个模型）。
    const shouldRetry = opts.shouldRetry || function (err) { return !err || err.retryable !== false; };
    let attempt = 0;
    let lastErr = null;
    while (attempt <= retryCount) {
      if (signal && signal.aborted) throw cancelledError();
      if (deadlineAt != null && Date.now() >= deadlineAt) {
        throw new GlmApiError('timeout', 'GLM 请求超时（回退链预算已用尽）', { retryable: true });
      }
      try {
        return await fn(attempt);
      } catch (err) {
        lastErr = err;
        if (signal && signal.aborted) throw cancelledError();
        if (err && err.code === 'cancelled') throw err;
        const retryable = shouldRetry(err);
        if (!retryable || attempt === retryCount) break;
        if (deadlineAt != null && Date.now() >= deadlineAt) break;
        if (typeof opts.onRetry === 'function') opts.onRetry(err, attempt + 1);
        await sleepFn(baseDelay * Math.pow(2, attempt));
        if (signal && signal.aborted) throw cancelledError();
        attempt += 1;
      }
    }
    throw lastErr || new GlmApiError('unknown', '未知错误', { retryable: false });
  }

  // ---------------------------------------------------------------------------
  // 免费文本模型回退链（PRD 5.2 / 8）：优先 glm-4.7-flash，429/5xx/超时/模型不可用时
  // 立即换下一个免费模型；一轮全部失败后短暂等待整链重试；全程只用免费模型。
  // ---------------------------------------------------------------------------
  function resolveModelChain(input) {
    if (input && Array.isArray(input.models) && input.models.length) {
      const list = input.models.map(function (m) { return String(m || '').trim(); }).filter(Boolean);
      if (list.length) return list;
    }
    if (input && input.model) return [String(input.model)];
    const chain = C.TRANSLATION_MODEL_CHAIN;
    if (Array.isArray(chain) && chain.length) return chain.map(String);
    return [C.TRANSLATION_MODEL || 'glm-4.7-flash'];
  }

  // 把上次成功的免费模型排到队首，避免同视频逐句重复撞限流
  function reorderModels(chain, preferred) {
    const list = Array.isArray(chain) ? chain.map(String) : [];
    if (!preferred || list.indexOf(preferred) <= 0) return list;
    return [preferred].concat(list.filter(function (m) { return m !== preferred; }));
  }

  function isModelBusyError(err) {
    return !!(err && err.code === 'rate_limit');
  }

  function modelChainFailureError(lastErr, triedModels) {
    const tried = (triedModels || []).slice();
    const listText = tried.join(' → ');
    if (lastErr && lastErr.code === 'rate_limit') {
      return new GlmApiError('rate_limit',
        '免费翻译模型当前全部限流/繁忙（已依次尝试 ' + listText + '，均返回 429 或持续限流），请稍后再试；本句将跳过，稍后重试或刷新可恢复',
        { status: 429, retryable: true, rateLimitKind: 'model_busy', detail: lastErr.detail || '', triedModels: tried });
    }
    const base = lastErr || new GlmApiError('unknown', '翻译失败：免费模型回退链全部尝试失败', { retryable: true });
    return new GlmApiError(base.code,
      base.message + '（已依次尝试免费模型：' + listText + '）',
      { status: base.status, retryable: base.retryable !== false, detail: base.detail || '', triedModels: tried });
  }

  // “测试 Key”遇限流/额度 429 时：认证已通过（能拿到 429 说明 Key 本身有效），
  // 提示应区分“Key 有效但免费模型繁忙”与“Key/额度问题”，并带上回退链尝试结果。
  function apiKeyTestErrorResponse(err) {
    if (!err || (err.code !== 'rate_limit' && err.code !== 'quota')) return null;
    const tried = Array.isArray(err.triedModels) ? err.triedModels.slice() : [];
    const chainText = tried.length ? '（已依次尝试免费模型 ' + tried.join(' → ') + '，均返回 429）' : '';
    if (err.code === 'rate_limit') {
      return {
        ok: false,
        keyValid: true,
        error: {
          code: 'rate_limit',
          message: 'Key 有效（认证已通过），但免费翻译模型当前限流/繁忙，请稍后再试' + (chainText || '（未取得回退链结果）'),
          status: err.status || 429,
          detail: err.detail || '',
          triedModels: tried
        }
      };
    }
    return {
      ok: false,
      keyValid: true,
      error: {
        code: 'quota',
        message: 'Key 有效（认证已通过），但智谱账户额度不足或欠费，请前往智谱开放平台检查余额/充值；这与模型限流不同，换模型或重试无效',
        status: err.status || 429,
        detail: err.detail || '',
        triedModels: []
      }
    };
  }

  async function translateText(input) {
    const rawKey = String((input && input.apiKey) || '');
    const apiKey = U.normalizeApiKey ? U.normalizeApiKey(rawKey) : rawKey.trim();
    if (!apiKey) throw authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
    const chain = resolveModelChain(input);
    const endpoint = input.endpoint || C.TRANSLATION_ENDPOINT;
    const timeoutMs = input.timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    const chainTimeoutMs = input.chainTimeoutMs != null ? input.chainTimeoutMs : (C.TRANSLATE_CHAIN_TIMEOUT_MS != null ? C.TRANSLATE_CHAIN_TIMEOUT_MS : 30000);
    const chainRetryCount = input.chainRetryCount != null ? input.chainRetryCount : (C.MODEL_CHAIN_RETRY_COUNT != null ? C.MODEL_CHAIN_RETRY_COUNT : 2);
    const chainBaseDelayMs = input.chainBaseDelayMs != null ? input.chainBaseDelayMs : (C.MODEL_CHAIN_BASE_MS != null ? C.MODEL_CHAIN_BASE_MS : 1000);
    const sleepFn = input.sleepFn || (U.sleep ? U.sleep : function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); });
    const externalSignal = input.signal || null;
    if (externalSignal && externalSignal.aborted) throw cancelledError();
    const chainController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const chainSignal = chainController ? chainController.signal : null;
    const unlinkExternal = linkAbort(externalSignal, chainController);
    const chainDeadlineAt = Date.now() + chainTimeoutMs;

    const triedModels = [];
    let lastErr = null;
    let lastAttemptedModel = '';
    let contentSafetyNotified = false;

    function notifyContentSafety(err) {
      if (contentSafetyNotified) return;
      contentSafetyNotified = true;
      if (typeof input.onContentSafety !== 'function') return;
      try { input.onContentSafety(err); } catch (e) { /* 回调失败不影响翻译结果 */ }
    }

    function notifyModelUsed(model) {
      if (typeof input.onModelUsed !== 'function') return;
      try { input.onModelUsed(model); } catch (e) { /* 诊断回调不影响结果 */ }
    }

    function contentSafetySkippedError(err, isolatedRetryFailed) {
      const detail = (err && err.detail) ? '：' + err.detail : '';
      const prefix = isolatedRetryFailed
        ? '智谱内容安全拦截（HTTP 400）：无上下文最小提示重试仍被拦截，已仅跳过当前句'
        : '智谱内容安全拦截（HTTP 400）：无上下文最小提示仍被拦截，已仅跳过当前句';
      return new GlmApiError('content_safety', prefix + detail, {
        status: (err && err.status) || 400,
        retryable: false,
        detail: (err && err.detail) || '',
        contentSafety: true
      });
    }

    async function attemptModel(model, minimalPrompt) {
      lastAttemptedModel = model;
      const useMinimal = !!(minimalPrompt || input.minimalPrompt);
      const requestBody = buildTranslationRequestBody({
        text: input.text,
        title: useMinimal ? '' : input.title,
        description: useMinimal ? '' : input.description,
        minimalPrompt: useMinimal,
        blogMode: !!input.blogMode,
        dubMode: input.dubMode,
        windowSec: input.windowSec,
        model: model
      });
      const attemptController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const unlinkExternalAttempt = linkAbort(externalSignal, attemptController);
      const unlinkChainAttempt = linkAbort(chainSignal, attemptController);
      const attemptSignal = attemptController ? attemptController.signal : externalSignal;
      try {
        return await withRetries(async function () {
          return withHardTimeout((async function () {
            const res = await fetchWithTimeout(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + apiKey
              },
              body: JSON.stringify(requestBody)
            }, timeoutMs, input.fetchImpl, attemptSignal);
            if (!res.ok) {
              let text = '';
              try { text = await res.text(); } catch (e) { text = ''; }
              throw classifyHttpError(res.status, text);
            }
            let json = null;
            try { json = await res.json(); } catch (e) {
              throw new GlmApiError('invalid_response', '智谱 API 返回格式异常', { retryable: true });
            }
            const translation = parseTranslationResponse(json);
            if (!translation) throw new GlmApiError('invalid_response', '模型返回空译文', { retryable: true });
            return translation;
          })(), timeoutMs, 'GLM 翻译请求', attemptController, externalSignal);
        }, {
          // 隔离重试严格只发 1 次请求；内容安全 400、模型限流 429、5xx/超时都不在同模型等待：
          // 前两者立即换模型或隔离重试，5xx/超时直接换下一个免费模型以保住首音延迟预算。
          retryCount: useMinimal ? 0 : input.retryCount,
          baseDelayMs: input.baseDelayMs,
          sleepFn: sleepFn,
          signal: externalSignal,
          deadlineAt: chainDeadlineAt,
          shouldRetry: function (err) {
            if (!err) return true;
            if (err.code === 'cancelled') return false;
            if (isContentSafetyError(err)) return false;
            if (isModelBusyError(err)) return false;
            if (err.code === 'server' || err.code === 'timeout') return false;
            return err.retryable !== false;
          },
          onRetry: input.onRetry
        });
      } finally {
        unlinkExternalAttempt();
        unlinkChainAttempt();
      }
    }

    async function runChain(minimalPrompt) {
      for (let pass = 0; pass <= chainRetryCount; pass++) {
        for (let i = 0; i < chain.length; i++) {
          if (externalSignal && externalSignal.aborted) throw cancelledError();
          if (Date.now() >= chainDeadlineAt) {
            throw new GlmApiError('timeout', 'GLM 翻译回退链超时（预算已用尽），请检查网络/代理后重试', { retryable: true });
          }
          const model = chain[i];
          if (triedModels.indexOf(model) < 0) triedModels.push(model);
          try {
            const result = await attemptModel(model, minimalPrompt);
            notifyModelUsed(model);
            return result;
          } catch (err) {
            lastErr = err;
            if (err && err.code === 'cancelled') throw err;
            if (isContentSafetyError(err)) throw err;            // 内容安全 400：不换模型/不整链重试
            if (isModelBusyError(err)) continue;                 // 429 模型限流 → 立即换下一个免费模型
            if (err && err.modelUnavailable) continue;           // 模型不存在/不可用 → 换下一个免费模型
            if (!err || err.retryable !== false) continue;       // 5xx/超时/网络 → 换模型
            throw err;                                           // 401/403/额度不足/其他参数错误：换模型无意义，直接报错
          }
        }
        // 一整轮全部失败：短暂等待后再整链重试（首轮模型间切换零等待不受影响）
        if (pass < chainRetryCount) {
          if (externalSignal && externalSignal.aborted) throw cancelledError();
          const remaining = chainDeadlineAt - Date.now();
          if (remaining <= 0) {
            throw new GlmApiError('timeout', 'GLM 翻译回退链超时（预算已用尽），请检查网络/代理后重试', { retryable: true });
          }
          await sleepFn(Math.min(chainBaseDelayMs * Math.pow(2, pass), remaining));
          if (externalSignal && externalSignal.aborted) throw cancelledError();
        }
      }
      throw modelChainFailureError(lastErr, triedModels);
    }

    async function translateWithContentSafetyIsolation() {
      try {
        return await runChain(!!input.minimalPrompt);
      } catch (err) {
        if (!isContentSafetyError(err)) throw err;
        notifyContentSafety(err);
        // 视频级恢复由调用方（service worker）记住并让后续句子直接走无上下文最小提示，
        // 防止被拦截句/共享标题简介继续污染下一句。当前句先隔离重试一次。
        if (input.minimalPrompt) throw contentSafetySkippedError(err, false);
        const model = lastAttemptedModel || chain[0];
        try {
          const isolatedResult = await attemptModel(model, true);
          notifyModelUsed(model);
          return isolatedResult;
        } catch (isolatedErr) {
          if (isContentSafetyError(isolatedErr)) {
            notifyContentSafety(isolatedErr);
            throw contentSafetySkippedError(isolatedErr, true);
          }
          throw isolatedErr; // 隔离重试已只发 1 次；其他错误同样仅跳过当前句，不再循环
        }
      }
    }

    // 整链预算上限：避免病态网络下无限拉长（健康路径只有 1 次请求，仍满足首句 ≤2s）。
    // 超时/取消时中止内部 AbortController，真正断开正在进行的网络请求。
    try {
      const result = await withHardTimeout(
        translateWithContentSafetyIsolation(),
        chainTimeoutMs,
        'GLM 翻译回退链',
        chainController,
        externalSignal
      );
      return result;
    } finally {
      unlinkExternal();
    }
  }

  function base64ToUint8Array(base64) {
    const s = String(base64 || '').replace(/^data:[^,]*,/, '');
    if (typeof atob === 'function') {
      const bin = atob(s);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(s, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('无法解码 base64');
  }

  function uint8ArrayToBase64(bytes) {
    if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
      return Buffer.from(bytes).toString('base64');
    }
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function transcribeAudio(input) {
    const rawKey = String((input && input.apiKey) || '');
    const apiKey = U.normalizeApiKey ? U.normalizeApiKey(rawKey) : rawKey.trim();
    if (!apiKey) throw authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
    const endpoint = input.endpoint || C.ASR_ENDPOINT;
    const model = input.model || C.ASR_MODEL || 'glm-asr-2512';
    const bytes = input.bytes || base64ToUint8Array(input.wavBase64 || '');
    if (!bytes || !bytes.length) throw new GlmApiError('invalid_audio', '音频分块为空', { retryable: false });
    if (bytes.length > (C.ASR ? C.ASR.MAX_WAV_BYTES : 25 * 1024 * 1024)) {
      throw new GlmApiError('audio_too_large', '音频分块超过 25MB 限制', { retryable: false });
    }
    const form = new FormData();
    const blob = new Blob([bytes], { type: 'audio/wav' });
    form.append('file', blob, input.filename || 'chunk.wav');
    form.append('model', model);
    form.append('stream', 'false');
    if (input.prompt) form.append('prompt', String(input.prompt).slice(0, 8000));

    const timeoutMs = input.timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    const externalSignal = input.signal || null;
    if (externalSignal && externalSignal.aborted) throw cancelledError();
    return withRetries(async function () {
      const attemptController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const unlink = linkAbort(externalSignal, attemptController);
      const attemptSignal = attemptController ? attemptController.signal : externalSignal;
      try {
        return await withHardTimeout((async function () {
          const res = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + apiKey
            },
            body: form
          }, timeoutMs, input.fetchImpl, attemptSignal);
          if (!res.ok) {
            let text = '';
            try { text = await res.text(); } catch (e) { text = ''; }
            throw classifyHttpError(res.status, text);
          }
          let json = null;
          try { json = await res.json(); } catch (e) {
            throw new GlmApiError('invalid_response', 'ASR 返回格式异常', { retryable: true });
          }
          const text = U.normalizeWhitespace ? U.normalizeWhitespace(json && json.text || '') : String(json && json.text || '').trim();
          if (!text) throw new GlmApiError('empty_transcript', 'ASR 返回空文本', { retryable: true });
          return text;
        })(), timeoutMs, 'GLM ASR 请求', attemptController, externalSignal);
      } finally {
        unlink();
      }
    }, {
      retryCount: input.retryCount,
      baseDelayMs: input.baseDelayMs,
      sleepFn: input.sleepFn,
      onRetry: input.onRetry,
      signal: externalSignal,
      shouldRetry: function (err) {
        if (err && err.code === 'cancelled') return false;
        return !err || err.retryable !== false;
      }
    });
  }

  const CACHE_KEY_VERSION = 'v3'; // v3: 翻译指令加去填充词规则（2027-01-01）

  function buildCacheKey(videoId, sourceText, options) {
    const opts = options || {};
    const normalized = U.normalizeWhitespace ? U.normalizeWhitespace(sourceText) : String(sourceText || '').trim();
    const h = U.hashString ? U.hashString(normalized) : String(normalized.length);
    const version = opts.version || CACHE_KEY_VERSION;
    const model = opts.model || C.TRANSLATION_MODEL || 'glm-4.7-flash';
    const chain = Array.isArray(opts.models) ? opts.models.join(',') : '';
    const kind = opts.kind || 'translate';
    // 缓存键包含版本/模型链/请求类型/上下文摘要，避免模型或提示词变更后读到旧译文。
    const promptSig = U.hashString ? U.hashString(JSON.stringify({
      kind: kind,
      model: model,
      chain: chain,
      title: opts.title || '',
      description: opts.description || '',
      minimal: !!opts.minimalPrompt,
      blog: !!opts.blogMode,
      dub: opts.dubMode || 'sentence',
      win: opts.windowSec || '',
      promptVer: opts.promptVer || 1
    })) : '';
    return [version, String(videoId || 'unknown'), kind, h, promptSig].join('::');
  }

  const api = {
    GlmApiError: GlmApiError,
    authError: authError,
    cancelledError: cancelledError,
    CACHE_KEY_VERSION: CACHE_KEY_VERSION,
    translateSystemPrompt: translateSystemPrompt,
    translateSystemPromptSimultaneous: translateSystemPromptSimultaneous,
    translateSystemPromptBlog: translateSystemPromptBlog,
    translateMinimalSystemPrompt: translateMinimalSystemPrompt,
    trimContext: trimContext,
    buildMinimalTranslationMessages: buildMinimalTranslationMessages,
    buildTranslationMessages: buildTranslationMessages,
    buildTranslationRequestBody: buildTranslationRequestBody,
    createVideoContextPolicy: createVideoContextPolicy,
    modelSupportsThinkingControl: modelSupportsThinkingControl,
    parseTranslationResponse: parseTranslationResponse,
    classifyHttpError: classifyHttpError,
    isContentSafetyErrorBody: isContentSafetyErrorBody,
    isContentSafetyError: isContentSafetyError,
    fetchWithTimeout: fetchWithTimeout,
    withHardTimeout: withHardTimeout,
    withRetries: withRetries,
    resolveModelChain: resolveModelChain,
    reorderModels: reorderModels,
    isModelBusyError: isModelBusyError,
    modelChainFailureError: modelChainFailureError,
    apiKeyTestErrorResponse: apiKeyTestErrorResponse,
    translateText: translateText,
    transcribeAudio: transcribeAudio,
    base64ToUint8Array: base64ToUint8Array,
    uint8ArrayToBase64: uint8ArrayToBase64,
    buildCacheKey: buildCacheKey
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
