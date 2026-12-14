// WorkBuddy 多账号池、故障自动切换、批量测活与每日自动签到引擎
// 设计参考 dsh-connect-workbuddy：偏好与运行态探针分离、临期积分优先、指数退避跨日自动签到
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import * as vault from './vault.js';
import log from './logger.js';

export const POOL_UNKNOWN_COOLDOWN_MS = 1_800_000; // 30 分钟
export const MODEL_BUSY_COOLDOWN_MS = 120_000; // 2 分钟
export const EXPIRING_SOON_WINDOW_MS = 3 * 86_400_000; // 3 天
export const PROBE_TOKEN_CHOICES = [10000, 20000, 25000, 30000, 50000, 100000];
export const AUTO_CHECKIN_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000];
export const AUTO_CHECKIN_TAIL_MS = 1_800_000; // 30 分钟
export const AUTO_CHECKIN_IDLE_MS = 1_800_000; // 30 分钟

const CREDITS_CACHE_TTL_MS = 60_000;
const DEPLETED_REFRESH_MIN_MS = 60_000;
const BATCH_STEP_DELAY_MS = 400;

const HARD_CREDIT_MARKERS = [
  'quota exceeded',
  'quota exhaust',
  'payment required',
  'credit not enough',
  'not enough credit',
  'credits not enough',
  '积分不足',
  '额度不足',
  '余额不足',
  '积分用完',
  '额度用尽',
  '没有积分',
];
const CREDITS_EXHAUSTED_CODE = 14018;
const SESSION_DEAD_MARKERS = ['Offline user session not found', '12153'];
const ACCOUNT_RESTRICTED_MARKERS = ['账号存在异常行为', 'restricted due to unusual activity'];
const CONTENT_POLICY_CODE = 11140;
const CHANNEL_REJECT_CODE = 11128;
const MODEL_BUSY_CODE = 14003;
const QUEUE_CODES = new Set([6020, 6021, 6022]);

// 运行态内存缓存（绝不回写到偏好 config）
const rotatedAccountByRegion = { cn: '', global: '' };
const creditsCache = new Map(); // `${region}:${accountId}` -> { atMs, data }
const lastDepletedRefresh = { cn: 0, global: 0 };
const autoCheckinTimers = { cn: null, global: null };
const autoCheckinRunning = { cn: false, global: false };

// 延迟绑定 workbuddy 传输客户端，避免静态循环依赖
let _client = null;
async function getClient() {
  if (_client) return _client;
  const mod = await import('./workbuddy.js');
  _client = {
    fetchCredits: mod.fetchCredits,
    fetchCheckinStatus: mod.fetchCheckinStatus,
    claimDailyCheckin: mod.claimDailyCheckin,
    probeChat: mod.probeChat,
    listModels: mod.listModels,
    refreshCredential: mod.refreshCredential,
  };
  return _client;
}

function dataRoot() {
  return process.env.WB_DATA_DIR ? path.resolve(process.env.WB_DATA_DIR) : DATA_DIR;
}

function defaultRegionPrefs() {
  return {
    enabled: false,
    selectedAccountId: '',
    memberAccountIds: [],
    orderAccountIds: [],
    targetModelId: '',
    probeInputTokens: 25000,
    autoCheckin: false,
  };
}

function readJsonSafe(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(fp, obj) {
  vault.writeJsonAtomic(fp, obj);
}

// ---------------- 错因分类 & 重置时间解析 ----------------

function asBusinessCode(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d{4,6}$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

export function businessCodeOf(body) {
  const s = String(body || '');
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    const m = /"code"\s*:\s*"?(\d{4,6}(?!\d))/u.exec(s);
    return m?.[1] !== undefined ? Number(m[1]) : undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const direct = asBusinessCode(parsed.code);
  if (direct !== undefined) return direct;
  if (parsed.error && typeof parsed.error === 'object') {
    if (parsed.error.data && typeof parsed.error.data === 'object') {
      const nested = asBusinessCode(parsed.error.data.code);
      if (nested !== undefined) return nested;
    }
    const errDirect = asBusinessCode(parsed.error.code);
    if (errDirect !== undefined) return errDirect;
  }
  if (parsed.data && typeof parsed.data === 'object') {
    const dataCode = asBusinessCode(parsed.data.code);
    if (dataCode !== undefined) return dataCode;
  }
  return undefined;
}

export function statesBusinessCode(body, code) {
  const stated = businessCodeOf(body);
  if (stated !== undefined) return stated === code;
  return String(body || '').toLowerCase().includes(`"code":${code}`);
}

function localizedText(v) {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return '';
  return typeof (v.zh ?? v.en) === 'string' ? (v.zh ?? v.en) : '';
}

function normalizeVerdictText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

function accountVerdictText(body) {
  try {
    const parsed = JSON.parse(String(body || ''));
    if (!parsed || typeof parsed !== 'object') return '';
    return normalizeVerdictText([localizedText(parsed.displayMsg), localizedText(parsed.displayTips), parsed.msg].filter(Boolean).join(' '));
  } catch {
    return normalizeVerdictText(body);
  }
}

export function classifyUpstreamError(status, body = '') {
  const s = String(body || '');
  if (status === 402) return 'hard_credit';
  const lower = s.toLowerCase();
  if (HARD_CREDIT_MARKERS.some((m) => lower.includes(m.toLowerCase()) || s.includes(m))) return 'hard_credit';
  if (statesBusinessCode(s, CREDITS_EXHAUSTED_CODE)) return 'hard_credit';
  if (SESSION_DEAD_MARKERS.some((m) => s.includes(m))) return 'session_dead';
  if (statesBusinessCode(s, CONTENT_POLICY_CODE)) {
    const verdict = accountVerdictText(s);
    if (verdict && ACCOUNT_RESTRICTED_MARKERS.some((m) => verdict.includes(normalizeVerdictText(m)))) {
      return 'account_restricted';
    }
    return 'policy_reject';
  }
  if (statesBusinessCode(s, CHANNEL_REJECT_CODE)) return 'channel_reject';
  if (statesBusinessCode(s, MODEL_BUSY_CODE)) return 'model_busy';
  const code = businessCodeOf(s);
  if (code !== undefined && QUEUE_CODES.has(code)) return 'model_queue';
  if (status === 429) return 'soft_rate';
  if (status === 404) return 'not_found';
  if (status >= 500 || status === 0) return 'server';
  if (status === 401 || status === 403) return 'session_dead';
  return 'client';
}

export function isFailoverWorthy(kind, status = 0) {
  if (kind === 'hard_credit' || kind === 'session_dead' || kind === 'account_restricted' || kind === 'soft_rate' || kind === 'server') {
    return true;
  }
  if (kind === 'policy_reject' || kind === 'channel_reject' || kind === 'model_busy' || kind === 'model_queue' || kind === 'not_found' || kind === 'client') {
    return false;
  }
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

export function outcomeOfFailure(status, body = '') {
  const kind = classifyUpstreamError(status, body);
  switch (kind) {
    case 'hard_credit':
      return 'out-of-credit';
    case 'session_dead':
      return 'credential-rejected';
    case 'account_restricted':
      return 'account-restricted';
    case 'policy_reject':
      return 'policy-rejected';
    case 'channel_reject':
      return 'channel-rejected';
    case 'model_busy':
    case 'model_queue':
      return 'model-busy';
    case 'soft_rate':
      return 'rate-limited';
    case 'not_found':
      return 'not-found';
    case 'server':
      return 'unavailable';
    default:
      return 'failed';
  }
}

function formatUtcOffset(offsetHours) {
  const n = Number(offsetHours);
  if (!Number.isFinite(n)) return '+08:00';
  const sign = n >= 0 ? '+' : '-';
  const abs = String(Math.min(23, Math.abs(Math.trunc(n)))).padStart(2, '0');
  return `${sign}${abs}:00`;
}

export function parseUpstreamResetAt(body = '', retryAfterHeader = null, nowMs = Date.now()) {
  const s = String(body || '');
  // 中文格式：将在 2026-12-20 00:00:00 UTC+8 重置
  let m = /将在\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\s*(?:UTC([+-]\d{1,2}))?\s*重置/u.exec(s);
  if (m) {
    const iso = `${m[1].replace(' ', 'T')}${formatUtcOffset(m[2] ?? '+8')}`;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts > nowMs) return ts;
  }
  // 英文格式：will reset at 2026-12-20 00:00:00 UTC+8
  m = /reset(?:\s+at)?\s+(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\s*(?:UTC([+-]\d{1,2}))?/iu.exec(s);
  if (m) {
    const iso = `${m[1].replace(' ', 'T')}${m[2] ? formatUtcOffset(m[2]) : 'Z'}`;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts > nowMs) return ts;
  }
  if (retryAfterHeader) {
    const ra = String(retryAfterHeader).trim();
    if (/^\d+$/.test(ra)) {
      const ts = nowMs + Number(ra) * 1000;
      if (ts > nowMs) return ts;
    } else {
      const ts = Date.parse(ra);
      if (Number.isFinite(ts) && ts > nowMs) return ts;
    }
  }
  return undefined;
}

export function redactUpstreamText(text = '') {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, '[JWT_REDACTED]')
    .replace(/\b[0-9a-f]{32,}\b/gi, '[HEX_REDACTED]')
    .slice(0, 240);
}

// ---------------- 持久化读取与写入 ----------------

function configPath() {
  return path.join(dataRoot(), 'pool-config.json');
}

function probesPath(region) {
  return path.join(dataRoot(), `pool-probes.${vault.normalizeRegion(region)}.json`);
}

function daydonePath(region) {
  return path.join(dataRoot(), `daydone-checkin.${vault.normalizeRegion(region)}.json`);
}

function autoCheckinPath(region) {
  return path.join(dataRoot(), `auto-checkin.${vault.normalizeRegion(region)}.json`);
}

export function readPoolPrefs(region = 'cn') {
  const reg = vault.normalizeRegion(region);
  const raw = readJsonSafe(configPath(), {});
  const src = raw?.regions?.[reg] || {};
  const d = defaultRegionPrefs();
  const tokens = PROBE_TOKEN_CHOICES.includes(Number(src.probeInputTokens)) ? Number(src.probeInputTokens) : d.probeInputTokens;
  return {
    enabled: src.enabled === true,
    selectedAccountId: typeof src.selectedAccountId === 'string' ? src.selectedAccountId : '',
    memberAccountIds: Array.isArray(src.memberAccountIds) ? [...new Set(src.memberAccountIds.filter((x) => typeof x === 'string' && x))] : [],
    orderAccountIds: Array.isArray(src.orderAccountIds) ? [...new Set(src.orderAccountIds.filter((x) => typeof x === 'string' && x))] : [],
    targetModelId: typeof src.targetModelId === 'string' ? src.targetModelId : '',
    probeInputTokens: tokens,
    autoCheckin: reg === 'cn' ? src.autoCheckin === true : false,
  };
}

export function writePoolPrefs(region = 'cn', patch = {}) {
  const reg = vault.normalizeRegion(region);
  const all = readJsonSafe(configPath(), { version: 1, regions: {} });
  if (!all.regions || typeof all.regions !== 'object') all.regions = {};
  const prev = readPoolPrefs(reg);
  const tokens =
    patch.probeInputTokens !== undefined && PROBE_TOKEN_CHOICES.includes(Number(patch.probeInputTokens))
      ? Number(patch.probeInputTokens)
      : prev.probeInputTokens;
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
    selectedAccountId: patch.selectedAccountId !== undefined ? String(patch.selectedAccountId || '') : prev.selectedAccountId,
    memberAccountIds: Array.isArray(patch.memberAccountIds)
      ? [...new Set(patch.memberAccountIds.filter((x) => typeof x === 'string' && x))]
      : prev.memberAccountIds,
    orderAccountIds: Array.isArray(patch.orderAccountIds)
      ? [...new Set(patch.orderAccountIds.filter((x) => typeof x === 'string' && x))]
      : prev.orderAccountIds,
    targetModelId: patch.targetModelId !== undefined ? String(patch.targetModelId || '') : prev.targetModelId,
    probeInputTokens: tokens,
    autoCheckin: reg === 'cn' ? (patch.autoCheckin !== undefined ? Boolean(patch.autoCheckin) : prev.autoCheckin) : false,
  };
  all.version = 1;
  all.regions[reg] = next;
  writeJsonAtomic(configPath(), all);
  return next;
}

export function readPoolProbes(region = 'cn') {
  const doc = readJsonSafe(probesPath(region), { version: 1, probes: {} });
  return doc?.probes && typeof doc.probes === 'object' ? doc.probes : {};
}

function writePoolProbes(region, probes) {
  writeJsonAtomic(probesPath(region), { version: 1, probes });
}

export function mergePoolProbe(existing, update) {
  if (!update) return existing;
  const next = {
    outcome: update.outcome,
    atMs: update.atMs || Date.now(),
    source: update.source || 'test-batch',
  };
  const modelId = update.modelId ?? existing?.modelId;
  if (modelId) next.modelId = modelId;
  const accountName = update.accountName || existing?.accountName;
  if (accountName) next.accountName = accountName;
  if (update.message) next.message = update.message;
  if (update.outcome === 'ok') {
    // 成功后清理 retryAtMs
    return next;
  }
  const sameOutcome = existing?.outcome === update.outcome;
  const retryAtMs =
    update.retryAtMs !== undefined
      ? update.retryAtMs
      : sameOutcome && existing?.retryAtMs && existing.retryAtMs > Date.now()
        ? existing.retryAtMs
        : undefined;
  if (retryAtMs !== undefined) next.retryAtMs = retryAtMs;
  return next;
}

/**
 * 余额大于 0 且余额查询发起时间晚于耗尽探针记录时，自动移除 out-of-credit 隔离。
 */
export function reconcilePoolCredits(probes, creditsByAccountId, queryStartedAtMs) {
  let changed = false;
  const next = { ...probes };
  for (const [id, probe] of Object.entries(probes || {})) {
    if (!probe || probe.outcome !== 'out-of-credit') continue;
    const cr = creditsByAccountId instanceof Map ? creditsByAccountId.get(id) : creditsByAccountId?.[id];
    if (!cr || cr.ok === false) continue;
    if (queryStartedAtMs > (probe.atMs || 0) && Number(cr.total || 0) > 0) {
      delete next[id];
      changed = true;
    }
  }
  return { probes: next, changed };
}

// ---------------- 池排序与排除规则（纯函数） ----------------

export function exclusionOf(probe, nowMs = Date.now()) {
  if (!probe) return undefined;
  const { outcome, atMs = 0, retryAtMs } = probe;
  if (!outcome || outcome === 'ok' || outcome === 'policy-rejected' || outcome === 'channel-rejected') {
    return undefined;
  }
  if (outcome === 'credential-rejected' || outcome === 'account-restricted' || outcome === 'not-found') {
    return { excluded: true, reason: outcome, recoversAtMs: undefined };
  }
  if (outcome === 'out-of-credit') {
    // 月度 cycle 恢复时间戳仅作提示，不凭时钟自动放行（必须依赖查余额 > 0 或手工测通）
    return { excluded: true, reason: 'out-of-credit', recoversAtMs: undefined, nextCycleAtMs: retryAtMs };
  }
  if (outcome === 'model-busy') {
    const until = retryAtMs ?? atMs + MODEL_BUSY_COOLDOWN_MS;
    return nowMs < until ? { excluded: true, reason: outcome, recoversAtMs: until } : undefined;
  }
  // rate-limited / unavailable / failed
  const until = retryAtMs ?? atMs + POOL_UNKNOWN_COOLDOWN_MS;
  return nowMs < until ? { excluded: true, reason: outcome, recoversAtMs: until } : undefined;
}

export function effectiveMembersOf(allAccountIds, memberAccountIds) {
  const avail = new Set(allAccountIds || []);
  return [...new Set((memberAccountIds || []).filter((id) => avail.has(id)))];
}

export function scoreOf(member) {
  if (!member?.credits || member.credits.ok === false) return 0;
  return Number(member.credits.total || 0);
}

/**
 * 账号池排序优先级：
 * 1. 可用账号优先于隔离中账号（隔离中按最早预计恢复时间升序）
 * 2. 3 天内临期积分 > 非临期积分
 * 3. 用户显式调整的 orderAccountIds 顺序
 * 4. 均临期时：越早到期越优先
 * 5. 临期积分数量更高者优先
 * 6. 总积分更高者优先
 * 7. token 有效期更晚者优先
 * 8. accountId 字典序兜底
 */
export function rankPool(members, nowMs = Date.now(), orderAccountIds = []) {
  const orderIdx = new Map((orderAccountIds || []).map((id, i) => [id, i]));
  const annotated = (members || []).map((m) => {
    const ex = exclusionOf(m.probe, nowMs);
    return { ...m, exclusion: ex, usable: !ex };
  });

  annotated.sort((a, b) => {
    if (a.usable !== b.usable) return a.usable ? -1 : 1;
    if (!a.usable && !b.usable) {
      const ra = a.exclusion?.recoversAtMs ?? Infinity;
      const rb = b.exclusion?.recoversAtMs ?? Infinity;
      if (ra !== rb) return ra - rb;
    }

    const expA = (a.credits?.expiringSoon || 0) > 0;
    const expB = (b.credits?.expiringSoon || 0) > 0;
    if (expA !== expB) return expA ? -1 : 1;

    const oa = orderIdx.has(a.accountId) ? orderIdx.get(a.accountId) : Infinity;
    const ob = orderIdx.has(b.accountId) ? orderIdx.get(b.accountId) : Infinity;
    if (oa !== ob) return oa - ob;

    if (expA && expB) {
      const na = a.credits?.nearestExpiryMs || Infinity;
      const nb = b.credits?.nearestExpiryMs || Infinity;
      if (na !== nb) return na - nb;
      const sa = Number(a.credits?.expiringSoon || 0);
      const sb = Number(b.credits?.expiringSoon || 0);
      if (sa !== sb) return sb - sa;
    }

    const ca = scoreOf(a);
    const cb = scoreOf(b);
    if (ca !== cb) return cb - ca;

    const ta = Number(a.tokenExpiresAtMs || 0);
    const tb = Number(b.tokenExpiresAtMs || 0);
    if (ta !== tb) return tb - ta;

    return String(a.accountId).localeCompare(String(b.accountId));
  });

  return annotated;
}

function parseCreditMultiplier(model) {
  if (typeof model?.creditMultiplier === 'number') return model.creditMultiplier;
  const m = String(model?.credits || '').match(/x(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : undefined;
}

export function pickFreeModel(catalogModels = []) {
  const free = catalogModels.filter((m) => parseCreditMultiplier(m) === 0);
  if (!free.length) return undefined;
  const sorted = [...free].sort((a, b) => (Number(b.maxInputTokens || b.contextWindow || 0) - Number(a.maxInputTokens || a.contextWindow || 0)));
  return sorted[0]?.id;
}

export function resolveTargetModel(targetModelId, catalogModels = []) {
  const ids = new Set((catalogModels || []).map((m) => m.id));
  if (targetModelId) {
    return {
      modelId: targetModelId,
      auto: false,
      stale: ids.size > 0 && !ids.has(targetModelId),
    };
  }
  const freeId = pickFreeModel(catalogModels);
  if (freeId) return { modelId: freeId, auto: true, free: true, stale: false };
  const first = catalogModels[0]?.id || 'glm-5.3';
  return { modelId: first, auto: true, free: false, stale: false };
}

export function explainPoolShortfall(ranked = []) {
  if (!ranked.length) return '账号池已启用，但尚未勾选任何账号入池';
  const reasons = new Map();
  for (const m of ranked) {
    const r = m.exclusion?.reason || 'unavailable';
    reasons.set(r, (reasons.get(r) || 0) + 1);
  }
  const summary = [...reasons.entries()].map(([k, v]) => `${k}×${v}`).join('、');
  return `账号池已无可用账号（${ranked.length} 个成员全部隔离中：${summary}）`;
}

// ---------------- 余额缓存与并发读取 ----------------

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

async function readCreditsForAccount(region, accountId, { force = false, client } = {}) {
  const key = `${region}:${accountId}`;
  const cached = creditsCache.get(key);
  if (!force && cached && Date.now() - cached.atMs < CREDITS_CACHE_TTL_MS) {
    return cached.data;
  }
  const c = client || (await getClient());
  const freshCred = await vault.ensureFreshCredential(region, accountId, c.refreshCredential);
  if (!freshCred) return { ok: false, total: 0, error: '凭据不存在' };
  const cr = await c.fetchCredits(freshCred);
  creditsCache.set(key, { atMs: Date.now(), data: cr });
  return cr;
}

export async function refreshDepletedPoolCredits(region = 'cn') {
  const reg = vault.normalizeRegion(region);
  const now = Date.now();
  if (now - (lastDepletedRefresh[reg] || 0) < DEPLETED_REFRESH_MIN_MS) return false;
  const prefs = readPoolPrefs(reg);
  if (!prefs.enabled) return false;
  const probes = readPoolProbes(reg);
  const accounts = await vault.listAccounts(reg, { sync: false });
  const members = effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds);
  const depleted = members.filter((id) => probes[id]?.outcome === 'out-of-credit');
  if (!depleted.length) return false;

  lastDepletedRefresh[reg] = now;
  const queryStartedAtMs = Date.now();
  const c = await getClient();
  const results = new Map();
  await mapLimit(depleted, 3, async (id) => {
    const cr = await readCreditsForAccount(reg, id, { force: true, client: c }).catch((e) => ({ ok: false, error: e.message }));
    results.set(id, cr);
  });
  const rec = reconcilePoolCredits(probes, results, queryStartedAtMs);
  if (rec.changed) writePoolProbes(reg, rec.probes);
  return rec.changed;
}

// ---------------- 选号与实时故障反馈 ----------------

export async function resolveActiveCredential(region = 'cn', { force = false, excludeIds = null } = {}) {
  const reg = vault.normalizeRegion(region);
  const accounts = await vault.listAccounts(reg, { sync: true, forceSync: force });
  if (!accounts.length) {
    return { ok: false, error: `未找到 ${reg === 'global' ? '国际版' : '国内版'} WorkBuddy 凭据（请先登录客户端或通过账号池添加）`, region: reg };
  }

  const prefs = readPoolPrefs(reg);
  const c = await getClient();
  const exSet = excludeIds instanceof Set ? excludeIds : new Set();

  if (!prefs.enabled) {
    let targetId = '';
    if (prefs.selectedAccountId && accounts.some((a) => a.id === prefs.selectedAccountId) && !exSet.has(prefs.selectedAccountId)) {
      targetId = prefs.selectedAccountId;
    } else {
      const live = accounts.find((a) => a.isLive && !exSet.has(a.id));
      const any = accounts.find((a) => !exSet.has(a.id));
      targetId = live?.id || any?.id || '';
    }
    if (!targetId) return { ok: false, error: '没有可用的账号凭据', region: reg };
    const cred = await vault.ensureFreshCredential(reg, targetId, c.refreshCredential, { force });
    return cred || { ok: false, error: '读取凭据失败', region: reg };
  }

  const memberIds = effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds);
  if (!memberIds.length) {
    return { ok: false, error: '账号池已启用，但尚未勾选任何账号入池', region: reg };
  }

  await refreshDepletedPoolCredits(reg).catch(() => {});
  const probes = readPoolProbes(reg);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const members = memberIds.map((id) => {
    const acc = byId.get(id);
    const cached = creditsCache.get(`${reg}:${id}`);
    return {
      accountId: id,
      tokenExpiresAtMs: acc?.expiresAt || 0,
      credits: cached?.data || null,
      probe: probes[id],
    };
  });

  const ranked = rankPool(members, Date.now(), prefs.orderAccountIds);
  const chosen = ranked.find((m) => m.usable && !exSet.has(m.accountId));
  if (!chosen) {
    return { ok: false, error: explainPoolShortfall(ranked), region: reg, poolExhausted: true };
  }

  rotatedAccountByRegion[reg] = chosen.accountId;
  const cred = await vault.ensureFreshCredential(reg, chosen.accountId, c.refreshCredential, { force });
  return cred || { ok: false, error: '读取凭据失败', region: reg };
}

export function recordLiveFailure(region, accountId, accountName, { status = 0, body = '', retryAfter = null, modelId = '' } = {}) {
  if (!accountId || status === 0) return;
  const reg = vault.normalizeRegion(region);
  const kind = classifyUpstreamError(status, body);
  if (kind === 'client') return;
  const outcome = outcomeOfFailure(status, body);
  const probes = readPoolProbes(reg);
  const retryAtMs = parseUpstreamResetAt(body, retryAfter, Date.now());
  const msg = redactUpstreamText(body);
  probes[accountId] = mergePoolProbe(probes[accountId], {
    outcome,
    atMs: Date.now(),
    source: 'live-request',
    modelId,
    accountName,
    retryAtMs,
    message: msg,
  });
  writePoolProbes(reg, probes);
}

export function recordLiveSuccess(region, accountId, accountName = '', modelId = '') {
  if (!accountId) return;
  const reg = vault.normalizeRegion(region);
  const probes = readPoolProbes(reg);
  const prev = probes[accountId];
  if (prev && prev.outcome !== 'ok') {
    probes[accountId] = mergePoolProbe(prev, {
      outcome: 'ok',
      atMs: Date.now(),
      source: 'live-request',
      modelId: modelId || prev.modelId,
      accountName,
    });
    writePoolProbes(reg, probes);
  }
}

// ---------------- 账号探活 / 批量测试 ----------------

export function probeRequestBody(modelId, inputTokens = 25000) {
  const n = PROBE_TOKEN_CHOICES.includes(Number(inputTokens)) ? Number(inputTokens) : 25000;
  // 每份约 4 tokens（"check ping test " 16 chars ≈ 4 tokens），限定上限防超长
  const repeatCount = Math.max(10, Math.min(30000, Math.round(n / 4)));
  const padding = 'check ping test '.repeat(repeatCount).trim();
  return JSON.stringify({
    model: modelId,
    messages: [
      { role: 'system', content: 'You are a connectivity check. Reply with a single word.' },
      { role: 'user', content: `Reply OK.\n${padding}` },
    ],
    max_tokens: 1,
    stream: true,
  });
}

async function drainResponse(res) {
  try {
    if (res?.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } else if (res?.text) {
      await res.text();
    }
  } catch {}
}

export function isTransportFailure(result) {
  if (!result) return true;
  if (result.status === 0) return true;
  return result.outcome === 'credential-rejected' && String(result.message || '').startsWith('no stored credential');
}

export async function testAccount(region = 'cn', accountId = '', { modelId = '', inputTokens, client } = {}) {
  const reg = vault.normalizeRegion(region);
  const prefs = readPoolPrefs(reg);
  const c = client || (await getClient());
  const cred = await vault.ensureFreshCredential(reg, accountId, c.refreshCredential);
  if (!cred) {
    return { accountId, accountName: accountId.slice(0, 8), result: { modelId, outcome: 'credential-rejected', status: 0, message: 'no stored credential' } };
  }
  let targetModel = modelId;
  if (!targetModel) {
    const m = await c.listModels(reg, cred).catch(() => ({ models: [] }));
    targetModel = resolveTargetModel(prefs.targetModelId, m.models || []).modelId;
  }
  const tokens = inputTokens ?? prefs.probeInputTokens;
  const bodyJson = probeRequestBody(targetModel, tokens);
  const startedAt = Date.now();
  const ans = await c.probeChat(cred, bodyJson);
  const elapsedMs = Date.now() - startedAt;

  let result;
  if (ans.ok) {
    await drainResponse(ans.response);
    result = { modelId: targetModel, outcome: 'ok', status: ans.status || 200, elapsedMs };
  } else if (ans.status === 0) {
    result = { modelId: targetModel, outcome: 'failed', status: 0, elapsedMs, message: redactUpstreamText(ans.body || 'transport error') };
  } else {
    const outcome = outcomeOfFailure(ans.status, ans.body);
    const retryAtMs = parseUpstreamResetAt(ans.body, ans.retryAfter, Date.now());
    result = {
      modelId: targetModel,
      outcome,
      status: ans.status,
      elapsedMs,
      ...(retryAtMs !== undefined ? { retryAtMs } : {}),
      message: redactUpstreamText(ans.body),
    };
  }

  // 非传输异常写入 probe 存储；传输异常（status===0）绝不拉黑健康账号
  if (!isTransportFailure(result)) {
    const probes = readPoolProbes(reg);
    probes[accountId] = mergePoolProbe(probes[accountId], {
      outcome: result.outcome,
      atMs: Date.now(),
      source: 'test-batch',
      modelId: targetModel,
      accountName: cred.accountName,
      retryAtMs: result.retryAtMs,
      message: result.message,
    });
    writePoolProbes(reg, probes);
  }

  return { accountId, accountName: cred.accountName, result };
}

export async function testAllAccounts(region = 'cn', { accountIds = null, modelId = '', inputTokens, client } = {}) {
  const reg = vault.normalizeRegion(region);
  const prefs = readPoolPrefs(reg);
  const accounts = await vault.listAccounts(reg);
  const targets = Array.isArray(accountIds) && accountIds.length
    ? effectiveMembersOf(accounts.map((a) => a.id), accountIds)
    : effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds);
  if (!targets.length) return { ok: false, error: '请先在账号池勾选要测试的账号', rows: [] };

  const c = client || (await getClient());
  let resolvedModel = modelId;
  if (!resolvedModel) {
    const firstCred = await vault.ensureFreshCredential(reg, targets[0], c.refreshCredential);
    const m = firstCred ? await c.listModels(reg, firstCred).catch(() => ({ models: [] })) : { models: [] };
    resolvedModel = resolveTargetModel(prefs.targetModelId, m.models || []).modelId;
  }

  const rows = [];
  for (let i = 0; i < targets.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, BATCH_STEP_DELAY_MS));
    const row = await testAccount(reg, targets[i], { modelId: resolvedModel, inputTokens, client: c });
    rows.push(row);
  }
  const okCount = rows.filter((r) => r.result.outcome === 'ok').length;
  return { ok: true, region: reg, modelId: resolvedModel, total: rows.length, okCount, rows };
}

// ---------------- 每日签到 & 自动签到状态机 ----------------

export function localDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function readDayDone(region, nowMs = Date.now()) {
  const today = localDayKey(nowMs);
  const doc = readJsonSafe(daydonePath(region), { version: 1, day: today, done: {} });
  if (doc?.day !== today) return { version: 1, day: today, done: {} };
  return { version: 1, day: today, done: doc.done && typeof doc.done === 'object' ? doc.done : {} };
}

function markDayDone(region, accountId, info, nowMs = Date.now()) {
  const doc = readDayDone(region, nowMs);
  doc.done[accountId] = { ...info, atMs: nowMs };
  writeJsonAtomic(daydonePath(region), doc);
  return doc;
}

export function emptyAutoCheckinState(day = localDayKey()) {
  return {
    version: 1,
    day,
    doneAccountIds: [],
    scopeSize: 0,
    failures: 0,
    lastAttemptAtMs: 0,
    lastError: '',
  };
}

export function readAutoCheckinState(region = 'cn', nowMs = Date.now()) {
  const today = localDayKey(nowMs);
  const doc = readJsonSafe(autoCheckinPath(region), null);
  if (!doc || doc.day !== today) return emptyAutoCheckinState(today);
  return {
    version: 1,
    day: today,
    doneAccountIds: Array.isArray(doc.doneAccountIds) ? [...new Set(doc.doneAccountIds)] : [],
    scopeSize: Number(doc.scopeSize || 0),
    failures: Number(doc.failures || 0),
    lastAttemptAtMs: Number(doc.lastAttemptAtMs || 0),
    lastError: typeof doc.lastError === 'string' ? doc.lastError : '',
  };
}

function writeAutoCheckinState(region, state) {
  writeJsonAtomic(autoCheckinPath(region), state);
}

export function foldAutoCheckinAttempt(prevState, rows, scopeSize, nowMs = Date.now()) {
  const today = localDayKey(nowMs);
  const base = prevState && prevState.day === today ? prevState : emptyAutoCheckinState(today);
  const doneSet = new Set(base.doneAccountIds || []);
  let progressed = 0;
  let failedMsg = '';
  let hasFailure = false;

  for (const row of rows || []) {
    if (row.status === 'claimed' || row.status === 'already' || row.status === 'skipped') {
      if (!doneSet.has(row.accountId)) {
        doneSet.add(row.accountId);
        progressed++;
      }
    } else if (row.status === 'failed') {
      hasFailure = true;
      if (!failedMsg && row.message) failedMsg = row.message;
    }
  }

  return {
    version: 1,
    day: today,
    doneAccountIds: [...doneSet],
    scopeSize: Number(scopeSize || 0),
    failures: progressed > 0 || !hasFailure ? 0 : (base.failures || 0) + 1,
    lastAttemptAtMs: nowMs,
    lastError: hasFailure ? failedMsg || '签到失败' : '',
  };
}

export function nextAutoCheckinDelayMs(state, nowMs = Date.now()) {
  const today = localDayKey(nowMs);
  if (!state || state.day !== today) return 0;
  if (state.scopeSize > 0 && state.doneAccountIds.length >= state.scopeSize && !state.lastError) {
    return AUTO_CHECKIN_IDLE_MS;
  }
  if ((state.failures || 0) > 0) {
    const idx = Math.min(state.failures - 1, AUTO_CHECKIN_BACKOFF_MS.length);
    const backoff = idx < AUTO_CHECKIN_BACKOFF_MS.length ? AUTO_CHECKIN_BACKOFF_MS[idx] : AUTO_CHECKIN_TAIL_MS;
    const dueAt = (state.lastAttemptAtMs || nowMs) + backoff;
    return Math.max(0, dueAt - nowMs);
  }
  if (!state.lastAttemptAtMs) return 0;
  return AUTO_CHECKIN_IDLE_MS;
}

export function todayAutoCheckinSummary(state, nowMs = Date.now()) {
  if (!state || state.day !== localDayKey(nowMs)) return null;
  return {
    day: state.day,
    done: (state.doneAccountIds || []).length,
    total: Number(state.scopeSize || 0),
    failures: Number(state.failures || 0),
    lastAttemptAtMs: state.lastAttemptAtMs || 0,
    lastError: state.lastError || '',
  };
}

export async function checkinOne(region = 'cn', accountId = '', { client, nowMs = Date.now } = {}) {
  const reg = vault.normalizeRegion(region);
  if (reg !== 'cn') {
    return { accountId, accountName: '', status: 'unsupported', message: '仅国内版支持每日签到' };
  }
  const c = client || (await getClient());
  const cred = await vault.ensureFreshCredential(reg, accountId, c.refreshCredential);
  if (!cred) {
    return { accountId, accountName: accountId.slice(0, 8), status: 'failed', message: '凭据不存在' };
  }
  const base = { accountId: cred.accountId, accountName: cred.accountName };
  if (cred.enterprise) {
    markDayDone(reg, cred.accountId, { status: 'skipped' }, nowMs());
    return { ...base, status: 'skipped', message: '企业账号不支持每日签到' };
  }
  try {
    const st = await c.fetchCheckinStatus(cred);
    if (!st.ok) {
      return { ...base, status: 'failed', message: st.error || '查询签到状态失败' };
    }
    if (!st.active) {
      return { ...base, status: 'failed', message: '今日签到活动未开启' };
    }
    if (st.todayCheckedIn) {
      markDayDone(reg, cred.accountId, { status: 'already', credit: st.todayCredit || st.dailyCredit, streakDays: st.streakDays }, nowMs());
      return {
        ...base,
        status: 'already',
        credit: st.todayCredit || st.dailyCredit || 0,
        streakDays: st.streakDays || 0,
      };
    }
    const res = await c.claimDailyCheckin(cred);
    if (!res.ok) {
      return { ...base, status: 'failed', message: res.error || '签到领取失败' };
    }
    markDayDone(reg, cred.accountId, { status: 'claimed', credit: res.credit, streakDays: res.streakDays }, nowMs());
    return {
      ...base,
      status: 'claimed',
      credit: res.credit || 0,
      streakDays: res.streakDays || 0,
      isStreakDay: Boolean(res.isStreakDay),
    };
  } catch (e) {
    return { ...base, status: 'failed', message: e.message };
  }
}

export async function checkinAllAccounts(region = 'cn', { accountIds = null, client, nowMs = Date.now, stepDelayMs = BATCH_STEP_DELAY_MS } = {}) {
  const reg = vault.normalizeRegion(region);
  if (reg !== 'cn') {
    return { ok: false, error: '仅国内版支持每日签到', rows: [] };
  }
  const prefs = readPoolPrefs(reg);
  const accounts = await vault.listAccounts(reg);
  const targets =
    Array.isArray(accountIds) && accountIds.length
      ? effectiveMembersOf(accounts.map((a) => a.id), accountIds)
      : effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds);

  if (!targets.length) {
    return { ok: false, error: '请先在账号池勾选要签到的账号', rows: [] };
  }

  const c = client || (await getClient());
  const rows = [];
  for (let i = 0; i < targets.length; i++) {
    if (i > 0 && stepDelayMs > 0) await new Promise((r) => setTimeout(r, stepDelayMs));
    rows.push(await checkinOne(reg, targets[i], { client: c, nowMs }));
  }

  // 签到成功后刷新对应账号余额，并自动解除 out-of-credit 隔离
  const okIds = rows.filter((r) => r.status === 'claimed' || r.status === 'already').map((r) => r.accountId);
  if (okIds.length) {
    const queryStartedAtMs = nowMs();
    const creditResults = new Map();
    await mapLimit(okIds, 3, async (id) => {
      const cr = await readCreditsForAccount(reg, id, { force: true, client: c }).catch((e) => ({ ok: false, error: e.message }));
      creditResults.set(id, cr);
    });
    const probes = readPoolProbes(reg);
    const rec = reconcilePoolCredits(probes, creditResults, queryStartedAtMs);
    if (rec.changed) writePoolProbes(reg, rec.probes);
  }

  const summary = {
    total: rows.length,
    claimed: rows.filter((r) => r.status === 'claimed').length,
    already: rows.filter((r) => r.status === 'already').length,
    skipped: rows.filter((r) => r.status === 'skipped').length,
    failed: rows.filter((r) => r.status === 'failed').length,
  };
  return { ok: true, region: reg, rows, summary };
}

// ---------------- 自动签到后台调度器 ----------------

export async function autoCheckinTick(region = 'cn', { nowMs = Date.now } = {}) {
  const reg = vault.normalizeRegion(region);
  if (reg !== 'cn') return null;
  if (autoCheckinRunning[reg]) return null;

  const prefs = readPoolPrefs(reg);
  if (!prefs.autoCheckin) return null;

  autoCheckinRunning[reg] = true;
  try {
    const accounts = await vault.listAccounts(reg);
    let scopeIds = effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds);
    // 若用户未勾选入池成员但开启了自动签到，兜底签到当前活跃非企业账号
    if (!scopeIds.length && accounts.length) {
      const fallbackId =
        (prefs.selectedAccountId && accounts.find((a) => a.id === prefs.selectedAccountId)?.id) ||
        accounts.find((a) => a.isLive)?.id ||
        accounts[0]?.id;
      if (fallbackId) scopeIds = [fallbackId];
    }

    const nonEnterpriseScope = scopeIds.filter((id) => !accounts.find((a) => a.id === id)?.enterprise);
    const now = nowMs();
    const prevState = readAutoCheckinState(reg, now);
    const daydone = readDayDone(reg, now);
    const doneSet = new Set([...(prevState.doneAccountIds || []), ...Object.keys(daydone.done || {})]);
    const pendingIds = nonEnterpriseScope.filter((id) => !doneSet.has(id));

    let nextState;
    if (!pendingIds.length) {
      nextState = {
        ...prevState,
        day: localDayKey(now),
        doneAccountIds: [...new Set([...doneSet].filter((id) => nonEnterpriseScope.includes(id)))],
        scopeSize: nonEnterpriseScope.length,
        lastError: '',
      };
    } else {
      log.info(`自动签到（${reg}）：开始处理 ${pendingIds.length} 个待签到账号…`);
      const batch = await checkinAllAccounts(reg, { accountIds: pendingIds, nowMs });
      nextState = foldAutoCheckinAttempt(prevState, batch.rows, nonEnterpriseScope.length, nowMs());
      const { claimed = 0, already = 0, failed = 0 } = batch.summary || {};
      log.info(`自动签到（${reg}）完成：新签 ${claimed}，已签 ${already}，失败 ${failed}`);
    }

    writeAutoCheckinState(reg, nextState);
    if (readPoolPrefs(reg).autoCheckin) {
      scheduleAutoCheckin(reg, nextAutoCheckinDelayMs(nextState, nowMs()));
    }
    return nextState;
  } catch (e) {
    log.warn(`自动签到（${reg}）异常：${e.message}`);
    const prev = readAutoCheckinState(reg, nowMs());
    const errState = { ...prev, failures: (prev.failures || 0) + 1, lastAttemptAtMs: nowMs(), lastError: e.message };
    writeAutoCheckinState(reg, errState);
    if (readPoolPrefs(reg).autoCheckin) {
      scheduleAutoCheckin(reg, nextAutoCheckinDelayMs(errState, nowMs()));
    }
    return errState;
  } finally {
    autoCheckinRunning[reg] = false;
  }
}

function scheduleAutoCheckin(region, delayMs) {
  const reg = vault.normalizeRegion(region);
  if (autoCheckinTimers[reg]) {
    clearTimeout(autoCheckinTimers[reg]);
    autoCheckinTimers[reg] = null;
  }
  if (reg !== 'cn') return;
  const prefs = readPoolPrefs(reg);
  if (!prefs.autoCheckin) return;
  const delay = Math.max(0, Number(delayMs) || 0);
  const t = setTimeout(() => {
    autoCheckinTimers[reg] = null;
    autoCheckinTick(reg).catch(() => {});
  }, delay);
  t.unref?.();
  autoCheckinTimers[reg] = t;
}

export function syncAutoCheckin() {
  const prefs = readPoolPrefs('cn');
  if (!prefs.autoCheckin) {
    if (autoCheckinTimers.cn) {
      clearTimeout(autoCheckinTimers.cn);
      autoCheckinTimers.cn = null;
    }
    return false;
  }
  const st = readAutoCheckinState('cn');
  const delay = nextAutoCheckinDelayMs(st, Date.now());
  scheduleAutoCheckin('cn', delay);
  return true;
}

export function stopAutoCheckin() {
  for (const reg of ['cn', 'global']) {
    if (autoCheckinTimers[reg]) {
      clearTimeout(autoCheckinTimers[reg]);
      autoCheckinTimers[reg] = null;
    }
  }
}

// ---------------- 管理台聚合快照 ----------------

export async function getPoolSnapshot(region = 'cn', { detail = 'fast' } = {}) {
  const reg = vault.normalizeRegion(region);
  const now = Date.now();
  const accounts = await vault.listAccounts(reg, { sync: true, forceSync: detail === 'full' });
  const prefs = readPoolPrefs(reg);
  const c = await getClient();

  const queryStartedAtMs = Date.now();
  const creditResults = new Map();
  if (accounts.length) {
    await mapLimit(accounts, 4, async (acc) => {
      const cached = creditsCache.get(`${reg}:${acc.id}`);
      if (detail !== 'full' && cached && Date.now() - cached.atMs < CREDITS_CACHE_TTL_MS) {
        creditResults.set(acc.id, cached.data);
      } else {
        const cr = await readCreditsForAccount(reg, acc.id, { force: detail === 'full', client: c }).catch((e) => ({ ok: false, total: 0, error: e.message }));
        creditResults.set(acc.id, cr);
      }
    });
  }

  let probes = readPoolProbes(reg);
  if (creditResults.size) {
    const rec = reconcilePoolCredits(probes, creditResults, queryStartedAtMs);
    if (rec.changed) {
      probes = rec.probes;
      writePoolProbes(reg, probes);
    }
  }

  const daydone = reg === 'cn' ? readDayDone(reg, now).done : {};
  const memberSet = new Set(effectiveMembersOf(accounts.map((a) => a.id), prefs.memberAccountIds));
  const rawMembers = [];
  const others = [];

  for (const acc of accounts) {
    const cr = creditResults.get(acc.id) || null;
    const probe = probes[acc.id] || null;
    const ex = exclusionOf(probe, now);
    const checkin = reg === 'cn' ? daydone[acc.id] || null : null;
    const item = {
      ...acc,
      accountId: acc.id,
      tokenExpiresAtMs: acc.expiresAt || 0,
      inPool: memberSet.has(acc.id),
      credits: cr,
      probe,
      exclusion: ex || null,
      usable: !ex,
      checkinToday: checkin,
    };
    if (item.inPool) rawMembers.push(item);
    else others.push(item);
  }

  const ranked = rankPool(rawMembers, now, prefs.orderAccountIds);

  // 解析目标测试模型选项（用任意可用账号拉一次目录，读失败不影响面板渲染）
  let catalogModels = [];
  const sampleAcc = ranked.find((x) => x.usable) || accounts[0];
  if (sampleAcc) {
    const cred = await vault.ensureFreshCredential(reg, sampleAcc.id, c.refreshCredential);
    if (cred) {
      const m = await c.listModels(reg, cred).catch(() => ({ models: [] }));
      catalogModels = m.models || [];
    }
  }

  let activeAccountId = '';
  if (prefs.enabled) {
    const top = ranked.find((x) => x.usable);
    activeAccountId = rotatedAccountByRegion[reg] && ranked.some((x) => x.id === rotatedAccountByRegion[reg] && x.usable)
      ? rotatedAccountByRegion[reg]
      : top?.id || '';
  } else {
    activeAccountId =
      (prefs.selectedAccountId && accounts.some((a) => a.id === prefs.selectedAccountId) ? prefs.selectedAccountId : '') ||
      accounts.find((a) => a.isLive)?.id ||
      accounts[0]?.id ||
      '';
  }

  return {
    ok: true,
    region: reg,
    checkinSupported: reg === 'cn',
    prefs,
    activeAccountId,
    ranked,
    others,
    totalAccounts: accounts.length,
    usableMemberCount: ranked.filter((x) => x.usable).length,
    catalogModels,
    resolvedTargetModel: resolveTargetModel(prefs.targetModelId, catalogModels),
    probeTokenChoices: PROBE_TOKEN_CHOICES,
    autoCheckinToday: reg === 'cn' ? todayAutoCheckinSummary(readAutoCheckinState('cn', now), now) : null,
  };
}
