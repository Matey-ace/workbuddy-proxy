// 本地多账号凭据保险箱 + OAuth 扫码/网页登录 + JSON 导入导出
// 所有运行时文件均落在 DATA_DIR/vault/<region>/ 下（受 .gitignore 保护，绝不回写桌面端 auth 文件）
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { scanDesktopCredentials, workbuddyAccountId } from './creddecrypt.js';
import log from './logger.js';

export const VAULT_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DESKTOP_SYNC_THROTTLE_MS = 15 * 1000;
const OAUTH_TTL_MS = 600 * 1000;

const lastSyncAt = { cn: 0, global: 0 };
const liveAccountByRegion = { cn: '', global: '' };
const refreshInFlight = new Map();
const pendingOAuth = new Map();

export function normalizeRegion(region) {
  const r = String(region || 'cn').trim().toLowerCase();
  return r === 'global' || r === 'ai' ? 'global' : 'cn';
}

export function productOfRegion(region) {
  return normalizeRegion(region) === 'global' ? 'ai' : 'cn';
}

/**
 * 严格域名识别（用于导入校验，防止未知域名或跨区凭据混入对应区域保险箱）
 */
export function knownRegionOf(domain) {
  const lowered = String(domain || '').trim().toLowerCase();
  if (!lowered) return undefined;
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global';
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global';
  if (lowered === 'workbuddy.cn' || lowered.endsWith('.workbuddy.cn')) return 'cn';
  if (lowered === 'codebuddy.cn' || lowered.endsWith('.codebuddy.cn')) return 'cn';
  if (lowered === 'copilot.tencent.com' || lowered.endsWith('.copilot.tencent.com')) return 'cn';
  return undefined;
}

export function defaultDomainForRegion(region) {
  return normalizeRegion(region) === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn';
}

export function billingBaseForRegion(region, domain = '') {
  if (normalizeRegion(region) === 'global') {
    const d = String(domain || '').trim().toLowerCase();
    if (d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
    return process.env.WB_GLOBAL_BILLING_BASE || 'https://www.workbuddy.ai';
  }
  return process.env.WB_CN_BILLING_BASE || 'https://www.codebuddy.cn';
}

function vaultDir(region) {
  const root = process.env.WB_DATA_DIR ? path.resolve(process.env.WB_DATA_DIR) : DATA_DIR;
  return path.join(root, 'vault', normalizeRegion(region));
}

function entryPath(region, accountId) {
  if (!VAULT_ACCOUNT_ID_RE.test(String(accountId || ''))) {
    throw new Error(`非法 accountId: ${accountId}`);
  }
  return path.join(vaultDir(region), `${accountId}.json`);
}

function dismissedPath(region) {
  return path.join(vaultDir(region), '.dismissed.json');
}

export function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readDismissed(region) {
  const raw = readJsonSafe(dismissedPath(region), []);
  return new Set(Array.isArray(raw) ? raw.filter((x) => VAULT_ACCOUNT_ID_RE.test(String(x))) : []);
}

function writeDismissed(region, set) {
  const list = [...set].filter((x) => VAULT_ACCOUNT_ID_RE.test(String(x)));
  if (!list.length) {
    try {
      if (fs.existsSync(dismissedPath(region))) fs.unlinkSync(dismissedPath(region));
    } catch {}
    return;
  }
  writeJsonAtomic(dismissedPath(region), list);
}

function readEntry(region, accountId) {
  if (!VAULT_ACCOUNT_ID_RE.test(String(accountId || ''))) return null;
  const rec = readJsonSafe(entryPath(region, accountId), null);
  if (!rec || !rec.auth?.accessToken) return null;
  return rec;
}

function readAllEntries(region) {
  const dir = vaultDir(region);
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const id = name.slice(0, -5);
    if (!VAULT_ACCOUNT_ID_RE.test(id)) continue;
    const rec = readEntry(region, id);
    if (rec) entries.push(rec);
  }
  return entries;
}

function normalizeEpochMs(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

function toRecord(region, cred, refreshedFrom = 'desktop') {
  const reg = normalizeRegion(region);
  const acc = {
    uid: String(cred.uid || '').trim(),
    uin: String(cred.uin || '').trim(),
    nickname: String(cred.nickname || '').trim(),
    displayName: String(cred.displayName || '').trim(),
    enterpriseUserName: String(cred.enterpriseUserName || '').trim(),
    enterpriseId: String(cred.enterpriseId || '').trim(),
  };
  const accountName = acc.displayName || acc.enterpriseUserName || acc.nickname || String(cred.accountName || '').trim();
  const accountId =
    cred.accountId && VAULT_ACCOUNT_ID_RE.test(cred.accountId)
      ? cred.accountId
      : workbuddyAccountId({ uin: acc.uin, uid: acc.uid, nickname: accountName });

  const expiresAt = normalizeEpochMs(cred.expiresAt);
  const refreshExpiresAt = normalizeEpochMs(cred.refreshExpiresAt);
  const lastRefreshTime = normalizeEpochMs(cred.lastRefreshTime);
  const refreshedAtMs = normalizeEpochMs(cred.refreshedAtMs) || lastRefreshTime || Date.now();

  return {
    version: 1,
    accountId,
    region: reg,
    refreshedAtMs,
    refreshedFrom,
    auth: {
      accessToken: String(cred.accessToken || '').trim(),
      refreshToken: String(cred.refreshToken || '').trim(),
      domain: String(cred.domain || '').trim() || defaultDomainForRegion(reg),
      expiresAt,
      refreshExpiresAt,
      lastRefreshTime,
    },
    account: acc,
  };
}

function isFresherRecord(incoming, existing) {
  if (!existing) return true;
  if (incoming.refreshedFrom === 'oauth' || incoming.refreshedFrom === 'refresh') {
    return incoming.refreshedAtMs >= (existing.refreshedAtMs || 0);
  }
  const incRefresh = incoming.auth?.lastRefreshTime || incoming.refreshedAtMs || 0;
  const exRefresh = existing.refreshedAtMs || existing.auth?.lastRefreshTime || 0;
  if (incRefresh && exRefresh && incRefresh !== exRefresh) return incRefresh > exRefresh;
  const incExp = incoming.auth?.expiresAt || 0;
  const exExp = existing.auth?.expiresAt || 0;
  if (incExp && exExp && incExp !== exExp) return incExp > exExp;
  return false;
}

function summarizeRecord(rec, liveId = '') {
  const acc = rec.account || {};
  const auth = rec.auth || {};
  const name = acc.displayName || acc.enterpriseUserName || acc.nickname || acc.uid || acc.uin || rec.accountId.slice(0, 8);
  return {
    id: rec.accountId,
    accountId: rec.accountId,
    name,
    uid: acc.uid || '',
    uin: acc.uin || '',
    nickname: acc.nickname || '',
    displayName: acc.displayName || '',
    enterpriseUserName: acc.enterpriseUserName || '',
    enterpriseId: acc.enterpriseId || '',
    enterprise: Boolean(acc.enterpriseId),
    domain: auth.domain || defaultDomainForRegion(rec.region),
    region: rec.region,
    expiresAt: auth.expiresAt || 0,
    refreshExpiresAt: auth.refreshExpiresAt || 0,
    hasRefresh: Boolean(auth.refreshToken),
    refreshedAtMs: rec.refreshedAtMs || 0,
    source: rec.refreshedFrom || 'desktop',
    isLive: liveId === rec.accountId,
  };
}

function toCredential(rec) {
  if (!rec || !rec.auth?.accessToken) return null;
  const reg = normalizeRegion(rec.region);
  const acc = rec.account || {};
  const auth = rec.auth || {};
  const accountName = acc.displayName || acc.enterpriseUserName || acc.nickname || acc.uid || acc.uin || rec.accountId.slice(0, 8);
  return {
    ok: true,
    id: rec.accountId,
    accountId: rec.accountId,
    name: accountName,
    accountName,
    region: reg,
    product: productOfRegion(reg),
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken || null,
    domain: auth.domain || defaultDomainForRegion(reg),
    expiresAt: auth.expiresAt || 0,
    refreshExpiresAt: auth.refreshExpiresAt || 0,
    lastRefreshTime: auth.lastRefreshTime || 0,
    uid: acc.uid || '',
    uin: acc.uin || '',
    nickname: acc.nickname || '',
    displayName: acc.displayName || '',
    enterpriseUserName: acc.enterpriseUserName || '',
    enterpriseId: acc.enterpriseId || '',
    enterprise: Boolean(acc.enterpriseId),
    source: rec.refreshedFrom || 'vault',
    refreshedAtMs: rec.refreshedAtMs || 0,
  };
}

/**
 * 从本机桌面端（实时文件 + 备份文件）增量合并账号到本地 vault。
 * 已移除并记入 .dismissed.json 的账号不会自动加回，除非调用 rescanRegion。
 */
export async function syncFromDesktop(region = 'cn', { force = false, forceKey = false } = {}) {
  const reg = normalizeRegion(region);
  const now = Date.now();
  if (!force && now - (lastSyncAt[reg] || 0) < DESKTOP_SYNC_THROTTLE_MS) {
    return { synced: 0, liveAccountId: liveAccountByRegion[reg] || '', skipped: true };
  }
  lastSyncAt[reg] = now;

  const scan = await scanDesktopCredentials(productOfRegion(reg), { forceKey });
  liveAccountByRegion[reg] = scan.liveAccountId || '';
  const dismissed = readDismissed(reg);

  let synced = 0;
  for (const cred of scan.credentials || []) {
    if (dismissed.has(cred.accountId)) continue;
    const incoming = toRecord(reg, cred, cred.isLive ? 'desktop' : 'desktop-backup');
    const existing = readEntry(reg, incoming.accountId);
    if (!existing || isFresherRecord(incoming, existing)) {
      writeJsonAtomic(entryPath(reg, incoming.accountId), incoming);
      synced++;
    }
  }
  return {
    synced,
    found: (scan.credentials || []).length,
    liveAccountId: liveAccountByRegion[reg],
    errors: scan.errors || [],
  };
}

export async function rescanRegion(region = 'cn') {
  const reg = normalizeRegion(region);
  writeDismissed(reg, new Set());
  lastSyncAt[reg] = 0;
  const res = await syncFromDesktop(reg, { force: true, forceKey: true });
  return { ok: true, region: reg, ...res, accounts: await listAccounts(reg, { sync: false }) };
}

export async function listAccounts(region = 'cn', { sync = true, forceSync = false } = {}) {
  const reg = normalizeRegion(region);
  if (sync) await syncFromDesktop(reg, { force: forceSync });
  const liveId = liveAccountByRegion[reg] || '';
  return readAllEntries(reg)
    .map((rec) => summarizeRecord(rec, liveId))
    .sort((a, b) => {
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      return (b.refreshedAtMs || 0) - (a.refreshedAtMs || 0);
    });
}

export function getCredential(region = 'cn', accountId = '') {
  const reg = normalizeRegion(region);
  if (!accountId) return null;
  const rec = readEntry(reg, accountId);
  return toCredential(rec);
}

export function getLiveAccountId(region = 'cn') {
  return liveAccountByRegion[normalizeRegion(region)] || '';
}

export function saveAccount(region = 'cn', cred = {}, refreshedFrom = 'import') {
  const reg = normalizeRegion(region);
  const rec = toRecord(reg, cred, refreshedFrom);
  if (!rec.auth.accessToken) throw new Error('缺少 accessToken');
  const existing = readEntry(reg, rec.accountId);
  // 若新记录缺少 refreshToken 或 uid 等元信息，保留旧记录中较完整的字段
  if (existing) {
    if (!rec.auth.refreshToken && existing.auth?.refreshToken) rec.auth.refreshToken = existing.auth.refreshToken;
    for (const k of ['uid', 'uin', 'nickname', 'displayName', 'enterpriseUserName', 'enterpriseId']) {
      if (!rec.account[k] && existing.account?.[k]) rec.account[k] = existing.account[k];
    }
  }
  writeJsonAtomic(entryPath(reg, rec.accountId), rec);
  const dismissed = readDismissed(reg);
  if (dismissed.delete(rec.accountId)) writeDismissed(reg, dismissed);
  return {
    summary: summarizeRecord(rec, liveAccountByRegion[reg] || ''),
    created: !existing,
  };
}

export function removeAccount(region = 'cn', accountId = '') {
  const reg = normalizeRegion(region);
  if (!VAULT_ACCOUNT_ID_RE.test(String(accountId || ''))) {
    return { ok: false, error: '无效的 accountId' };
  }
  const fp = entryPath(reg, accountId);
  let existed = false;
  try {
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
      existed = true;
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const dismissed = readDismissed(reg);
  dismissed.add(accountId);
  writeDismissed(reg, dismissed);
  return { ok: true, existed, accountId };
}

/**
 * 确保凭据未过期（提前 5 分钟按单飞锁刷新并写回 vault，不回写桌面端）。
 */
export async function ensureFreshCredential(region, accountId, refreshFn, { force = false } = {}) {
  const reg = normalizeRegion(region);
  const cred = getCredential(reg, accountId);
  if (!cred) return null;
  const expiresSoon = cred.expiresAt > 0 && cred.expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS;
  if ((!force && !expiresSoon) || !cred.refreshToken || typeof refreshFn !== 'function') {
    return cred;
  }

  const key = `${reg}:${accountId}`;
  if (refreshInFlight.has(key)) return refreshInFlight.get(key);

  const task = (async () => {
    try {
      const refreshed = await refreshFn(cred);
      if (refreshed?.ok && refreshed.accessToken) {
        const nextCred = {
          ...cred,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || cred.refreshToken,
          expiresAt: refreshed.expiresAt || (refreshed.expiresIn ? Date.now() + Number(refreshed.expiresIn) * 1000 : cred.expiresAt),
          lastRefreshTime: Date.now(),
          refreshedAtMs: Date.now(),
        };
        saveAccount(reg, nextCred, 'refresh');
        return getCredential(reg, accountId) || { ...nextCred, ok: true };
      }
      return cred;
    } catch (e) {
      log.warn(`账号 ${cred.name} 刷新 token 异常: ${e.message}`);
      return cred;
    } finally {
      refreshInFlight.delete(key);
    }
  })();

  refreshInFlight.set(key, task);
  return task;
}

// ---------------- OAuth 网页/扫码登录 ----------------

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function pruneExpiredOAuth() {
  const now = Date.now();
  for (const [k, v] of pendingOAuth.entries()) {
    if (now > v.expiresAtMs) pendingOAuth.delete(k);
  }
}

export async function oauthStart(region = 'cn') {
  pruneExpiredOAuth();
  const reg = normalizeRegion(region);
  const base = billingBaseForRegion(reg);
  const res = await fetch(`${base}/v2/plugin/auth/state?platform=workbuddy`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: base,
      Referer: `${base}/`,
    },
    body: '{}',
  });
  const txt = await res.text();
  let json;
  try {
    json = JSON.parse(txt);
  } catch {
    throw new Error(`OAuth state 接口返回非 JSON (${res.status}): ${txt.slice(0, 120)}`);
  }
  const d = json?.data ?? json;
  const state = d?.state || '';
  if (!res.ok || !state) {
    throw new Error(json?.msg || json?.message || `OAuth state 创建失败 (${res.status})`);
  }
  const authUrl = d?.authUrl || `${base}/login?state=${encodeURIComponent(state)}`;
  const now = Date.now();
  pendingOAuth.set(state, { region: reg, base, createdAtMs: now, expiresAtMs: now + OAUTH_TTL_MS });
  return { ok: true, region: reg, state, authUrl, expiresInSec: Math.round(OAUTH_TTL_MS / 1000) };
}

async function fetchOAuthProfile(base, domain, accessToken) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    Authorization: `Bearer ${accessToken}`,
    'X-Domain': domain,
    Origin: base,
    Referer: `${base}/`,
  };
  for (const p of ['/v2/plugin/account', '/v2/plugin/login/account']) {
    try {
      const res = await fetch(`${base}${p}`, { headers });
      if (!res.ok) continue;
      const j = await res.json().catch(() => null);
      const d = j?.data ?? j;
      if (d && (d.uid || d.uin || d.nickname || d.displayName)) return d;
    } catch {}
  }
  return {};
}

export async function oauthPoll(region = 'cn', state = '') {
  pruneExpiredOAuth();
  const s = String(state || '').trim();
  if (!s) return { ok: false, status: 'error', error: '缺少 OAuth state' };
  const session = pendingOAuth.get(s);
  const reg = session ? session.region : normalizeRegion(region);
  const base = session ? session.base : billingBaseForRegion(reg);
  if (session && Date.now() > session.expiresAtMs) {
    pendingOAuth.delete(s);
    return { ok: false, status: 'expired', error: '登录会话已过期，请重新发起' };
  }

  let res;
  try {
    res = await fetch(`${base}/v2/plugin/auth/token?state=${encodeURIComponent(s)}`, {
      headers: { Accept: 'application/json, text/plain, */*', Origin: base, Referer: `${base}/` },
    });
  } catch (e) {
    return { ok: true, status: 'pending', message: e.message };
  }

  const txt = await res.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch {
    return { ok: true, status: 'pending' };
  }
  const code = json?.code;
  const d = json?.data ?? json;
  const accessToken = d?.accessToken || d?.access_token || '';
  if (!accessToken || (code !== undefined && code !== 0 && code !== 200)) {
    return { ok: true, status: 'pending', message: json?.msg || '' };
  }

  const domain = d?.domain || defaultDomainForRegion(reg);
  const profile = await fetchOAuthProfile(base, domain, accessToken);
  const jwt = decodeJwtPayload(accessToken) || {};

  const uid = String(profile.uid || d?.uid || jwt.uid || jwt.sub || '').trim();
  const uin = String(profile.uin || d?.uin || jwt.uin || '').trim();
  const nickname = String(profile.nickname || d?.nickname || jwt.nickname || jwt.preferred_username || '').trim();
  const displayName = String(profile.displayName || d?.displayName || '').trim();
  const enterpriseUserName = String(profile.enterpriseUserName || d?.enterpriseUserName || '').trim();
  const enterpriseId = String(profile.enterpriseId || d?.enterpriseId || '').trim();

  const expiresInSec = Number(d?.expiresIn || d?.expires_in || 0);
  const expiresAt = normalizeEpochMs(d?.expiresAt) || (expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : Date.now() + 30 * 86400_000);
  const refreshExpiresAt = normalizeEpochMs(d?.refreshExpiresAt) || 0;

  const { summary } = saveAccount(
    reg,
    {
      accessToken,
      refreshToken: d?.refreshToken || d?.refresh_token || '',
      domain,
      expiresAt,
      refreshExpiresAt,
      lastRefreshTime: Date.now(),
      refreshedAtMs: Date.now(),
      uid,
      uin,
      nickname,
      displayName,
      enterpriseUserName,
      enterpriseId,
    },
    'oauth'
  );

  pendingOAuth.delete(s);
  return { ok: true, status: 'done', account: summary };
}

// ---------------- DSH 兼容导入导出格式 ----------------

export function exportAccounts(region = 'cn') {
  const reg = normalizeRegion(region);
  return readAllEntries(reg).map((rec) => {
    const acc = rec.account || {};
    const auth = rec.auth || {};
    return {
      access_token: auth.accessToken,
      refresh_token: auth.refreshToken || '',
      uid: acc.uid || '',
      uin: acc.uin || '',
      nickname: acc.nickname || '',
      displayName: acc.displayName || '',
      enterpriseUserName: acc.enterpriseUserName || '',
      enterpriseId: acc.enterpriseId || '',
      domain: auth.domain || defaultDomainForRegion(reg),
      expiresAt: auth.expiresAt || 0,
      refreshExpiresAt: auth.refreshExpiresAt || 0,
    };
  });
}

export function parseTransferPayload(input) {
  let raw = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('导入内容为空');
    raw = JSON.parse(trimmed);
  }
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.accounts)
      ? raw.accounts
      : Array.isArray(raw?.data)
        ? raw.data
        : Array.isArray(raw?.records)
          ? raw.records
          : null;
  if (!list) throw new Error('导入 JSON 必须是数组或包含 accounts/data/records 字段的对象');

  return list.map((item, index) => {
    const rec = item && typeof item === 'object' ? item : {};
    let rawObj = {};
    if (typeof rec.auth_raw === 'string' && rec.auth_raw.trim().startsWith('{')) {
      try {
        rawObj = JSON.parse(rec.auth_raw);
      } catch {}
    } else if (rec.auth_raw && typeof rec.auth_raw === 'object') {
      rawObj = rec.auth_raw;
    }
    const rawAcc = rawObj.account || rawObj;
    const rawAuth = rawObj.auth || rawObj;

    const accessToken = String(rec.access_token || rec.accessToken || rawAuth.accessToken || '').trim();
    const refreshToken = String(rec.refresh_token || rec.refreshToken || rawAuth.refreshToken || '').trim();
    const uid = String(rec.uid || rawAcc.uid || '').trim();
    const uin = String(rec.uin || rawAcc.uin || '').trim();
    const nickname = String(rec.nickname || rawAcc.nickname || '').trim();
    const displayName = String(rec.displayName || rawAcc.displayName || '').trim();
    const enterpriseUserName = String(rec.enterpriseUserName || rawAcc.enterpriseUserName || '').trim();
    const enterpriseId = String(rec.enterpriseId || rawAcc.enterpriseId || '').trim();
    const email = String(rec.email || rawAcc.email || '').trim();
    const domain = String(rec.domain || rawAuth.domain || '').trim();
    const expiresAt = normalizeEpochMs(Number(rec.expiresAt || rawAuth.expiresAt || 0));
    const refreshExpiresAt = normalizeEpochMs(Number(rec.refreshExpiresAt || rawAuth.refreshExpiresAt || 0));

    return {
      index,
      accessToken,
      refreshToken,
      uid,
      uin,
      nickname,
      displayName,
      enterpriseUserName,
      enterpriseId,
      email,
      domain,
      expiresAt,
      refreshExpiresAt,
    };
  });
}

/**
 * 脱敏预览（绝对不回传明文 token）
 */
export function previewImport(input, targetRegion = 'cn') {
  const reg = normalizeRegion(targetRegion);
  const parsed = parseTransferPayload(input);
  return parsed.map((r) => {
    const detectedRegion = knownRegionOf(r.domain);
    const hasToken = Boolean(r.accessToken);
    const matchesRegion = Boolean(detectedRegion && detectedRegion === reg);
    let reason = '';
    if (!hasToken) reason = '缺少 access_token';
    else if (!r.domain) reason = '缺少 domain';
    else if (!detectedRegion) reason = `未知域名 ${r.domain}`;
    else if (!matchesRegion) reason = `属于${detectedRegion === 'global' ? '国际版' : '国内版'}，与当前区域不匹配`;

    return {
      index: r.index,
      uid: r.uid,
      nickname: r.displayName || r.enterpriseUserName || r.nickname || r.email || '-',
      email: r.email,
      domain: r.domain,
      detectedRegion: detectedRegion || null,
      matchesRegion,
      hasToken,
      valid: hasToken && matchesRegion,
      reason,
    };
  });
}

export function importAccounts(input, targetRegion = 'cn', { indices = null } = {}) {
  const reg = normalizeRegion(targetRegion);
  const parsed = parseTransferPayload(input);
  const selected = Array.isArray(indices) ? new Set(indices.map(Number)) : null;

  const seenIds = new Set();
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const details = [];

  for (const r of parsed) {
    if (selected && !selected.has(r.index)) continue;
    const detected = knownRegionOf(r.domain);
    if (!r.accessToken) {
      skipped++;
      details.push({ index: r.index, status: 'skipped', reason: '缺少 access_token' });
      continue;
    }
    if (!detected || detected !== reg) {
      skipped++;
      details.push({ index: r.index, status: 'skipped', reason: detected ? `跨区域名 (${r.domain})` : `未识别域名 (${r.domain || '空'})` });
      continue;
    }

    const label = r.displayName || r.enterpriseUserName || r.nickname;
    const accountId = workbuddyAccountId({ uin: r.uin, uid: r.uid, nickname: label });
    if (seenIds.has(accountId)) {
      skipped++;
      details.push({ index: r.index, accountId, status: 'skipped', reason: '同批次重复账号' });
      continue;
    }
    seenIds.add(accountId);

    const { summary, created } = saveAccount(
      reg,
      {
        accountId,
        accessToken: r.accessToken,
        refreshToken: r.refreshToken,
        domain: r.domain,
        expiresAt: r.expiresAt,
        refreshExpiresAt: r.refreshExpiresAt,
        lastRefreshTime: Date.now(),
        refreshedAtMs: Date.now(),
        uid: r.uid,
        uin: r.uin,
        nickname: r.nickname,
        displayName: r.displayName,
        enterpriseUserName: r.enterpriseUserName,
        enterpriseId: r.enterpriseId,
      },
      'import'
    );
    if (created) imported++;
    else updated++;
    details.push({ index: r.index, accountId: summary.id, name: summary.name, status: created ? 'imported' : 'updated' });
  }

  return { ok: true, region: reg, imported, updated, skipped, details };
}
