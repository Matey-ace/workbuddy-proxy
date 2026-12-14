// 账号池、故障自动切换、导入导出与每日自动签到单元测试 + 模拟上游容灾集成测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pool-test-'));
process.env.WB_DATA_DIR = TMP_DIR;
process.env.WB_DISABLE_DESKTOP_SCAN = '1';

const { workbuddyAccountId } = await import('../src/creddecrypt.js');
const vault = await import('../src/vault.js');
const pool = await import('../src/pool.js');
const wb = await import('../src/workbuddy.js');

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
  console.log('[A] 账号 ID 与保险箱导入导出');
  await test('workbuddyAccountId 确定性且按 uin > uid > nickname 取值', () => {
    const id1 = workbuddyAccountId({ uin: 'u100', uid: 'uid1', nickname: 'alice' });
    const id2 = workbuddyAccountId({ uin: 'u100', uid: 'uid2', nickname: 'bob' });
    const id3 = workbuddyAccountId({ uid: 'uid1', nickname: 'alice' });
    assert.match(id1, /^[0-9a-f]{24}$/);
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);
  });

  await test('导入脱敏预览与严格区域校验去重', () => {
    const payload = JSON.stringify([
      { access_token: 'secret-tok-1', domain: 'www.workbuddy.cn', uid: 'u1', nickname: 'CN1' },
      { access_token: 'secret-tok-2', domain: 'codebuddy.cn', uid: 'u2', nickname: 'CN2' },
      { access_token: 'secret-tok-3', domain: 'copilot.tencent.com', uid: 'u3', nickname: 'CN3' },
      { access_token: 'secret-tok-dup', domain: 'www.workbuddy.cn', uid: 'u1', nickname: 'CN1-dup' },
      { access_token: 'secret-tok-ai', domain: 'www.workbuddy.ai', uid: 'u4', nickname: 'GlobalUser' },
      { access_token: 'secret-tok-evil', domain: 'workbuddy.cn.evil.com', uid: 'u5', nickname: 'Evil' },
    ]);
    const prev = vault.previewImport(payload, 'cn');
    assert.equal(prev.length, 6);
    assert.equal(prev[0].valid, true);
    assert.equal(prev[4].valid, false);
    assert.equal(prev[5].valid, false);
    assert.ok(!JSON.stringify(prev).includes('secret-tok-1'), '预览绝不能泄露明文 token');

    const res = vault.importAccounts(payload, 'cn');
    assert.equal(res.imported, 3);
    assert.equal(res.skipped, 3);
  });

  console.log('[B] 错因分类、隔离冷却与重置时间解析');
  await test('classifyUpstreamError & outcomeOfFailure & isFailoverWorthy', () => {
    assert.equal(pool.classifyUpstreamError(402, ''), 'hard_credit');
    assert.equal(pool.classifyUpstreamError(400, '{"code": 14018}'), 'hard_credit');
    assert.equal(pool.classifyUpstreamError(200, '余额不足'), 'hard_credit');
    assert.equal(pool.isFailoverWorthy('hard_credit', 402), true);

    assert.equal(pool.classifyUpstreamError(401, ''), 'session_dead');
    assert.equal(pool.classifyUpstreamError(403, 'Offline user session not found'), 'session_dead');
    assert.equal(pool.isFailoverWorthy('session_dead', 401), true);

    assert.equal(pool.classifyUpstreamError(403, '{"code":11140,"displayMsg":"账号存在异常行为，已限制"}'), 'account_restricted');
    assert.equal(pool.isFailoverWorthy('account_restricted', 403), true);

    assert.equal(pool.classifyUpstreamError(403, '{"code":11140,"displayMsg":"内容安全拒绝"}'), 'policy_reject');
    assert.equal(pool.isFailoverWorthy('policy_reject', 403), false);

    assert.equal(pool.classifyUpstreamError(400, '{"code":"11128"}'), 'channel_reject');
    assert.equal(pool.isFailoverWorthy('channel_reject', 400), false);

    assert.equal(pool.classifyUpstreamError(429, '{"code":14003,"msg":"busy"}'), 'model_busy');
    assert.equal(pool.isFailoverWorthy('model_busy', 429), false);

    assert.equal(pool.classifyUpstreamError(429, '{"code":6004,"msg":"rate limit 将在 2099-12-20 00:00:00 UTC+8 重置"}'), 'soft_rate');
    assert.equal(pool.isFailoverWorthy('soft_rate', 429), true);

    assert.equal(pool.classifyUpstreamError(400, '{"msg":"bad param"}'), 'client');
    assert.equal(pool.isFailoverWorthy('client', 400), false);
  });

  await test('parseUpstreamResetAt 解析中英文重置时间与 Retry-After', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const cnTs = pool.parseUpstreamResetAt('将在 2099-12-20 08:00:00 UTC+8 重置', null, now);
    assert.equal(cnTs, Date.parse('2099-12-20T08:00:00+08:00'));

    const enTs = pool.parseUpstreamResetAt('will reset at 2099-12-21 01:00:00 UTC+8', null, now);
    assert.equal(enTs, Date.parse('2099-12-21T01:00:00+08:00'));

    const raTs = pool.parseUpstreamResetAt('', '120', now);
    assert.equal(raTs, now + 120_000);
  });

  console.log('[C] 账号池排序、隔离释放与余额对账');
  await test('rankPool 优先级（可用 > 临期 > 手工顺序 > 早到期 > 高余额）与各类冷却机制', () => {
    const now = 1_700_000_000_000;
    const members = [
      { accountId: 'a_high', credits: { ok: true, total: 500, expiringSoon: 0 }, probe: null },
      { accountId: 'b_soon_late', credits: { ok: true, total: 100, expiringSoon: 20, nearestExpiryMs: now + 200_000 }, probe: null },
      { accountId: 'c_soon_early', credits: { ok: true, total: 50, expiringSoon: 20, nearestExpiryMs: now + 100_000 }, probe: null },
      { accountId: 'd_out', credits: { ok: true, total: 0, expiringSoon: 0 }, probe: { outcome: 'out-of-credit', atMs: now - 99999999, retryAtMs: now - 1000 } },
      { accountId: 'e_rate_past', credits: { ok: true, total: 10, expiringSoon: 0 }, probe: { outcome: 'rate-limited', atMs: now - 10000, retryAtMs: now - 1 } },
      { accountId: 'f_busy_active', credits: { ok: true, total: 999, expiringSoon: 0 }, probe: { outcome: 'model-busy', atMs: now - 30_000 } },
    ];
    const ranked = pool.rankPool(members, now, ['b_soon_late', 'c_soon_early']);
    // 临期且可用在前，其中 b_soon_late 因手工顺序在 c_soon_early 之前；e_rate_past 冷却到期应复活并排在 d_out/f_busy 之前
    assert.equal(ranked[0].accountId, 'b_soon_late');
    assert.equal(ranked[1].accountId, 'c_soon_early');
    assert.equal(ranked[2].accountId, 'a_high');
    assert.equal(ranked[3].accountId, 'e_rate_past');
    assert.equal(ranked[3].usable, true);
    assert.equal(ranked[4].usable, false);
    assert.equal(ranked[5].usable, false);
    // out-of-credit 即便过了 retryAtMs 也不应靠时间自动恢复
    assert.equal(ranked.find((x) => x.accountId === 'd_out').usable, false);
  });

  await test('reconcilePoolCredits 仅在查余额晚于耗尽时间且余额>0时恢复账号', () => {
    const probes = {
      acc1: { outcome: 'out-of-credit', atMs: 1000 },
      acc2: { outcome: 'out-of-credit', atMs: 5000 },
    };
    const credits = new Map([
      ['acc1', { ok: true, total: 15 }],
      ['acc2', { ok: true, total: 15 }],
    ]);
    const rec = pool.reconcilePoolCredits(probes, credits, 2000);
    assert.equal(rec.changed, true);
    assert.equal(rec.probes.acc1, undefined);
    assert.equal(rec.probes.acc2.outcome, 'out-of-credit');
  });

  console.log('[D] 每日批量签到幂等性与自动签到状态机');
  await test('checkinAllAccounts 幂等跳过企业/已签，仅对未签发请求并刷新解除隔离', async () => {
    const idEnt = vault.saveAccount('cn', { accessToken: 't-ent', uid: 'u-ent', enterpriseId: 'ent-1', nickname: 'EntUser', domain: 'www.workbuddy.cn' }, 'import').summary.id;
    const idAlr = vault.saveAccount('cn', { accessToken: 't-alr', uid: 'u-alr', nickname: 'AlreadyUser', domain: 'www.workbuddy.cn' }, 'import').summary.id;
    const idNew = vault.saveAccount('cn', { accessToken: 't-new', uid: 'u-new', nickname: 'NewUser', domain: 'www.workbuddy.cn' }, 'import').summary.id;

    let writeCalls = 0;
    const mockClient = {
      refreshCredential: async (c) => ({ ok: true, accessToken: c.accessToken }),
      fetchCheckinStatus: async (cred) => {
        if (cred.accountId === idEnt) throw new Error('企业账号不应该发签到状态请求');
        if (cred.accountId === idAlr) return { ok: true, active: true, todayCheckedIn: true, streakDays: 5, todayCredit: 3 };
        return { ok: true, active: true, todayCheckedIn: false, streakDays: 2, dailyCredit: 4 };
      },
      claimDailyCheckin: async (cred) => {
        writeCalls++;
        if (cred.accountId !== idNew) throw new Error('不应触发写请求: ' + cred.accountId);
        return { ok: true, credit: 4, streakDays: 3, isStreakDay: false };
      },
      fetchCredits: async () => ({ ok: true, total: 10, expiringSoon: 0 }),
    };

    const res = await pool.checkinAllAccounts('cn', {
      accountIds: [idEnt, idAlr, idNew],
      client: mockClient,
      stepDelayMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(writeCalls, 1);
    assert.equal(res.summary.skipped, 1);
    assert.equal(res.summary.already, 1);
    assert.equal(res.summary.claimed, 1);
  });

  await test('自动签到状态机指数退避与跨日重置', () => {
    const day1 = Date.parse('2026-06-01T10:00:00');
    const day2 = Date.parse('2026-06-02T00:05:00');

    let st = pool.emptyAutoCheckinState(pool.localDayKey(day1));
    st = pool.foldAutoCheckinAttempt(st, [{ accountId: 'x', status: 'failed', message: 'net err' }], 2, day1);
    assert.equal(st.failures, 1);
    assert.equal(pool.nextAutoCheckinDelayMs(st, day1), pool.AUTO_CHECKIN_BACKOFF_MS[0]);

    st = pool.foldAutoCheckinAttempt(st, [{ accountId: 'x', status: 'claimed', credit: 3 }], 2, day1 + 30_000);
    assert.equal(st.failures, 0);
    assert.equal(st.doneAccountIds.length, 1);
    assert.ok(pool.todayAutoCheckinSummary(st, day1) !== null);
    // 跨过午夜后，旧状态不应被当成今日完成
    assert.equal(pool.todayAutoCheckinSummary(st, day2), null);
    assert.equal(pool.nextAutoCheckinDelayMs(st, day2), 0);
  });

  console.log('[E] 模拟上游集成测试：chatCompletions 自动故障换号');
  await test('402 耗尽账号自动切换至下一可用账号并返回 SSE', async () => {
    const regDir = path.join(TMP_DIR, 'failover-case');
    process.env.WB_DATA_DIR = regDir;

    const srv = http.createServer((req, res) => {
      const authHdr = req.headers.authorization || '';
      if (authHdr === 'Bearer tok-fail-402') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 14018, msg: '积分不足' }));
      }
      if (authHdr === 'Bearer tok-good-200') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"OK_FAILOVER"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unexpected token' }));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const prevBase = process.env.WB_CN_CHAT_BASE;
    process.env.WB_CN_CHAT_BASE = `http://127.0.0.1:${port}`;

    try {
      const idA = vault.saveAccount('cn', { accessToken: 'tok-fail-402', uid: 'fa-1', nickname: 'FailAcc', domain: 'www.workbuddy.cn' }, 'import').summary.id;
      const idB = vault.saveAccount('cn', { accessToken: 'tok-good-200', uid: 'gb-2', nickname: 'GoodAcc', domain: 'www.workbuddy.cn' }, 'import').summary.id;
      pool.writePoolPrefs('cn', {
        enabled: true,
        memberAccountIds: [idA, idB],
        orderAccountIds: [idA, idB],
      });

      const resp = await wb.chatCompletions({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true }, { region: 'cn' });
      assert.equal(resp.ok, true);
      assert.equal(resp.wbAccountId, idB);
      const txt = await resp.text();
      assert.ok(txt.includes('OK_FAILOVER'));

      const probes = pool.readPoolProbes('cn');
      assert.equal(probes[idA]?.outcome, 'out-of-credit');
    } finally {
      if (prevBase === undefined) delete process.env.WB_CN_CHAT_BASE;
      else process.env.WB_CN_CHAT_BASE = prevBase;
      await new Promise((r) => srv.close(r));
    }
  });
} finally {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {}
}

console.log(`\npool.test.js: ${passed} 通过, ${failed} 失败`);
if (failed > 0) process.exit(1);
