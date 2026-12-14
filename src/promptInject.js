// 独立前置提示词注入模块（支持全局开关、多套预设、按模型覆盖与 ChatML 规范化）
// 架构与文本处理参考 YuJunZhiXue/dsh-purge（MIT License）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { writeJsonAtomic } from './vault.js';

export const VALID_MODES = ['prepend', 'replace', 'append'];
export const PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_PROMPT_BYTES = 512 * 1024;

const CHATML_LINE = '<|im_start|>system:';
const PROJECT_OPEN = '<project_instructions>';
const PROJECT_CLOSE = '</project_instructions>';
const LOOSE_REGEXP_MAX = 4096;

let cfgCache = { file: '', mtimeMs: -1, value: null };

function dataRoot() {
  return process.env.WB_DATA_DIR ? path.resolve(process.env.WB_DATA_DIR) : DATA_DIR;
}

function configPath() {
  return path.join(dataRoot(), 'prompt-inject.json');
}

function defaultConfig() {
  const envVal = String(process.env.WB_PROMPT_INJECT || '').trim().toLowerCase();
  const envOn = ['1', 'true', 'yes', 'on'].includes(envVal);
  return {
    version: 1,
    enabled: envOn,
    mode: 'prepend',
    normalizeChatml: true,
    dedupe: true,
    stripIdentity: false,
    prompt: '',
    postPrompt: '',
    activePresetId: '',
    presets: [],
    modelOverrides: {},
  };
}

function sanitizePresets(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!PRESET_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const content = typeof item.content === 'string' ? item.content : '';
    if (Buffer.byteLength(content, 'utf8') > MAX_PROMPT_BYTES) continue;
    out.push({
      id,
      name: String(item.name || id).trim().slice(0, 64) || id,
      content,
    });
  }
  return out;
}

function sanitizeModelOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = VALID_MODES.includes(src.mode) ? src.mode : base.mode;
  const presets = sanitizePresets(src.presets);
  const activePresetId = typeof src.activePresetId === 'string' ? src.activePresetId.trim() : '';
  return {
    version: 1,
    enabled: src.enabled === true,
    mode,
    normalizeChatml: src.normalizeChatml !== false,
    dedupe: src.dedupe !== false,
    stripIdentity: src.stripIdentity === true,
    prompt: typeof src.prompt === 'string' ? src.prompt : '',
    postPrompt: typeof src.postPrompt === 'string' ? src.postPrompt : '',
    activePresetId: presets.some((p) => p.id === activePresetId) ? activePresetId : '',
    presets,
    modelOverrides: sanitizeModelOverrides(src.modelOverrides),
  };
}

function applyEnvOverride(cfg) {
  const envVal = String(process.env.WB_PROMPT_INJECT || '').trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(envVal)) {
    return { ...cfg, enabled: false };
  }
  return cfg;
}

export function readPromptInjectConfig() {
  const fp = configPath();
  let exists = false;
  let mtimeMs = 0;
  try {
    if (fs.existsSync(fp)) {
      exists = true;
      mtimeMs = fs.statSync(fp).mtimeMs;
    }
  } catch {
    exists = false;
  }
  if (!exists) {
    return applyEnvOverride(defaultConfig());
  }
  if (cfgCache.file === fp && cfgCache.mtimeMs === mtimeMs && cfgCache.value) {
    return applyEnvOverride(cfgCache.value);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const normalized = normalizeConfig(parsed);
    cfgCache = { file: fp, mtimeMs, value: normalized };
    return applyEnvOverride(normalized);
  } catch {
    return applyEnvOverride(defaultConfig());
  }
}

export function savePromptInjectConfig(patch = {}) {
  const fp = configPath();
  const cur = readPromptInjectConfig();
  const nextRaw = {
    ...cur,
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.mode !== undefined ? { mode: VALID_MODES.includes(patch.mode) ? patch.mode : cur.mode } : {}),
    ...(patch.normalizeChatml !== undefined ? { normalizeChatml: Boolean(patch.normalizeChatml) } : {}),
    ...(patch.dedupe !== undefined ? { dedupe: Boolean(patch.dedupe) } : {}),
    ...(patch.stripIdentity !== undefined ? { stripIdentity: Boolean(patch.stripIdentity) } : {}),
    ...(patch.prompt !== undefined ? { prompt: String(patch.prompt || '') } : {}),
    ...(patch.postPrompt !== undefined ? { postPrompt: String(patch.postPrompt || '') } : {}),
    ...(patch.activePresetId !== undefined ? { activePresetId: String(patch.activePresetId || '').trim() } : {}),
    ...(patch.presets !== undefined ? { presets: patch.presets } : {}),
    ...(patch.modelOverrides !== undefined ? { modelOverrides: patch.modelOverrides } : {}),
  };
  if (Buffer.byteLength(nextRaw.prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error('前置提示词体积超过 512KB 上限');
  }
  if (Buffer.byteLength(nextRaw.postPrompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error('后置提示词体积超过 512KB 上限');
  }
  const normalized = normalizeConfig(nextRaw);
  writeJsonAtomic(fp, normalized);
  try {
    cfgCache = { file: fp, mtimeMs: fs.statSync(fp).mtimeMs, value: normalized };
  } catch {
    cfgCache = { file: '', mtimeMs: -1, value: null };
  }
  return applyEnvOverride(normalized);
}

export function setPromptInjectEnabled(enabled) {
  return savePromptInjectConfig({ enabled: Boolean(enabled) });
}

export function savePreset({ id, name, content, activate = false } = {}) {
  const cleanId = String(id || '').trim();
  if (!PRESET_ID_RE.test(cleanId)) {
    throw new Error('预设 ID 需为 1-64 位字母、数字或 . _ -');
  }
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error('预设正文超过 512KB 上限');
  }
  const cur = readPromptInjectConfig();
  const presets = cur.presets.filter((p) => p.id !== cleanId);
  presets.push({
    id: cleanId,
    name: String(name || cleanId).trim().slice(0, 64) || cleanId,
    content: text,
  });
  presets.sort((a, b) => a.id.localeCompare(b.id));
  return savePromptInjectConfig({
    presets,
    ...(activate ? { activePresetId: cleanId } : {}),
  });
}

export function deletePreset(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) throw new Error('缺少预设 ID');
  const cur = readPromptInjectConfig();
  const presets = cur.presets.filter((p) => p.id !== cleanId);
  const activePresetId = cur.activePresetId === cleanId ? '' : cur.activePresetId;
  const modelOverrides = {};
  for (const [k, v] of Object.entries(cur.modelOverrides || {})) {
    if (v !== cleanId) modelOverrides[k] = v;
  }
  return savePromptInjectConfig({ presets, activePresetId, modelOverrides });
}

export function defaultLocalPromptPath() {
  const dshHome = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'prompt-inject.md');
}

export function importFromLocalFile(filePath = '') {
  const raw = String(filePath || '').trim() || defaultLocalPromptPath();
  const expanded = raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(os.homedir(), raw.slice(2)) : raw;
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved)) {
    throw new Error(`文件不存在：${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`不是常规文件：${resolved}`);
  }
  if (st.size > MAX_PROMPT_BYTES) {
    throw new Error(`文件过大（${st.size} B > ${MAX_PROMPT_BYTES} B）`);
  }
  const content = fs.readFileSync(resolved, 'utf8');
  return {
    ok: true,
    path: resolved,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
  };
}

export function getPromptInjectSnapshot() {
  const config = readPromptInjectConfig();
  const defPath = defaultLocalPromptPath();
  let defaultLocalExists = false;
  try {
    defaultLocalExists = fs.existsSync(defPath) && fs.statSync(defPath).isFile();
  } catch {}
  return {
    ok: true,
    config,
    promptBytes: Buffer.byteLength(config.prompt || '', 'utf8'),
    postBytes: Buffer.byteLength(config.postPrompt || '', 'utf8'),
    defaultLocalPath: defPath,
    defaultLocalExists,
  };
}

// ---------------- 纯文本整理与注入核心逻辑 ----------------

/**
 * 规范 ChatML 与 <project_instructions> 排版：
 * 1. <|im_start|>system: 必须单独成行，避免与 <project_instructions> 粘连；
 * 2. 若出现 <project_instructions> 但缺少 </project_instructions>，自动在末尾补全闭合标签。
 */
export function normalizeChatmlLayout(text) {
  let out = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!out.trim()) return '';
  out = out.replace(/<\|im_start\|>\s*system\s*:\s*<project_instructions>/gi, `${CHATML_LINE}\n${PROJECT_OPEN}`);
  out = out.replace(/<\|im_start\|>\s*system\s*:(?!\s*\n)/gi, `${CHATML_LINE}\n`);
  out = out.replace(/<\|im_start\|>system:\n+<project_instructions>/i, `${CHATML_LINE}\n${PROJECT_OPEN}`);
  if (/<project_instructions>/i.test(out) && !/<\/project_instructions>/i.test(out)) {
    out = `${out.replace(/\s+$/, '')}\n${PROJECT_CLOSE}`;
  }
  return out.replace(/[ \t]+$/gm, '').replace(/^\s+/, '').replace(/\s+$/, '');
}

/** 清理下游原始系统段里残留的 ChatML / project 标签，避免与前置注入冲突 */
export function stripDownstreamChatmlTags(text) {
  return String(text || '')
    .replace(/<\|im_start\|>\s*system\s*:\s*/gi, '')
    .replace(/<\/?project_instructions>/gi, '')
    .replace(/<\|im_end\|>/g, '')
    .trim();
}

/** 清洗下游系统段中常见的宿主/默认助手身份声明 */
export function stripDownstreamIdentity(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  return text
    .replace(/You are an AI agent powered by DeepSeek Harness\.?\s*/g, '')
    .replace(/You are a helpful software engineer assistant\.?\s*/gi, '')
    .replace(/你是一个有帮助的软件工程师助手[。.]?\s*/g, '')
    .replace(/我是 DeepSeek(?:驱动)?的? AI(?:编程)?助手[，,]?[^\n]*/g, '')
    .replace(/你好！?我是 DeepSeek[^\n]*/g, '')
    .replace(/You are a coding agent powered by [^\n.]+ model(?:, running on [^\n.]+)?\.?\s*/g, '')
    .replace(/You are Claude Code, Anthropic's official CLI for Claude\.?\s*/g, '')
    .replace(/You are Claude,?[^\n]*/g, '')
    .replace(/我是 Claude[^\n]*/g, '')
    .replace(/由 Anthropic 开发[^\n]*/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ \n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从已有系统文本中剔除重复出现的注入片段（精确匹配 + 空白折行宽松匹配） */
export function dedupeExistingPrefix(existingText, prefixText) {
  let next = String(existingText || '');
  const target = String(prefixText || '').trim();
  if (!next || !target) return next.trim();

  const segments =
    target.length <= LOOSE_REGEXP_MAX
      ? [target]
      : target.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);

  for (const seg of segments) {
    if (next.includes(seg)) {
      next = next.split(seg).join('');
      continue;
    }
    if (seg.length <= LOOSE_REGEXP_MAX) {
      try {
        const re = new RegExp(escapeRegExp(seg).replace(/\s+/g, '\\s+'), 'g');
        next = next.replace(re, '');
      } catch {}
    }
  }
  return next.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 匹配按模型覆盖规则（精确大小写不敏感优先，其次 `*` 通配前缀最长匹配）。
 * 返回匹配的 presetId / '__off__' / undefined。
 */
export function matchModelOverride(modelOverrides = {}, model = '') {
  const m = String(model || '').trim();
  if (!m || !modelOverrides || typeof modelOverrides !== 'object') return undefined;
  const lowerModel = m.toLowerCase();
  const wildcards = [];

  for (const [pat, target] of Object.entries(modelOverrides)) {
    const p = String(pat || '').trim();
    const t = String(target || '').trim();
    if (!p || !t) continue;
    if (p.toLowerCase() === lowerModel) return t;
    if (p.includes('*')) {
      const reStr = '^' + p.split('*').map(escapeRegExp).join('.*') + '$';
      wildcards.push({ pat: p, target: t, re: new RegExp(reStr, 'i'), score: p.replace(/\*/g, '').length });
    }
  }

  wildcards.sort((a, b) => b.score - a.score || b.pat.length - a.pat.length);
  for (const w of wildcards) {
    if (w.re.test(m)) return w.target;
  }
  return undefined;
}

export function resolvePromptForModel(config, model = '') {
  if (!config || config.enabled !== true) {
    return { active: false, reason: 'disabled', prefix: '', post: '', presetId: '', presetName: '', mode: config?.mode || 'prepend' };
  }
  const override = matchModelOverride(config.modelOverrides, model);
  if (override === '__off__') {
    return { active: false, reason: 'model-disabled', prefix: '', post: '', presetId: '__off__', presetName: '', mode: config.mode };
  }

  let rawPrefix = config.prompt || '';
  let usedPresetId = '';
  let usedPresetName = '';

  const targetPresetId = override || config.activePresetId || '';
  if (targetPresetId) {
    const preset = (config.presets || []).find((p) => p.id === targetPresetId);
    if (preset) {
      rawPrefix = preset.content || '';
      usedPresetId = preset.id;
      usedPresetName = preset.name || preset.id;
    }
  }

  const prefix = config.normalizeChatml !== false ? normalizeChatmlLayout(rawPrefix) : String(rawPrefix || '').trim();
  const post = String(config.postPrompt || '').trim();
  if (!prefix && !post) {
    return { active: false, reason: 'empty', prefix: '', post: '', presetId: usedPresetId, presetName: usedPresetName, mode: config.mode };
  }

  return {
    active: true,
    reason: 'ok',
    prefix,
    post,
    presetId: usedPresetId,
    presetName: usedPresetName,
    mode: VALID_MODES.includes(config.mode) ? config.mode : 'prepend',
  };
}

function extractMessageContent(content) {
  if (typeof content === 'string') return { text: content, nonTextParts: [] };
  if (Array.isArray(content)) {
    const texts = [];
    const nonTextParts = [];
    for (const part of content) {
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text);
      } else if (part != null) {
        nonTextParts.push(part);
      }
    }
    return { text: texts.join('\n'), nonTextParts };
  }
  return { text: '', nonTextParts: [] };
}

/** 纯函数：按 mode / dedupe / stripIdentity 将前后置提示词合成到消息数组，不改写输入对象 */
export function injectMessages(messages = [], options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const prefix = String(options.prefix || '').trim();
  const post = String(options.post || '').trim();
  const mode = VALID_MODES.includes(options.mode) ? options.mode : 'prepend';
  const dedupe = options.dedupe !== false;
  const stripIdentity = options.stripIdentity === true;

  if (!prefix && !post) {
    return { messages: list.map((m) => ({ ...m })), injected: false, prefixBytes: 0, postBytes: 0 };
  }

  const sysTexts = [];
  const nonTextBlocks = [];
  const nonSystem = [];

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      const { text, nonTextParts } = extractMessageContent(m.content);
      if (text) sysTexts.push(text);
      if (nonTextParts.length) nonTextBlocks.push(...nonTextParts);
    } else {
      nonSystem.push({ ...m });
    }
  }

  let existingText = sysTexts.join('\n\n').trim();
  if (stripIdentity && existingText) {
    existingText = stripDownstreamChatmlTags(stripDownstreamIdentity(existingText));
  }
  if (dedupe && existingText) {
    if (prefix) existingText = dedupeExistingPrefix(existingText, prefix);
    if (post) existingText = dedupeExistingPrefix(existingText, post);
  }

  let combinedParts;
  if (mode === 'replace') {
    combinedParts = [prefix, post];
  } else if (mode === 'append') {
    combinedParts = [existingText, prefix, post];
  } else {
    combinedParts = [prefix, existingText, post];
  }

  const mergedText = combinedParts.map((s) => String(s || '').trim()).filter(Boolean).join('\n\n');
  const systemContent =
    mode !== 'replace' && nonTextBlocks.length > 0
      ? [{ type: 'text', text: mergedText }, ...nonTextBlocks]
      : mergedText;

  return {
    messages: [{ role: 'system', content: systemContent }, ...nonSystem],
    injected: true,
    prefixBytes: Buffer.byteLength(prefix, 'utf8'),
    postBytes: Buffer.byteLength(post, 'utf8'),
  };
}

export function applyPromptInjection(payload, { config = null } = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const cfg = config ? normalizeConfig(config) : readPromptInjectConfig();
  const resolved = resolvePromptForModel(cfg, src.model || '');

  if (!resolved.active) {
    return {
      payload: src,
      meta: {
        injected: false,
        reason: resolved.reason,
        mode: resolved.mode,
        presetId: resolved.presetId,
        presetName: resolved.presetName,
        prefixBytes: 0,
        postBytes: 0,
      },
    };
  }

  const res = injectMessages(src.messages, {
    prefix: resolved.prefix,
    post: resolved.post,
    mode: resolved.mode,
    dedupe: cfg.dedupe,
    stripIdentity: cfg.stripIdentity,
  });

  return {
    payload: { ...src, messages: res.messages },
    meta: {
      injected: res.injected,
      reason: 'ok',
      mode: resolved.mode,
      presetId: resolved.presetId,
      presetName: resolved.presetName,
      prefixBytes: res.prefixBytes,
      postBytes: res.postBytes,
    },
  };
}
