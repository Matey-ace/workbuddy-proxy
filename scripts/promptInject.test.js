// 前置提示词注入单元测试与服务开关集成测试
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pi-test-'));
process.env.WB_DATA_DIR = TMP_DIR;
process.env.WB_DISABLE_DESKTOP_SCAN = '1';

const pi = await import('../src/promptInject.js');
const wb = await import('../src/workbuddy.js');
const upstream = await import('../src/upstream.js');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.log('  ✗ ' + name + ' → ' + (e.stack || e.message));
  }
}

try {
  console.log('[A] 关闭开关与默认不修改消息');
  await test('默认关闭或 enabled=false 时原样放行', () => {
    const raw = pi.savePromptInjectConfig({ enabled: false, prompt: 'PREFIX_ONLY' });
    assert.equal(raw.enabled, false);

    const msgs = [{ role: 'user', content: 'hello' }];
    const prep = wb.prepareBody({ model: 'glm-5.3', messages: msgs }, 'cn');
    assert.deepEqual(prep.messages, msgs);

    const prepAi = wb.prepareBody({ model: 'glm-5.3', messages: msgs }, 'ai');
    assert.equal(prepAi.messages[0].content, wb.DEFAULT_SYSTEM_PROMPT);

    const up = upstream.toUpstreamBody({ model: 'wb-pro', messages: msgs }, { convId: null, stream: true });
    assert.deepEqual(up.messages, msgs);
  });

  console.log('[B] prepend / replace / append / 多模态 / postPrompt');
  await test('prepend 插入无 system 对话与合并已有 string system', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'prepend', prompt: 'SYS_HEAD', postPrompt: 'SYS_TAIL' });
    const r1 = pi.applyPromptInjection({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r1.meta.injected, true);
    assert.equal(r1.payload.messages[0].role, 'system');
    assert.equal(r1.payload.messages[0].content, 'SYS_HEAD\n\nSYS_TAIL');
    assert.equal(r1.payload.messages[1].role, 'user');

    const r2 = pi.applyPromptInjection({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'ORIG_SYS' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.equal(r2.payload.messages[0].content, 'SYS_HEAD\n\nORIG_SYS\n\nSYS_TAIL');
  });

  await test('多模态 array content 保留非文本块', () => {
    const orig = [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'ORIG' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      },
      { role: 'user', content: 'look' },
    ];
    const r = pi.applyPromptInjection({ model: 'glm-5.3', messages: orig });
    assert.ok(Array.isArray(r.payload.messages[0].content));
    assert.equal(r.payload.messages[0].content[0].type, 'text');
    assert.equal(r.payload.messages[0].content[0].text, 'SYS_HEAD\n\nORIG\n\nSYS_TAIL');
    assert.equal(r.payload.messages[0].content[1].type, 'image_url');
  });

  await test('replace 与 append 模式行为正确', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'replace', prompt: 'NEW_ONLY', postPrompt: '' });
    const rep = pi.applyPromptInjection({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'DROP_ME' },
        { role: 'user', content: 'q' },
      ],
    });
    assert.equal(rep.payload.messages.length, 2);
    assert.equal(rep.payload.messages[0].content, 'NEW_ONLY');

    pi.savePromptInjectConfig({ enabled: true, mode: 'append', prompt: 'APPEND_HEAD', postPrompt: 'APPEND_END' });
    const app = pi.applyPromptInjection({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'BASE_SYS' },
        { role: 'user', content: 'q' },
      ],
    });
    assert.equal(app.payload.messages[0].content, 'BASE_SYS\n\nAPPEND_HEAD\n\nAPPEND_END');
  });

  console.log('[C] ChatML 规范化、去重与身份清洗');
  await test('normalizeChatmlLayout 拆分粘连行并补全闭合标签', () => {
    const raw = '\uFEFF<|im_start|>system:<project_instructions>\nRULE_1\r\nRULE_2';
    const norm = pi.normalizeChatmlLayout(raw);
    assert.equal(norm, '<|im_start|>system:\n<project_instructions>\nRULE_1\nRULE_2\n</project_instructions>');
  });

  await test('dedupe 避免多轮重复注入与空白变体重复', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'prepend', dedupe: true, normalizeChatml: false, prompt: 'LINE_ONE\nLINE_TWO', postPrompt: '' });
    const r = pi.applyPromptInjection({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'LINE_ONE   LINE_TWO\n\nREAL_CTX' },
        { role: 'user', content: 'go' },
      ],
    });
    assert.equal(r.payload.messages[0].content, 'LINE_ONE\nLINE_TWO\n\nREAL_CTX');
  });

  await test('stripIdentity 清洗下游宿主身份句并保留注入前缀', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'prepend', stripIdentity: true, normalizeChatml: false, prompt: 'CUSTOM_OP', postPrompt: '' });
    const r = pi.applyPromptInjection({
      model: 'glm-5.3',
      messages: [
        { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. You are a helpful software engineer assistant.\nKEEP_THIS_TASK' },
        { role: 'user', content: 'go' },
      ],
    });
    assert.equal(r.payload.messages[0].content, 'CUSTOM_OP\n\nKEEP_THIS_TASK');
  });

  console.log('[D] 多预设与按模型覆盖 + 文件导入 + 上游管线联动');
  await test('预设 CRUD 与按模型精确/通配符/__off__覆盖', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'prepend', prompt: 'MAIN_PROMPT', postPrompt: '' });
    pi.savePreset({ id: 'ds-ops', name: 'DeepSeek Ops', content: 'DS_PRESET', activate: false });
    pi.savePreset({ id: 'glm-ops', name: 'GLM Ops', content: 'GLM_PRESET', activate: true });
    pi.savePromptInjectConfig({
      modelOverrides: {
        'deepseek-*': 'ds-ops',
        'gpt-5.6-luna': '__off__',
      },
    });

    const ds = pi.applyPromptInjection({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'a' }] });
    assert.equal(ds.meta.presetId, 'ds-ops');
    assert.equal(ds.payload.messages[0].content, 'DS_PRESET');

    const off = pi.applyPromptInjection({ model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'a' }] });
    assert.equal(off.meta.injected, false);
    assert.equal(off.meta.reason, 'model-disabled');

    const def = pi.applyPromptInjection({ model: 'kimi-k3-1', messages: [{ role: 'user', content: 'a' }] });
    assert.equal(def.meta.presetId, 'glm-ops');
    assert.equal(def.payload.messages[0].content, 'GLM_PRESET');

    pi.deletePreset('glm-ops');
    const afterDel = pi.readPromptInjectConfig();
    assert.equal(afterDel.activePresetId, '');
  });

  await test('importFromLocalFile 读取合法文件并拒绝缺失/超大文件', () => {
    const md = path.join(TMP_DIR, 'sample-inject.md');
    fs.writeFileSync(md, 'LOCAL_FILE_PROMPT', 'utf8');
    const res = pi.importFromLocalFile(md);
    assert.equal(res.content, 'LOCAL_FILE_PROMPT');
    assert.throws(() => pi.importFromLocalFile(path.join(TMP_DIR, 'nope.md')));

    const big = path.join(TMP_DIR, 'too-big.md');
    fs.writeFileSync(big, 'x'.repeat(pi.MAX_PROMPT_BYTES + 100), 'utf8');
    assert.throws(() => pi.importFromLocalFile(big));
  });

  await test('workbuddy.prepareBody (ai) 与 upstream.toUpstreamBody 正确携带前置提示词', () => {
    pi.savePromptInjectConfig({ enabled: true, mode: 'prepend', normalizeChatml: false, prompt: 'EDGE_SYS', postPrompt: '', modelOverrides: {} });
    const prepAi = wb.prepareBody({ model: 'hy4free', messages: [{ role: 'user', content: 'hi' }] }, 'ai');
    assert.equal(prepAi.messages[0].role, 'system');
    assert.equal(prepAi.messages[0].content, 'EDGE_SYS');

    const upBody = upstream.toUpstreamBody(
      { model: 'wb-pro', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'fn1', description: 'd', parameters: {} } }] },
      { convId: null, stream: false }
    );
    assert.ok(upBody.messages[0].content.startsWith('EDGE_SYS'));
    assert.ok(upBody.messages[0].content.includes('fn1'));
  });

  console.log('[E] 服务运行时 HTTP /api/prompt-inject/toggle 动态开关集成测试');
  await test('HTTP 接口实时开关与预览生效', async () => {
    const srvData = path.join(TMP_DIR, 'srv-e2e');
    fs.mkdirSync(srvData, { recursive: true });
    const srvPort = 8793;
    const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(srvPort),
        HOST: '127.0.0.1',
        WB_DATA_DIR: srvData,
        WB_UPSTREAM_MODE: 'web',
        WB_DISABLE_DESKTOP_SCAN: '1',
        ADMIN_PASSWORD: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const waitReady = async () => {
        for (let i = 0; i < 30; i++) {
          try {
            const r = await fetch(`http://127.0.0.1:${srvPort}/health`);
            if (r.ok) return;
          } catch {}
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error('server boot timeout');
      };
      await waitReady();

      const saveRes = await (
        await fetch(`http://127.0.0.1:${srvPort}/api/prompt-inject`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false, prompt: 'HTTP_PREFIX' }),
        })
      ).json();
      assert.equal(saveRes.ok, true);
      assert.equal(saveRes.config.enabled, false);

      const offPrev = await (
        await fetch(`http://127.0.0.1:${srvPort}/api/prompt-inject/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hello' }] }),
        })
      ).json();
      assert.equal(offPrev.meta.injected, false);

      const togOn = await (
        await fetch(`http://127.0.0.1:${srvPort}/api/prompt-inject/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        })
      ).json();
      assert.equal(togOn.enabled, true);

      const onPrev = await (
        await fetch(`http://127.0.0.1:${srvPort}/api/prompt-inject/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hello' }] }),
        })
      ).json();
      assert.equal(onPrev.meta.injected, true);
      assert.equal(onPrev.messages[0].content, 'HTTP_PREFIX');

      const st = await (await fetch(`http://127.0.0.1:${srvPort}/api/status`)).json();
      assert.equal(st.promptInject?.enabled, true);
    } finally {
      child.kill();
    }
  });
} finally {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(`\npromptInject.test.js: ${passed} 通过, ${failed} 失败`);
if (failed > 0) process.exit(1);
