// 会话亲和性（对齐 dsh-connect-workbuddy 5.24.15+ 的默认行为）
//
// 上游按 X-Conversation-ID 做缓存分区 / 路由亲和。插件实测（A/B + 独立复现，
// 87.1pp 收益）把 X-Conversation-ID 从"每次新随机"改成"由请求前缀派生的稳定值"，
// 同一前缀（model + system + 首条真实 user）的后续请求复用同一个 id。
// 只有 X-Conversation-ID 稳定；request / message id 仍然每次新生成。
//
// 派生方式：把前缀字段组成 JSON 数组喂给 SHA-256，取前 16 字节按 v4 形状格式化，
// 所以结果长得像普通 UUID，上游不会因为格式拒绝。
import { createHash } from 'node:crypto';

const SCHEME = 'dsh-stable-conversation-id/v1';
const EMPTY_KEYS = new Set(['null', '""', '[]', '{}']);

// 宿主注入的上下文块前缀：这些不是用户真实输入，参与哈希会让亲和性失效
const INJECTED_PREFIX = /^(?:<acp[^>]*>\s*)?(?:<system-reminder>|<environment_context>|<user_context|<billion-context>)/iu;
const ACP_LEADING_TAG = /^\s*<acp[^>]*>\s*/iu;

// 递归规范化：对象键排序、数组保序、undefined 归一为 null
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object' && value !== null) {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonicalize(value[k]);
    return out;
  }
  return value === undefined ? null : value;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && typeof p === 'object' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

function canonicalKey(content, stripAcp) {
  let v = canonicalize(content);
  if (stripAcp && Array.isArray(v)) {
    v = v.map((p) => {
      if (p && typeof p === 'object' && typeof p.text === 'string') {
        return { ...p, text: p.text.replace(ACP_LEADING_TAG, '') };
      }
      return p;
    });
  }
  return JSON.stringify(v);
}

function isInjected(message) {
  if (message.role !== 'user') return false;
  return INJECTED_PREFIX.test(textOf(message.content).replace(/^\s+/u, ''));
}

/**
 * 由请求体派生稳定的 X-Conversation-ID。
 * 不可用时（无 model / 无 system / 无真实 user）返回 undefined，调用方回退到随机 id。
 */
export function deriveStableConversationId(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const model = typeof body.model === 'string' ? body.model : '';
  const messages = body.messages;
  if (!model || !Array.isArray(messages)) return undefined;

  let systemKey;
  let firstUserKey;
  for (const m of messages) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (m.role === 'system' && systemKey === undefined) systemKey = canonicalKey(m.content, false);
    if (m.role === 'user' && firstUserKey === undefined && !isInjected(m)) firstUserKey = canonicalKey(m.content, true);
  }
  if (systemKey === undefined || EMPTY_KEYS.has(systemKey)) return undefined;
  if (firstUserKey === undefined || EMPTY_KEYS.has(firstUserKey)) return undefined;

  const digest = createHash('sha256').update(JSON.stringify([SCHEME, model, systemKey, firstUserKey]), 'utf8').digest();
  const b = Buffer.from(digest.subarray(0, 16));
  // 打成 v4 形状：版本位 4、变体位 10xx
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 是否启用稳定会话 id（默认开；WB_STABLE_CONVERSATION_ID=0 关闭） */
export function stableEnabled() {
  const v = String(process.env.WB_STABLE_CONVERSATION_ID ?? '1').toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(v);
}
