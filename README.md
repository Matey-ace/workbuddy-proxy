# WorkBuddy Proxy

将本机 WorkBuddy 登录会话接入 OpenAI、Anthropic 和 Ollama 兼容接口的本地代理，附带浏览器管理台、模型目录、调用记录和网页适配模式。

本仓库保存软件源码、启动脚本、示例配置和项目资料。每台机器的登录态、密钥、证书、请求记录及个人配置均保留在本机。

## 功能

| 功能 | 当前实现 |
| --- | --- |
| OpenAI 兼容接口 | `/v1/chat/completions`、`/v1/models`；`/v1/completions` 转换到聊天接口 |
| Anthropic 兼容接口 | `/v1/messages`，另有 `/anthropic/v1/messages` 别名 |
| Ollama 兼容接口 | `/api/chat`、`/api/generate`、`/api/tags`、`/api/version` |
| 流式响应 | SSE / NDJSON；支持非流式聚合 |
| 原生直连 | 读取本机 WorkBuddy 登录资料，支持国内版和国际版 |
| 多账号池与容灾 | 本地加密保险箱（桌面实时/备份只读扫描 + OAuth 网页登录 + JSON 导入导出）；按临期积分/手工顺序/余额自动排序；请求前与故障（402/401/429/5xx）自动换号 |
| 每日签到与自动签到 | 支持国内版单号/批量幂等签到（跳过企业账号与已签账号）、签到后自动刷新余额解除耗尽隔离，支持跨日指数退避自动签到 |
| 前置提示词注入（可开关） | 独立前置注入层（参考 `YuJunZhiXue/dsh-purge`），支持一键开关、ChatML 规范化、多轮去重、多预设与按模型覆盖 |
| 网页适配 | Cookie / Bearer、可配上游路径、响应字段路径、会话映射 |
| 工具调用 | 原生模式转发上游工具协议；网页模式通过提示词和增量解析器适配 |
| 管理台 | 配置、模型与额度、账号池、调用记录、日志、本机发现、抓包 |
| 运行辅助 | 并发队列、Windows 一键启动与可选开机自启 |

这些是兼容接口，具体参数和模型能力取决于适配层与上游。模型名称、数量、积分倍率和促销信息以运行时目录为准。

## 环境要求

- 本次验证使用 **Node.js 24.16.0**。当前锁定的 Playwright 依赖要求 Node.js 20 及以上；`package.json` 中的 `>=18` 是现有声明。
- Windows 是当前一键启动、本机发现和桌面登录集成的主要环境。
- 原生模式需要在本机安装并登录对应版本的 WorkBuddy。
- HTTPS 抓包使用 OpenSSL；仅在选择该功能时需要准备。
- Playwright 登录需要另行安装 Chromium；普通代理启动无需下载浏览器。

## 快速开始

```powershell
git clone https://github.com/Matey-ace/workbuddy-proxy.git
cd workbuddy-proxy
npm ci
npm start
```

打开管理台：<http://127.0.0.1:8787>。默认只监听本机，默认 API Key 为 `sk-workbuddy-local`，管理台默认没有口令。

Windows 也可以双击 `一键启动.bat`：首次安装依赖，后台启动并打开管理台。`启动.bat` 在前台显示日志。

默认尝试原生直连；进入管理台检查本机发现、登录状态和模型目录，再从目录选择实际可用的模型。原生凭据就绪与否取决于桌面版本、登录状态和本机存储格式。

### 配置方式

**程序不会自动加载 `.env`。** `.env.example` 是变量说明。请在启动终端设置环境变量；也可显式加载：

```powershell
Copy-Item .env.example .env
# 编辑 .env，填写适合本机的配置；占位的网页域名只用于说明。
node --env-file=.env src/server.js
```

直接设置变量的例子：

```powershell
$env:API_KEY = 'replace-with-your-local-key'
$env:ADMIN_PASSWORD = 'replace-with-your-admin-password'
$env:WB_REGION = 'cn'
npm start
```

管理台保存的上游配置写入根目录 `config.json`。网页模式也可以从 `config.example.json` 复制并编辑；示例中的域名和模型别名需要替换。部分配置需重启生效，字段优先级的现有限制见 [项目资料](docs/PROJECT_GUIDE.md)。

## API 使用

先读取模型目录：

```powershell
$headers = @{ Authorization = 'Bearer sk-workbuddy-local' }
Invoke-RestMethod http://127.0.0.1:8787/v1/models -Headers $headers
```

将返回的模型 ID 填入请求：

```powershell
$body = @{
  model = 'MODEL_ID_FROM_CATALOG'
  messages = @(@{ role = 'user'; content = '你好' })
  stream = $false
} | ConvertTo-Json -Depth 10

Invoke-RestMethod http://127.0.0.1:8787/v1/chat/completions `
  -Method Post -Headers $headers -ContentType 'application/json' -Body $body
```

Python OpenAI SDK 客户端示例（自行安装 `openai`）：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="sk-workbuddy-local",
)
model_id = client.models.list().data[0].id
reply = client.chat.completions.create(
    model=model_id,
    messages=[{"role": "user", "content": "你好"}],
)
print(reply.choices[0].message.content)
```

| 客户端协议 | Base URL | 请求鉴权 |
| --- | --- | --- |
| OpenAI 兼容客户端 | `http://127.0.0.1:8787/v1` | `Authorization: Bearer <API_KEY>` |
| Anthropic 兼容客户端 | `http://127.0.0.1:8787` | `x-api-key: <API_KEY>` 或 Bearer |
| Ollama 兼容客户端 | `http://127.0.0.1:8787` | 对话接口同样需要 API Key |

客户端是否支持自定义地址和请求头，以其实际配置为准。Ollama 模型列表与版本接口公开可读。

## 国内版与国际版

启动时用 `WB_REGION=cn` 选择国内版，`WB_REGION=ai` 选择国际版。更改默认上游后重启服务。

管理台和原生管理接口可通过 `?region=cn` 或 `?region=ai` 分别查询状态、模型与额度，例如 `/api/native/catalog?region=ai`。查询区域不会改变服务启动时选择的默认区域。

国际版适配会补充缺少的 system 消息，并在需要时将上游流式结果聚合为非流式响应。具体可用模型请查询对应区域目录。

### 与 dsh-connect-workbuddy 5.31.0 对齐

本机参考插件为 `dsh-connect-workbuddy@5.31.0`（作者 dingminhua）。逐项比对后同步：

| 项 | 变化 | 本仓库处理 |
| --- | --- | --- |
| AAD framing / keyId 派生 / 域名 / 端点 | 与 5.20.2 一致，未变 | 保持 |
| 会话亲和性 | 5.24.15 起默认：`X-Conversation-ID` 由请求前缀派生稳定值 | 新增 `src/affinity.js` |
| 国际版 `/v3/config` 的 UA | 国际版网关只认 `WorkBuddy/<ver>`，不带 CLI 段 | 拆出 `GLOBAL_PRODUCT_UA` |
| 桌面程序定位 | `reg query` 在部分环境报错；国际版常不写卸载记录 | 改用 PowerShell 查注册表 + 盘符扫描 + 结果缓存 |
| 多账号保险箱与账号池 | 只读扫描实时/备份 `.info` + OAuth 登录 + JSON 迁移；按临期/顺序/余额排序与自动故障切换 | 新增 `src/vault.js`、`src/pool.js` |
| 每日签到与自动签到 | 国内版幂等签到、`cycle` 精准积分、`enterprise` 用量与跨日指数退避调度 | 集成于 `src/workbuddy.js`、`src/pool.js`、`public/index.html` |

## 多账号池与每日自动签到

在管理台「**账号池与每日自动签到**」（`#poolBox`）可直接管理多账号：

1. **只读采集与保险箱**：自动从本机 WorkBuddy 桌面端实时文件和时间戳备份文件只读扫描账号（绝不改写桌面端 auth 文件），也支持通过「网页/扫码添加账号」或「导入 / 导出（兼容 JSON 格式）」添加更多账号；所有运行时凭据与状态保存在 `data/`（受 `.gitignore` 保护，不会随代码提交）。
2. **排序与故障自动换号**：勾选入池并开启「启用账号池」后，请求自动优先使用 **可用 > 3 天内临期积分 > 手工调整顺序 > 余额较高** 的账号；当上游返回额度耗尽（`402`/`14018`）、会话失效（`401`/`403`，先尝试 refreshToken 原地续期）、限流（`429`）或 `5xx` 时（且尚未向客户端输出响应正文），网关自动将该账号加入对应冷却或隔离状态，并无缝切换到池内下一个可用账号。
3. **每日签到与跨日自动签到（仅国内版）**：
   - 点击「签到」或「一键签到勾选账号」，先查只读状态接口，已签或企业账号自动跳过，避免重复写入；签到成功后自动刷新余额，若余额大于 0 自动解除「积分耗尽」隔离。
   - 勾选「每天自动签到」后，后台按需调度执行，遇到失败按 `30s → 60s → 120s → 300s → 900s → 30m` 退避重试，并在本地午夜跨日后自动开始新一天的签到。

## 前置提示词注入（可开关）

参考 `YuJunZhiXue/dsh-purge`（MIT）设计的独立提示词前置注入层位于管理台「**前置提示词注入（可开关）**」（`#promptInjectBox`），配置持久化在 `data/prompt-inject.json`（默认关闭，不会改动未开启时的请求）：

- **一键开关与三种注入模式**：通过页面顶部开关或 `POST /api/prompt-inject/toggle` 实时启停；支持 `prepend`（前置到 System 开头）、`replace`（替换原有 System）与 `append`（追加到 System 末尾），同时覆盖原生直连与网页适配两种上游通道。
- **ChatML 规范化与多轮去重**：可选自动拆分粘连的 `<|im_start|>system:<project_instructions>` 并补全闭合 `</project_instructions>`，自动剔除多轮历史中的重复片段，以及可选清洗下游客户端/宿主的默认身份声明。
- **多套预设、按模型覆盖与本机文件载入**：支持保存多套预设，通过 `modelOverrides` 按精确模型名或通配符（如 `deepseek-*`、`__off__`）选择预设或单独禁用，并支持从本机提示词文件（默认 `~/.dsh/prompt-inject.md`，仅在用户主动点击时读取）或浏览器上传载入正文。

**会话亲和性**：`X-Conversation-ID` 取 `SHA-256(model + system + 首条真实 user)` 的前 16 字节，
按 v4 形状格式化；`X-Conversation-Request-ID` 与 `-Message-ID` 仍每次新生成。
宿主注入的上下文块（`<system-reminder>` 等）不参与派生，避免亲和性失效。
可用 `WB_STABLE_CONVERSATION_ID=0` 关闭，恢复每次随机。

**国际版 UA**：同一 token、同一 URL，仅 UA 不同，国际版 `/v3/config` 返回的目录就不同
（实测带 CLI 段 41 个模型且无 cli 名单，不带则为 59 个、cli 名单 18 个）。

### 已知情况：国际版当前不可用

本机 `E:\overseas workbuddy\WorkBuddyAI\` 目录下只剩 `version` 文件，`WorkBuddyAI.exe` 已被删除
（2026-11-25 之后），因此取不到 at-rest 密钥，国际版无法解密凭据。
重装国际版后自动恢复；国内版不受影响。

若可执行文件位于非常规位置，可显式指定：

```powershell
$env:WORKBUDDY_AI_ELECTRON_BIN = 'D:\某目录\WorkBuddyAI.exe'
npm start
```

## 网页适配与账号池

原生模式不适用时，可设置 `WB_UPSTREAM_MODE=web`，配置真实网页接口和登录信息：

1. 在管理台保存上游地址、聊天路径和可选的响应字段路径。
2. 导入本机账号的 Cookie / Bearer，或配置 `data/accounts.json`。
3. 通过管理台连通性探测确认返回结构，再接入客户端。

账号池格式见 [accounts.example.json](data/accounts.example.json)，支持 `weight` 和 `enabled`；401/403 会影响账号启用状态。网页模式工具调用依赖模型遵循提示词，效果需按目标模型验证。

抓包功能是可选项：管理台可启停本地代理（默认端口 `8899`），本地证书保存在 `certs/`。只将需要调试的浏览器流量交给该代理，调试结束后恢复代理配置。仓库不包含已生成证书或私钥。

## 常用变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | HTTP 监听地址与端口 |
| `API_KEY` | `sk-workbuddy-local` | 对话 API 密钥 |
| `ADMIN_PASSWORD` | 空 | 管理接口口令，设置后启用认证 |
| `WB_UPSTREAM_MODE` | `auto` | `auto` / `native` / `web` |
| `WB_REGION` | `cn` | 默认上游区域：`cn` / `ai` |
| `MAX_CONCURRENCY` | `8` | 请求并发上限 |
| `TIMEOUT_MS` | `300000` | 上游超时 |
| `WB_DATA_DIR` | 项目下 `data/` | 运行数据目录 |
| `WB_BASE` / `WB_CHAT_PATH` | 示例占位域名 / `/api/chat` | 网页上游地址与聊天路径 |
| `WB_DELTA` / `WB_REASONING` | 空 | 网页响应字段路径 |
| `WB_MODEL_ALIAS` | 空 JSON 对象 | 网页模式模型别名 |
| `WB_SNIFF_PORT` | `8899` | 抓包代理默认端口 |
| `WORKBUDDY_AUTH_FILE` | 自动发现 | 原生登录资料路径覆盖 |
| `WORKBUDDY_AI_AUTH_FILE` | 自动发现 | 国际版登录资料路径覆盖 |
| `WORKBUDDY_ELECTRON_BIN` | 自动发现 | 国内版可执行文件路径覆盖 |
| `WORKBUDDY_AI_ELECTRON_BIN` | 自动发现 | 国际版可执行文件路径覆盖 |
| `WB_STABLE_CONVERSATION_ID` | `1` | 会话亲和性；`0` 关闭 |
| `WB_PRODUCT_UA` / `WB_GLOBAL_PRODUCT_UA` | `WorkBuddy/5.8.3 …` | `/v3/config` 目录请求的 UA |
| `WB_PROMPT_INJECT` | 空 | `0`/`false`/`off` 强制禁用前置注入；首次未配置时 `1`/`true`/`on` 默认开启 |

更多变量见 [.env.example](.env.example) 与 [项目资料](docs/PROJECT_GUIDE.md)。默认密钥只适合本机试用；如调整监听地址，应同时设置自己的 API Key、管理口令及访问来源限制。调用记录包含完整对话内容，应按本机数据管理。

## 验证与维护

```powershell
npm run selftest          # 工具调用解析器 + 会话亲和性 + 账号池 + 前置注入自测
node scripts/pool.test.js # 独立运行账号池、导入导出、排序、签到与模拟容灾集成测试
node scripts/promptInject.test.js # 独立运行前置提示词注入与动态开关测试
node scripts/e2e.js       # 本地模拟上游，三套协议与鉴权
node scripts/live.js      # 已启动服务的真实上游验证，会发起模型调用
node scripts/uicheck.js   # 渲染管理台，抓取 JS 错误与布局问题
```

本次整理的验证范围与结果见 [验证记录](docs/VERIFICATION.md)。模拟测试通过不代表真实账号、余额或全部模型已验证。

Windows 可选自启：`node scripts/autostart.js enable`；查看：`status`；关闭：`disable`。

## 项目结构与资料

```text
src/                        服务、协议、上游、登录集成、队列与记录
public/index.html           浏览器管理台
scripts/                    启动、自启、证书、导入、测试与压测
data/accounts.example.json  账号池格式示例
config.example.json         网页上游配置示例
.env.example                环境变量参考
docs/PROJECT_GUIDE.md        架构、配置、接口、维护和上传边界
docs/VERIFICATION.md         本次验证记录
LICENSE                     MIT 许可证
```

运行数据、`data-e2e/`、`certs/`、`config.json`、`.env`、`node_modules/`、本机研究工作台 `tools/` 已排除上传，其中仅保留账号池示例。

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布，Copyright (c) 2026 Matey-ace。

第三方依赖保留各自许可证：运行时依赖 `playwright` 为 Apache-2.0。
原生登录存储适配的实现参考信息见 [项目资料](docs/PROJECT_GUIDE.md)。
