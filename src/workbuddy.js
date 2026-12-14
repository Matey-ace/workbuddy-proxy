// WorkBuddy 原生上游：直连官方 /v2/chat/completions
// 上游本身就是 OpenAI 兼容 SSE，所以这里是薄转发 —— 不需要伪 function calling。
// 支持两个版本：cn（国内版 www.workbuddy.cn）和 ai（国际版 www.workbuddy.ai）
// 集成多账号 vault、账号池排序切换、余额查询（含企业版）与每日签到接口。
import { randomUUID } from 'node:crypto';
import { resolveTokens } from './creddecrypt.js';
import { deriveStableConversationId, stableEnabled } from './affinity.js';
import { applyPromptInjection } from './promptInject.js';
import * as vault from './vault.js';
import log from './logger.js';

export const CN_BASE = process.env.WB_CN_CHAT_BASE || 'https://copilot.tencent.com';
export const GLOBAL_BASE = process.env.WB_GLOBAL_CHAT_BASE || 'https://www.workbuddy.ai';
export const CN_BILLING = process.env.WB_CN_BILLING_BASE || 'https://www.codebuddy.cn';
export const GLOBAL_BILLING = process.env.WB_GLOBAL_BILLING_BASE || 'https://www.workbuddy.ai';

export const PRODUCT_UA = process.env.WB_PRODUCT_UA || 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
export const GLOBAL_PRODUCT_UA = process.env.WB_GLOBAL_PRODUCT_UA || 'WorkBuddy/5.8.3';
export const CLIENT_UA = process.env.WB_CLIENT_UA || 'CLI/2.63.2 CodeBuddy/2.63.2';
const APP_VERSION = { cn: process.env.WB_APP_VERSION || '5.8.3', ai: process.env.WB_AI_APP_VERSION || '5.8.3' };
export const DEFAULT_SYSTEM_PROMPT = process.env.WB_AI_SYSTEM_PROMPT || 'You are a helpful assistant.';

const CACHE_TTL = 5 * 60 * 1000;
const JSON_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 30_000;
const caches = { cn: { at: 0, tokens: null }, ai: { at: 0, tokens: null } };

let _pool = null;
async function getPool() {
  if (!_pool) _pool = await import('./pool.js');
  return _pool;
}

export function regionOf(domain) {
  const d = String(domain || '').trim().toLowerCase();
  return d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai') || d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')
    ? 'global'
    : 'cn';
}

/** region 名 -> 本地 App 版本（product）。ai 指国际版桌面 App */
export function productOfRegion(region) {
  const r = String(region || '').toLowerCase();
  return r === 'global' || r === 'ai' ? 'ai' : 'cn';
}

export function chatBase(domain) {
  if (regionOf(domain) === 'global') {
    const d = String(domain || '').trim().toLowerCase();
    if (d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
    return process.env.WB_GLOBAL_CHAT_BASE || GLOBAL_BASE;
  }
  return process.env.WB_CN_CHAT_BASE || CN_BASE;
}

export function billingBase(domain) {
  if (regionOf(domain) === 'global') {
    const d = String(domain || '').trim().toLowerCase();
    if (d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
    return process.env.WB_GLOBAL_BILLING_BASE || GLOBAL_BILLING;
  }
  return process.env.WB_CN_BILLING_BASE || CN_BILLING;
}

/** 国际版不支持非流式，非流式请求统一由调用方聚合 SSE 实现 */
export function supportsNonStream(region) {
  return productOfRegion(region) === 'cn';
}

/** 从本地账号池 / vault / 桌面端获取当前应使用的 WorkBuddy 凭据 */
export async function getCredentials(region = 'cn', force = false) {
  const pool = await getPool();
  const r = await pool.resolveActiveCredential(region, { force });
  if (r?.ok) {
    caches[productOfRegion(region)] = { at: Date.now(), tokens: r };
    return r;
  }
  // 回退直读桌面端，确保与旧调用兼容
  const product = productOfRegion(region);
  const c = caches[product];
  if (!force && c.tokens && Date.now() - c.at < CACHE_TTL) return c.tokens;
  const raw = await resolveTokens(product);
  if (!raw.ok) return { ok: false, error: r?.error || raw.error, region, product };
  const tokens = { ...raw, region: vault.normalizeRegion(region), enterpriseId: raw.enterpriseId || '' };
  caches[product] = { at: Date.now(), tokens };
  return tokens;
}

export function cachedCredentials(region = 'cn') {
  return caches[productOfRegion(region)].tokens;
}

export function appVersion(region) {
  return APP_VERSION[productOfRegion(region)];
}

function baseHeaders(cred, { conversation = false, productConfig = false, body = null } = {}) {
  const billing = billingBase(cred.domain);
  const v = appVersion(cred.region || regionOf(cred.domain));
  const h = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: billing,
    Referer: billing + '/',
    'User-Agent': productConfig ? (productOfRegion(cred.region || regionOf(cred.domain)) === 'ai' ? GLOBAL_PRODUCT_UA : PRODUCT_UA) : CLIENT_UA,
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + cred.accessToken,
    'X-User-Id': cred.uid || '',
    'X-No-Enterprise-Id': cred.enterpriseId ? '0' : '1',
    'X-Domain': cred.domain || '',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': v,
    'X-Product': 'SaaS',
  };
  if (cred.enterpriseId) h['X-Enterprise-Id'] = cred.enterpriseId;
  if (!cred.uid) {
    delete h['X-User-Id'];
    h['X-No-User-Id'] = '1';
  }
  if (!cred.domain) {
    delete h['X-Domain'];
    h['X-No-Department-Info'] = '1';
  }
  if (conversation) {
    const stable = body ? deriveStableConversationId(body) : undefined;
    h['X-Conversation-ID'] = stableEnabled() && stable ? stable : randomUUID();
    h['X-Conversation-Request-ID'] = randomUUID();
    h['X-Conversation-Message-ID'] = randomUUID();
  }
  return h;
}

export function prepareBodyWithMeta(body, region) {
  const { payload: injected, meta } = applyPromptInjection({ ...body });
  const out = { ...injected };
  if (productOfRegion(region) === 'ai') {
    out.stream = true;
    const msgs = Array.isArray(out.messages) ? out.messages : [];
    if (!msgs.length || msgs[0].role !== 'system') {
      out.messages = [{ role: 'system', content: DEFAULT_SYSTEM_PROMPT }, ...msgs];
    }
  }
  return { payload: out, promptInjected: Boolean(meta?.injected) };
}

export function prepareBody(body, region) {
  return prepareBodyWithMeta(body, region).payload;
}

// 容错的 JSON 读取（上游偶尔返回多余内容）
async function readJsonSafe(res) {
  const txt = await res.text();
  try {
    return { json: JSON.parse(txt), raw: txt };
  } catch {
    const i = txt.indexOf('{');
    if (i >= 0) {
      let depth = 0;
      for (let k = i; k < txt.length; k++) {
        if (txt[k] === '{') depth++;
        else if (txt[k] === '}') {
          depth--;
          if (depth === 0) {
            try {
              return { json: JSON.parse(txt.slice(i, k + 1)), raw: txt };
            } catch {
              break;
            }
          }
        }
      }
    }
    return { json: null, raw: txt };
  }
}

/** 刷新单个显式凭据 */
export async function refreshCredential(cred) {
  if (!cred?.refreshToken) return { ok: false, error: '缺少 refreshToken' };
  const url = `${chatBase(cred.domain)}/v2/plugin/auth/token/refresh`;
  const h = baseHeaders(cred);
  delete h['Content-Type'];
  h['X-Refresh-Token'] = cred.refreshToken;
  h['X-Auth-Refresh-Source'] = 'workbuddy';
  try {
    const res = await fetch(url, { method: 'POST', headers: h, signal: AbortSignal.timeout(JSON_TIMEOUT_MS) });
    const { json: j } = await readJsonSafe(res);
    if (!res.ok || !j || j.code !== 0 || !j.data?.accessToken) {
      return { ok: false, error: `refresh ${res.status}: ${JSON.stringify(j || {}).slice(0, 200)}` };
    }
    const expiresIn = Number(j.data?.expiresIn || 0);
    return {
      ok: true,
      accessToken: j.data.accessToken,
      refreshToken: j.data.refreshToken || cred.refreshToken,
      expiresIn,
      expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : cred.expiresAt,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 刷新当前活动账号 token，并同步写入 vault */
export async function refreshAccessToken(region = 'cn', accountId = '') {
  const reg = vault.normalizeRegion(region);
  const pool = await getPool();
  const target = accountId ? vault.getCredential(reg, accountId) : await pool.resolveActiveCredential(reg);
  if (!target?.ok || !target.refreshToken) return { ok: false, error: '缺少 refreshToken' };
  const r = await refreshCredential(target);
  if (r.ok && target.accountId) {
    vault.saveAccount(
      reg,
      {
        ...target,
        accessToken: r.accessToken,
        refreshToken: r.refreshToken,
        expiresAt: r.expiresAt,
        lastRefreshTime: Date.now(),
        refreshedAtMs: Date.now(),
      },
      'refresh'
    );
    caches[productOfRegion(reg)] = { at: 0, tokens: null };
  }
  return r;
}

function attachAccountMeta(res, cred, promptInjected = false) {
  if (res && typeof res === 'object') {
    if (cred) {
      res.wbAccountId = cred.accountId || '';
      res.wbAccountName = cred.accountName || cred.name || cred.uid || (cred.accountId ? cred.accountId.slice(0, 8) : '');
    }
    res.wbPromptInjected = Boolean(promptInjected);
  }
  return res;
}

/**
 * 调用 WorkBuddy 对话接口，返回原始 Response（SSE）。
 * 启用账号池时：按排序优先级选号；未向客户端吐字前遇到账号级故障（402/401/403/429/5xx 等）自动切换下一可用账号重试。
 */
export async function chatCompletions(body, { signal, retryOnAuth = true, region = 'cn' } = {}) {
  const pool = await getPool();
  const reg = vault.normalizeRegion(region);
  const prefs = pool.readPoolPrefs(reg);
  const { payload, promptInjected } = prepareBodyWithMeta(body, reg);
  const bodyJson = JSON.stringify(payload);

  const tried = new Set();
  const maxAttempts = prefs.enabled ? Math.max(1, prefs.memberAccountIds.length || 1) + 1 : 2;
  let lastError = null;
  let lastResponse = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let cred = await pool.resolveActiveCredential(reg, { excludeIds: tried });
    if (!cred?.ok) {
      if (attempt === 0 && !tried.size) {
        const raw = await resolveTokens(productOfRegion(reg));
        if (raw.ok) cred = { ...raw, region: reg, accountId: '', accountName: raw.nickname || raw.uid || 'desktop' };
      }
      if (!cred?.ok) {
        if (lastResponse) return lastResponse;
        const msg = lastError?.message || cred?.error || 'WorkBuddy 凭据不可用';
        const err = new Error(msg);
        err.status = cred?.poolExhausted ? 503 : 401;
        err.auth = !cred?.poolExhausted;
        throw err;
      }
    }

    const sendOnce = async (c) => {
      const url = `${chatBase(c.domain)}/v2/chat/completions`;
      return fetch(url, {
        method: 'POST',
        headers: baseHeaders(c, { conversation: true, body: payload }),
        body: bodyJson,
        signal,
      });
    };

    let res;
    try {
      res = await sendOnce(cred);
    } catch (e) {
      if (e.name === 'AbortError' || signal?.aborted) throw e;
      lastError = new Error('连接 WorkBuddy 失败：' + e.message);
      lastError.status = 502;
      if (prefs.enabled && cred.accountId) {
        tried.add(cred.accountId);
        log.warn(`WorkBuddy(${reg}) 账号 ${cred.accountName || cred.accountId.slice(0, 8)} 网络异常 (${e.message})，尝试切换下一个账号`);
        continue;
      }
      throw lastError;
    }

    if (res.ok) {
      if (cred.accountId) pool.recordLiveSuccess(reg, cred.accountId, cred.accountName, payload.model);
      return attachAccountMeta(res, cred, promptInjected);
    }

    let errText = await res.text().catch(() => '');
    const kind = pool.classifyUpstreamError(res.status, errText);

    // 401/403 会话失效：优先用 refreshToken 原地抢救一次（非策略/渠道拒发）
    if (kind === 'session_dead' && retryOnAuth && cred.refreshToken && !cred._refreshedOnce) {
      const rf = await refreshCredential(cred);
      if (rf.ok && rf.accessToken) {
        if (cred.accountId) {
          vault.saveAccount(
            reg,
            {
              ...cred,
              accessToken: rf.accessToken,
              refreshToken: rf.refreshToken,
              expiresAt: rf.expiresAt,
              lastRefreshTime: Date.now(),
              refreshedAtMs: Date.now(),
            },
            'refresh'
          );
        }
        const refreshedCred = { ...cred, accessToken: rf.accessToken, refreshToken: rf.refreshToken, _refreshedOnce: true };
        try {
          const retryRes = await sendOnce(refreshedCred);
          if (retryRes.ok) {
            if (cred.accountId) pool.recordLiveSuccess(reg, cred.accountId, cred.accountName, payload.model);
            return attachAccountMeta(retryRes, refreshedCred, promptInjected);
          }
          res = retryRes;
          errText = await res.text().catch(() => '');
        } catch (e) {
          if (e.name === 'AbortError' || signal?.aborted) throw e;
        }
      }
    }

    const finalKind = pool.classifyUpstreamError(res.status, errText);
    const retryAfter = res.headers.get('retry-after');
    if (cred.accountId) {
      pool.recordLiveFailure(reg, cred.accountId, cred.accountName, {
        status: res.status,
        body: errText,
        retryAfter,
        modelId: payload.model,
      });
    }

    lastResponse = attachAccountMeta(
      new Response(errText, { status: res.status, statusText: res.statusText, headers: res.headers }),
      cred,
      promptInjected
    );

    if (prefs.enabled && cred.accountId && pool.isFailoverWorthy(finalKind, res.status)) {
      tried.add(cred.accountId);
      log.warn(`WorkBuddy(${reg}) 账号 ${cred.accountName || cred.accountId.slice(0, 8)} 返回 ${res.status}/${finalKind}，自动故障切换…`);
      continue;
    }

    // 未启用账号池时的旧版 401/403 单账号回退重读一次桌面端
    if (!prefs.enabled && (res.status === 401 || res.status === 403) && retryOnAuth && attempt === 0) {
      log.warn(`WorkBuddy(${reg}) 返回 ${res.status}，重扫凭据重试`);
      await vault.syncFromDesktop(reg, { force: true }).catch(() => {});
      caches[productOfRegion(reg)] = { at: 0, tokens: null };
      tried.add(cred.accountId || '');
      if (cred.accountId) continue;
    }

    return lastResponse;
  }

  if (lastResponse) return lastResponse;
  throw lastError || new Error('WorkBuddy 请求失败');
}

/** 轻量级单次探测请求（供账号池测活使用，不走自动换号循环） */
export async function probeChat(cred, bodyJson, signal) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`no response within ${PROBE_TIMEOUT_MS}ms`)), PROBE_TIMEOUT_MS);
  const sig = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  try {
    const res = await fetch(`${chatBase(cred.domain)}/v2/chat/completions`, {
      method: 'POST',
      headers: baseHeaders(cred, { conversation: true, body: bodyJson }),
      body: bodyJson,
      signal: sig,
    });
    const retryAfter = res.headers.get('retry-after');
    if (res.ok) return { ok: true, status: res.status, retryAfter, response: res };
    const body = (await res.text().catch(() => '')).slice(0, 2000);
    return { ok: false, status: res.status, retryAfter, body };
  } catch (e) {
    return { ok: false, status: 0, retryAfter: null, body: `transport error: ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}

function parseDateMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1e12) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const t = Date.parse(raw.trim());
    if (!Number.isNaN(t)) return t;
  }
  return undefined;
}

/** 查询单账号精准积分（自动区分企业版与个人版 CYCLE 剩余，含 3 天内临期统计） */
export async function fetchCredits(cred) {
  if (!cred?.accessToken) return { ok: false, total: 0, expiringSoon: 0, error: '缺少凭据' };
  const base = billingBase(cred.domain);
  const H = baseHeaders(cred);

  if (cred.enterpriseId) {
    try {
      const res = await fetch(`${base}/billing/meter/get-enterprise-user-usage`, {
        method: 'POST',
        headers: H,
        body: '{}',
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      });
      const { json: j } = await readJsonSafe(res);
      if (!res.ok || !j || j.code !== 0) {
        return { ok: false, enterprise: true, total: 0, expiringSoon: 0, error: `enterprise usage ${res.status}: ${j?.msg || ''}` };
      }
      const wrapper = j.data && typeof j.data === 'object' ? j.data : {};
      const inner = wrapper.Data && typeof wrapper.Data === 'object' ? wrapper.Data : wrapper;
      const limit = Number(inner.limitNum);
      const used = Number(inner.credit);
      if (!Number.isFinite(limit) || !Number.isFinite(used)) {
        return { ok: false, enterprise: true, total: 0, expiringSoon: 0, error: '企业余额响应缺少 limitNum/credit' };
      }
      const remain = Math.max(0, limit - used);
      const refreshAtMs = parseDateMs(typeof inner.cycleResetTime === 'string' ? inner.cycleResetTime.replace(' ', 'T') : undefined);
      return {
        ok: true,
        enterprise: true,
        total: Math.round(remain * 100) / 100,
        limit,
        used,
        expiringSoon: 0,
        packages: [{ packageName: '企业积分', remain, size: limit, monthly: true, ...(refreshAtMs ? { refreshAtMs } : {}) }],
      };
    } catch (e) {
      return { ok: false, enterprise: true, total: 0, expiringSoon: 0, error: e.message };
    }
  }

  const fmt = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const now = new Date();
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 3185136e6)),
  });

  try {
    const res = await fetch(`${base}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: H,
      body,
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const { json: j } = await readJsonSafe(res);
    if (!res.ok || !j || j.code !== 0) {
      return { ok: false, total: 0, expiringSoon: 0, error: `get-user-resource ${res.status}: ${j?.msg || ''}` };
    }
    const rawAccounts = j?.data?.Response?.Data?.Accounts;
    const list = Array.isArray(rawAccounts) ? rawAccounts : [];
    const SOON_MS = 3 * 86_400_000;
    const nowMs = Date.now();
    let total = 0;
    let expiringSoon = 0;
    let nearestExpiryMs;
    const packages = [];

    for (const acc of list) {
      if (!acc || typeof acc !== 'object') continue;
      const precise = (key) => {
        const pv = acc[`${key}Precise`];
        if (typeof pv === 'string' && pv.trim()) {
          const n = Number.parseFloat(pv);
          if (Number.isFinite(n)) return n;
        }
        if (typeof pv === 'number' && Number.isFinite(pv)) return pv;
        return typeof acc[key] === 'number' ? acc[key] : 0;
      };
      const monthly = acc.CapacityType === 4;
      const size = precise('CycleCapacitySize') || precise('CapacitySize');
      const rawRemain =
        acc.CycleCapacityRemain !== undefined || acc.CycleCapacityRemainPrecise !== undefined
          ? precise('CycleCapacityRemain')
          : precise('CapacityRemain');
      const remain = Math.max(0, rawRemain);
      const cycleEndMs = parseDateMs(acc.CycleEndTime);
      const expiresAtMs = monthly ? undefined : (parseDateMs(acc.ExpiredTime) ?? cycleEndMs);
      const refreshAtMs = monthly && cycleEndMs ? cycleEndMs + 1000 : undefined;

      if (!monthly && (remain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue;
      total += remain;
      if (expiresAtMs !== undefined) {
        if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs;
        if (expiresAtMs - nowMs <= SOON_MS) expiringSoon += remain;
      }
      packages.push({
        packageName: typeof acc.PackageName === 'string' ? acc.PackageName : '(未命名)',
        remain: Math.round(remain * 100) / 100,
        size,
        monthly,
        ...(refreshAtMs !== undefined ? { refreshAtMs } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      });
    }

    return {
      ok: true,
      enterprise: false,
      total: Math.round(total * 100) / 100,
      expiringSoon: Math.round(expiringSoon * 100) / 100,
      ...(nearestExpiryMs !== undefined ? { nearestExpiryMs } : {}),
      packages,
    };
  } catch (e) {
    return { ok: false, total: 0, expiringSoon: 0, error: e.message };
  }
}

/** 查询今日签到状态（只读，不产生写副作用） */
export async function fetchCheckinStatus(cred) {
  if (!cred?.accessToken) return { ok: false, error: '缺少凭据' };
  const base = billingBase(cred.domain);
  try {
    const res = await fetch(`${base}/v2/billing/meter/checkin-activity-status`, {
      method: 'POST',
      headers: baseHeaders(cred),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const { json: j } = await readJsonSafe(res);
    if (!res.ok || !j || j.code !== 0) {
      return { ok: false, error: j?.msg || `checkin status HTTP ${res.status}` };
    }
    const d = j.data && typeof j.data === 'object' ? j.data : {};
    const num = (k) => (typeof d[k] === 'number' ? d[k] : 0);
    return {
      ok: true,
      active: d.active === true,
      todayCheckedIn: d.today_checked_in === true,
      streakDays: num('streak_days'),
      dailyCredit: num('daily_credit'),
      todayCredit: num('today_credit'),
      isStreakDay: d.is_streak_day === true,
      nextStreakDay: num('next_streak_day'),
      streakBonusDays: num('streak_bonus_days'),
      streakBonusCredit: num('streak_bonus_credit'),
      claimButtonText: typeof d.claim_button_text === 'string' ? d.claim_button_text : '',
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 领取今日每日签到奖励 */
export async function claimDailyCheckin(cred) {
  if (!cred?.accessToken) return { ok: false, error: '缺少凭据' };
  const base = billingBase(cred.domain);
  try {
    const res = await fetch(`${base}/v2/billing/meter/daily-checkin`, {
      method: 'POST',
      headers: baseHeaders(cred),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const { json: j } = await readJsonSafe(res);
    if (!res.ok || !j || j.code !== 0) {
      return { ok: false, error: j?.msg || `daily checkin HTTP ${res.status}` };
    }
    const d = j.data && typeof j.data === 'object' ? j.data : {};
    return {
      ok: true,
      credit: typeof d.credit === 'number' ? d.credit : 0,
      streakDays: typeof d.streak_days === 'number' ? d.streak_days : 0,
      isStreakDay: d.is_streak_day === true,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 余额 / 积分（含每日签到与福利状态，兼容管理台旧版展示） */
export async function getUserResource(region = 'cn', explicitCred = null) {
  const cred = explicitCred || (await getCredentials(region));
  if (!cred.ok) return { ok: false, error: cred.error };
  const base = billingBase(cred.domain);
  const H = baseHeaders(cred);
  const out = { ok: false, region, accountId: cred.accountId || '', accountName: cred.accountName || '' };

  const fmt = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const now = new Date();
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 3185136e6)),
  });
  try {
    const res = await fetch(`${base}/v2/billing/meter/get-user-resource`, { method: 'POST', headers: H, body });
    const { json: j, raw } = await readJsonSafe(res);
    if (res.ok && j !== null) {
      out.ok = true;
      out.status = res.status;
      out.data = j;
      out.raw = raw.slice(0, 800);
    } else {
      out.lastError = `get-user-resource ${res.status}`;
    }
  } catch (e) {
    out.lastError = e.message;
  }

  out.benefits = [];
  for (const [kind, path] of [['gift', '/billing/meter/check-gift-claimed'], ['compensation', '/billing/meter/compensation-status']]) {
    try {
      const res = await fetch(base + path, { method: 'POST', headers: H, body: '{}' });
      const { json: j } = await readJsonSafe(res);
      if (j && j.code === 0) out.benefits.push({ kind, data: j.data ?? j });
      else out.benefits.push({ kind, status: res.status, code: j?.code });
    } catch (e) {
      out.benefits.push({ kind, error: e.message });
    }
  }

  if (regionOf(cred.domain) === 'cn' && !cred.enterpriseId) {
    const ck = await fetchCheckinStatus(cred);
    if (ck.ok) out.checkin = ck;
  }

  try {
    const res = await fetch(`${base}/v3/config`, { headers: baseHeaders(cred, { productConfig: true }) });
    const { json: j } = await readJsonSafe(res);
    const d = j?.data ?? j;
    if (Array.isArray(d?.models)) {
      const clean = (v) => {
        const m = String(v || '').match(/x\d+(?:\.\d+)?/i);
        return m ? m[0] : '';
      };
      out.credits = Object.fromEntries(d.models.filter((m) => m.id && m.credits).map((m) => [m.id, clean(m.credits)]));
      out.promotions = (d.modelPromotions || []).filter((p) => p.enabled !== false).map((p) => ({ id: p.id, label: p.badge?.label || '', modelIds: p.modelIds || [] }));
    }
  } catch {}

  return out;
}

const FALLBACK_GLOBAL_MODELS = [
  'default-model',
  'max-model',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.2',
  'hy4free',
  'hy4std',
  'hy3',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
  'deepseek-v4-pro',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'minimax-m3.1-flash',
  'kimi-k3-1',
  'step-5-preview',
  'space-bunny',
  'lite',
];

const FALLBACK_CN_MODELS = [
  'auto',
  'hy4free',
  'hy4std',
  'hy3',
  'hy3-x',
  'deepseek-v4.1-flash',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.2',
  'space-bunny',
  'minimax-m3.1-flash',
  'kimi-k3.1-pro',
  'kimi-k3-1',
  'kimi-k2.8-preview',
  'deepseek-v4-pro',
  'step-5-preview',
  'mimo-v2.6-pro',
];

export async function listModels(region = 'cn', explicitCred = null) {
  const cred = explicitCred || (await getCredentials(region));
  if (!cred.ok) return { ok: false, error: cred.error, ids: [], models: [], promotions: [] };
  const base = billingBase(cred.domain);

  try {
    const res = await fetch(`${base}/v3/config`, { headers: baseHeaders(cred, { productConfig: true }) });
    const { json: j } = await readJsonSafe(res);
    const d = j?.data ?? j;
    if (res.ok && Array.isArray(d?.models) && d.models.length) {
      const cli = (d.agents || []).find((a) => a.name === 'cli' || a.description === 'cli agent') || (d.agents || [])[0];
      const allowed = Array.isArray(cli?.models) && cli.models.length ? new Set(cli.models) : null;
      const all = d.models
        .map((m) => {
          const raw = String(m.credits || '');
          const cm = raw.match(/x\d+(?:\.\d+)?/i);
          return {
            id: m.id || m.name,
            name: m.name || m.id,
            description: m.descriptionZh || m.descriptionEn || '',
            credits: cm ? cm[0] : raw,
            maxInputTokens: m.maxInputTokens || null,
            maxOutputTokens: m.maxOutputTokens || null,
            supportsImages: !!m.supportsImages,
            supportsToolCall: !!m.supportsToolCall,
            supportsReasoning: !!m.supportsReasoning,
          };
        })
        .filter((m) => m.id);
      const models = allowed ? all.filter((m) => allowed.has(m.id)) : all;
      const promotions = (d.modelPromotions || [])
        .filter((p) => p.enabled !== false)
        .map((p) => ({
          id: p.id,
          label: p.badge?.label || p.badge?.labelZh || '',
          modelIds: p.modelIds || [],
          discount: p.discount ?? null,
        }));
      return { ok: true, status: res.status, source: 'v3/config', ids: models.map((m) => m.id), models, promotions };
    }
  } catch (e) {
    log.debug(`/v3/config 失败（${region}）：${e.message}`);
  }

  try {
    const url = `${base}/console/enterprises/${cred.enterpriseId || 'personal'}/models`;
    const h = baseHeaders(cred);
    h['X-Request-ID'] = randomUUID();
    const res = await fetch(url, { headers: h });
    const { json: j } = await readJsonSafe(res);
    const d = j?.data ?? j;
    const all = Array.isArray(d?.models)
      ? d.models.map((m) => ({ id: m.id || m.name, name: m.name || m.id, credits: m.credits || '' })).filter((m) => m.id)
      : [];
    const cliAgent = (d?.agents || []).find((a) => a.name === 'cli');
    const cli = Array.isArray(cliAgent?.models) ? cliAgent.models : [];
    const models = cli.length ? all.filter((m) => cli.includes(m.id)) : all;
    if (models.length) {
      return { ok: true, status: res.status, source: 'console/enterprises', ids: models.map((m) => m.id), models, promotions: [] };
    }
  } catch (e) {
    log.debug(`旧模型接口失败（${region}）：${e.message}`);
  }

  const ids = regionOf(cred.domain) === 'global' ? FALLBACK_GLOBAL_MODELS : FALLBACK_CN_MODELS;
  return { ok: true, source: 'fallback', ids, models: ids.map((id) => ({ id, name: id })), promotions: [] };
}
