// 自测：解析器 + 上游连通性（不需要真实上游也能跑解析器部分）
import assert from 'node:assert';
import { __test } from '../src/toolParser.js';
import { ToolCallExtractor } from '../src/toolParser.js';

let pass = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.log('  ✗ ' + name + ' → ' + e.message);
    process.exitCode = 1;
  }
}

console.log('[1] 工具调用解析');t('fence 代码块解析', () => {
  const ex = new ToolCallExtractor({ enabled: true, mode: 'auto' });
  const r = ex.push('好的，我来查一下：\n```json\n{"tool_calls":[{"id":"c1","type":"function","function":{"name":"get_weather","arguments":{"city":"北京"}}}]}\n```\n');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, 'get_weather');
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { city: '北京' });
  assert.ok(!r.plain.includes('get_weather'));
});

t('流式分片跨 chunk 解析', () => {
  const ex = new ToolCallExtractor({ enabled: true, mode: 'auto' });
  const s = '前缀文本```json\n{"tool_calls":[{"id":"c2","function":{"name":"search","arguments":{"q":"abc"}}}]}\n```后缀';
  let calls = [];
  let plain = '';
  for (let i = 0; i < s.length; i += 7) {
    const r = ex.push(s.slice(i, i + 7));
    calls.push(...r.toolCalls);
    plain += r.plain;
  }
  assert.equal(calls.length, 1, '应解析出 1 个调用');
  assert.equal(calls[0].function.name, 'search');
  assert.ok(plain.includes('前缀文本') && plain.includes('后缀'), '普通文本应保留');
});

t('裸 JSON 对象解析', () => {
  const ex = new ToolCallExtractor({ enabled: true, mode: 'json' });
  const r = ex.push('调用工具: {"name":"calc","arguments":{"expr":"1+1"}} 结束');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, 'calc');
});

t('普通文本不误判', () => {
  const ex = new ToolCallExtractor({ enabled: true, mode: 'auto' });
  const r = ex.push('这里有个 JSON 例子 {"a": 1} 但它不是工具调用。');
  assert.equal(r.toolCalls.length, 0);
  assert.ok(r.plain.includes('不是工具调用'));
});

t('normalize 多种形态', () => {
  const { normalize } = __test;
  assert.equal(normalize({ name: 'f', arguments: { x: 1 } })[0].function.name, 'f');
  assert.equal(normalize({ function_call: { name: 'g', arguments: '{}' } })[0].function.name, 'g');
  assert.equal(normalize({ tool_calls: [{ id: 'z', function: { name: 'h', arguments: '{}' } }] })[0].id, 'z');
  assert.equal(normalize({ foo: 1 }).length, 0);
});

t('findClose 括号平衡', () => {
  const { findClose } = __test;
  const s = 'xx{"a":{"b":1}}yy';
  assert.equal(s[findClose(s, s.indexOf('{'))], '}');
  assert.equal(findClose('{"a":', 0), -1);
});

console.log('[1.5] 会话亲和性');
{
  const { deriveStableConversationId } = await import('../src/affinity.js');
  const base = { model: 'glm-5.3', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }] };
  const id = deriveStableConversationId(base);
  t('同前缀派生稳定', () => assert.equal(deriveStableConversationId(base), id));
  t('v4 UUID 形状', () => assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
  t('追加历史不变', () =>
    assert.equal(deriveStableConversationId({ ...base, messages: [...base.messages, { role: 'assistant', content: 'x' }, { role: 'user', content: 'again' }] }), id));
  t('换首条 user 则变', () =>
    assert.notEqual(deriveStableConversationId({ ...base, messages: [base.messages[0], { role: 'user', content: 'other' }] }), id));
  t('无 system 回退随机', () => assert.equal(deriveStableConversationId({ model: 'x', messages: [{ role: 'user', content: 'a' }] }), undefined));
  t('跳过注入上下文块', () =>
    assert.notEqual(
      deriveStableConversationId({ model: 'glm-5.3', messages: [{ role: 'system', content: 's' }, { role: 'user', content: '<system-reminder>x</system-reminder>' }, { role: 'user', content: 'real' }] }),
      undefined
    ));
}

console.log('[2] 上游连通性（需要已配置凭证）');
try {
  const { probe } = await import('../src/upstream.js');
  const { loadAccounts } = await import('../src/auth.js');
  const n = loadAccounts();
  if (!n) {
    console.log('  - 跳过：未配置凭证（data/cookie.txt 为空）');
  } else {
    const r = await probe({ probeMessage: 'ping' });
    console.log('  ' + (r.ok ? '✓' : '✗') + ' upstream probe → ' + JSON.stringify(r).slice(0, 200));
    if (!r.ok) process.exitCode = 1;
  }
} catch (e) {
  console.log('  ✗ 探测异常: ' + e.message);
  process.exitCode = 1;
}

console.log(pass + ' 个解析器用例通过');

console.log('[3] 账号池与自动签到自测');
const { execFileSync } = await import('node:child_process');
const pathMod = await import('node:path');
const { fileURLToPath } = await import('node:url');
const __dir = pathMod.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [pathMod.join(__dir, 'pool.test.js')], { stdio: 'inherit' });

console.log('[4] 前置提示词注入自测');
execFileSync(process.execPath, [pathMod.join(__dir, 'promptInject.test.js')], { stdio: 'inherit' });
