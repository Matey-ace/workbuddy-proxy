// 渲染管理台并抓取 JS 错误 / 控制台报错，用于验证前端可用性
import { chromium } from 'playwright';
import fs from 'node:fs';

const URL = process.env.URL || 'http://127.0.0.1:8787/';
const errors = [];
const logs = [];

// 优先用系统已装的 Chrome/Edge，避免下载 playwright 浏览器
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const chromePath = CHROME_CANDIDATES.find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

const browser = await chromium.launch({ headless: true, executablePath: chromePath, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push('[console.error] ' + m.text());
  else logs.push(m.text());
});
page.on('requestfailed', (r) => {
  const u = r.url();
  if (u.startsWith('http://127.0.0.1:8787')) errors.push('[reqfail] ' + u + ' ' + (r.failure()?.errorText || ''));
});

await page.goto(URL, { waitUntil: 'networkidle', timeout: 30000 });
await page.waitForTimeout(3500);

// 检查关键区块是否真的渲染出内容
const probe = await page.evaluate(() => {
  const txt = (id) => {
    const el = document.getElementById(id);
    return el ? el.innerText.trim().slice(0, 120) : '(元素不存在)';
  };
  return {
    apiBase: txt('apiBase'),
    apiKeyRow: txt('apiKeyRow'),
    nativeBody: txt('nativeBody'),
    catalogBody: txt('catalogBody'),
    discoverBody: txt('discoverBody'),
    reqStats: txt('reqStats'),
    catalogRows: document.querySelectorAll('#catalogTable tbody tr').length,
    reqRows: document.querySelectorAll('#reqTable tbody tr').length,
    bodyHeight: document.body.scrollHeight,
    horizontalScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
  };
});

console.log('=== 渲染探测 ===');
for (const [k, v] of Object.entries(probe)) console.log(`  ${k}: ${v}`);
console.log('\n=== 错误 (' + errors.length + ') ===');
errors.slice(0, 20).forEach((e) => console.log('  ' + e));

await page.screenshot({ path: 'data/ui-check.png', fullPage: true });
console.log('\n截图: data/ui-check.png');

await browser.close();
process.exit(errors.length ? 1 : 0);
