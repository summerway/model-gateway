<p align="center">
  <img src="assets/readme/title.svg" width="100%" alt="model-gateway：自托管 LLM 网关。Claude Code、Codex 和你的应用经一个网关接入 GLM、Codex、DeepSeek 等渠道，某个渠道失败时沿 fallback 链接力到下一个。">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=nodedotjs" alt="Node.js ≥22.13">
  <img src="https://img.shields.io/badge/runtime_dependencies-0-brightgreen" alt="零运行时依赖">
  <img src="https://img.shields.io/badge/OpenAI-compatible-2a78d6" alt="OpenAI 兼容">
  <img src="https://img.shields.io/badge/Anthropic-native_passthrough-8a6bbd" alt="Anthropic 原生透传">
  <img src="https://img.shields.io/badge/SQLite-built--in-003b57" alt="内置 node:sqlite">
  <img src="https://img.shields.io/badge/License-MIT-orange" alt="MIT">
</p>

如果你同时用着几家 AI 订阅和 API——比如 Claude Code、Codex、Gemini、GLM、DeepSeek，以及各种本地工具和自建服务——通常会遇到几件烦心事：每个客户端都要单独配地址和密钥；某家一限流或 503 任务就中断；多台设备上的订阅额度与消耗散落在各处，根本不知道还剩多少、花在了哪儿。

**model-gateway** 是一个零运行时依赖的个人自托管 LLM 网关。客户端只需要配**一个入口地址和一把 key**：请求由网关按模型路由并在故障或满额时自动接力，多端用量、订阅额度与模型更新统一收进一个轻量看板；日常运维不做繁琐的管理表单，直接交给 AI 通过 Admin API 完成。

<p align="center">
  <img src="assets/readme/topo.webp" width="100%" alt="看板「链路拓扑」：左侧是各设备上的客户端与应用，中间是网关，右侧是渠道与模型，虚线弧表示 fallback 接力。">
</p>

## 核心能力

### 1. 统一接入与稳定转发
- **多协议一个入口**：原生支持 OpenAI Chat Completions（`/v1/chat/completions`）、Responses（`/v1/responses`）、Anthropic Messages 原生透传（`/v1/messages`，Claude Code 可直接设置 `ANTHROPIC_BASE_URL`）、图像生成（`/v1/images/generations`）与文本向量（`/v1/embeddings`）。
- **流式零缓冲**：SSE 逐块透传，不等待整包；支持 Codex 会话头（`session-id` / `x-codex-turn-state`）透传以保持服务端 Prompt Cache 命中。
- **自动接力与熔断**：多个渠道声明同一个模型时，按配置顺序组成 fallback 链；遇到网络错误、超时、429、5xx 或额度耗尽（5 小时 / 周 / 30 天档）自动切到下一家，连续失败进入冷却。全链限流时如实返回 `429` 与 `Retry-After`，避免客户端重试风暴。
- **精细路由控制**：
  - `fallbackModelMap`：跨渠道接力时自动改写模型名。
  - `X-Gateway-No-Fallback: 1`：客户端可按单次请求禁止跨模型/跨家族降级；响应头 `x-gateway-provider` 与 `x-gateway-model` 透明回显实际命中的渠道和模型。
  - **视觉路由与图片预算**：纯文本模型收到含图消息时自动切换到多模态模型（`visionRouting`），历史已消费图片可自动占位替换并在超出 `imageByteBudgetMb` 时按最老优先淘汰。

### 2. 订阅额度、窗口激活与开工前预检
- **一张面板看全订阅**：聚合展示 **GLM Coding、Codex、Claude、Gemini（Antigravity）** 的 5 小时与周限额、脱敏账号标识与重置倒计时，并将窗口重置与激活计数持久化到 SQLite。
- **5 小时窗口自动续期**：窗口到期后自动发起单次最小请求开启下一周期（失败温和退避，绝不并发轰炸；Claude 与 Gemini 通过本机真实 CLI 执行，网关不碰其登录凭据）。
- **任务前额度预检（`GET /v1/availability`）**：持普通网关 key 即可只读查询某个模型整条 fallback 链或单个渠道的可用状态与最早恢复时间，方便 Agent 或调度脚本在开工前提前绕开限流与空额（详见 [docs/availability.md](docs/availability.md)）。

<p align="center">
  <img src="assets/readme/quota.webp" width="100%" alt="订阅额度卡：展示各订阅渠道的 5 小时与周额度进度条、状态与重置倒计时。">
</p>

### 3. 多端用量统计与实时拓扑
- **Served 与 Observed 不重复计数**：经过网关的请求（`served`）与官方客户端直连的订阅用量（`observed`，支持 Claude Code、Codex、Antigravity CLI）分口径入库，按应用、模型、渠道、设备拆解，并基于 `models.dev` 自动折算参考成本。
- **双视图实时拓扑**：看板提供「**近期活跃（默认）** / **全部配置**」双视图切换，自动呈现活跃流量与未归类活跃 key，隐藏长期闲置或冻结的端点，同时保留完整配置视角供排查。
- **轻快存储与查询**：全部数据落在 Node 内置的 `node:sqlite`（明细保留 90 天，日聚合长期留存），查询聚合下推 SQL 并启用 gzip 与短周期缓存。

<p align="center">
  <img src="assets/readme/usage.webp" width="100%" alt="用量总览：Token 总量、参考成本、年度 Activity 热力图、来源与模型占比。">
</p>

### 4. 模型守护与 AI 托管运维
- **模型更新收件箱（Inbox）**：定期对照 `models.dev` 与上游目录，发现新版本或疑似退役模型时生成对比卡片（模态、价格、上下文一目了然），由你决定「添加」「替换旧版」或「放弃」；默认 `dryRun`，绝不静默改配置。
- **配置即代码 + Admin API**：不提供复杂的后台表单，配置变更通过 `/admin/v1`（JSON Patch 预览 → 确认差异 → 原子写入并热重载 → 失败自动回滚）完成，直接把内置 Skill 交给你的 AI 即可管理网关。

<p align="center">
  <img src="assets/readme/sugg.webp" width="100%" alt="模型建议卡：对比现有模型与新版本的输入能力、价格与上下文，支持一键添加、替换或放弃。">
</p>

---

## 内置 Provider 驱动

所有渠道统一通过 `providers[].driver` 声明，分为**可路由（routable）**与**纯订阅观测（monitor）**两类：

| Driver | 角色 | 适用场景 | 附带能力 |
|---|---|---|---|
| `openai` | routable | 任意 OpenAI 兼容 API（含中转/自建服务） | Chat / Responses / 视觉路由 |
| `deepseek` | routable | DeepSeek 官方 API | 额度探测、官方 `/models` 退役发现 |
| `glm` | routable | 智谱 Coding Plan | 5h / 周额度探测、5h 自动激活、Anthropic 透传（可选） |
| `codex` | routable | ChatGPT 订阅（OAuth） | 额度探测、5h 自动激活、粘性缓存头透传、observed 用量 |
| `dashscope` | routable | 阿里百炼文本向量 | `/v1/embeddings` 原生与兼容模式降级、BSS 余额探测 |
| `claude` | monitor | Claude Pro / Max 订阅 | 只读凭据监控、CLI 委托激活、Claude Code observed 用量 |
| `gemini` | monitor | Antigravity（Gemini）订阅 | 本机 CLI 额度快照、钥匙串变更重采、委托激活、observed 用量 |

> 历史配置若仍使用旧字段 `type:`，运行 `model-gateway config migrate` 即可一键转换为统一的 `driver:` JSON 配置。扩展新厂商驱动的方式见 [docs/providers.md](docs/providers.md)。

---

## 快速开始

环境要求：**Node.js ≥ 22.13**（内置 `node:sqlite`，无需任何第三方运行时依赖）。

### 方式一：CLI 本地启动（推荐）

```bash
npm install -g @maplesnow/model-gateway   # 也可直接用 npx @maplesnow/model-gateway <命令>

model-gateway init          # 生成最小配置、随机网关 key 与 admin key、数据目录
# 编辑 ~/.config/model-gateway/.env，填入 OPENAI_API_KEY（或改为你的渠道）
model-gateway start         # 默认监听 127.0.0.1:8080
```

验证代理调用与额度预检：

```bash
source ~/.config/model-gateway/.env

# 发起一次对话请求
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $MODEL_GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"hi"}]}'

# 查询模型链路可用性与最早恢复时间
curl -H "Authorization: Bearer $MODEL_GATEWAY_KEY" \
  "http://127.0.0.1:8080/v1/availability?model=gpt-6-luna"
```

打开 `http://127.0.0.1:8080/` 即可访问中英双语看板。各平台目录规则与环境变量覆盖见 [docs/install.md](docs/install.md)。

### 方式二：先跑离线演示（零配置）

不想马上填密钥，可以直接用合成数据体验完整看板、拓扑、用量热力图和模型收件箱：

```bash
git clone https://github.com/summerway/model-gateway.git
cd model-gateway
npm run demo    # 完全离线，不访问外网
```

### 方式三：Docker 部署

```bash
cp config/config.example.yaml config/config.yaml   # 按需修改；密钥只写 env:VAR 引用
docker build -t model-gateway .
docker run -d -p 8080:8080 --env-file .env \
  -v "$PWD/config:/app/config" \
  -v model-gateway-data:/app/data \
  -e EVENT_LOG_FILE=/app/data/events.jsonl \
  -e USAGE_DB_FILE=/app/data/usage.db \
  model-gateway
```

- `USAGE_DB_FILE` 存放 SQLite 用量库；事件日志、定价缓存与模型守护状态跟随 `EVENT_LOG_FILE` 所在目录，挂载持久卷即可在重建容器后保留全部数据。
- `GET /health` 免鉴权，可直接作为容器健康检查端点。

---

## 配置速览

配置文件支持 YAML 或 JSON（启用 Admin API 在线修改需使用 JSON）。真实密钥永不写进配置文件，统一通过 `env:VAR_NAME` 引用环境变量：

```yaml
gateway:
  host: 127.0.0.1
  port: 8080
  adminKeyRef: env:MODEL_GATEWAY_ADMIN_KEY
  keys:
    - key: env:MODEL_GATEWAY_KEY
      app: shared

providers:
  - id: primary
    driver: openai
    baseUrl: https://api.openai.com/v1/chat/completions
    apiKeyRef: env:OPENAI_API_KEY
    models: [gpt-6-luna]

  - id: backup
    driver: deepseek
    baseUrl: https://api.deepseek.com/chat/completions
    apiKeyRef: env:DEEPSEEK_API_KEY
    models: [deepseek-chat]
    fallbackModelMap:
      gpt-6-luna: deepseek-chat
```

修改配置后先跑校验，确保没有拼写错误或未知键：

```bash
model-gateway config check [path]           # 校验 schema 与业务规则
npm run config:check -- <path> --models     # 同时核对模型名是否被 models.dev 收录
```

完整字段注释见 [config/config.example.yaml](config/config.example.yaml)，精确定义见 [config/config.schema.json](config/config.schema.json)。

---

## 让 AI 管理网关

配置 `gateway.adminKeyRef` 后即开启 `/admin/v1`（契约见 [docs/openapi.json](docs/openapi.json)）。所有写操作都遵循安全事务：**提交 JSON Patch 预览 diff → 确认后应用 → 备份并原子写入 → 热加载渠道（失败自动回滚）**，字面量密钥会被直接拒绝。

把内置的 [skills/model-gateway/SKILL.md](skills/model-gateway/SKILL.md) 交给你的 AI Agent，它就能通过 `model-gateway api` 完成查用量、加渠道、调链序、处理模型建议等操作：

```bash
model-gateway api GET status
model-gateway api GET '/usage?range=7d&groupBy=model'
model-gateway api POST config/changes --data @change.json   # 预览 diff，确认后再 apply
```

YAML 配置需先运行 `model-gateway config migrate` 转为 JSON（迁移会保留原文件备份，但不会保留 YAML 注释）。

---

## 采集多设备订阅用量

当你在 Mac、Linux 或 Windows 上用官方订阅直连 **Claude Code**、**Codex** 或 **Antigravity CLI（Gemini）** 时，流量不经过网关。可以在各台设备上安装只读常驻采集器，把本地 token 计数与额度快照推送到网关：

```bash
model-gateway collect install          # 自动安装 launchd / systemd --user / Windows 计划任务
model-gateway collect install --print  # 仅预览将生成的文件与命令，不落盘
```

- 采集器只读取 token 计数与必要的聚合状态，**不上传对话内容或登录凭据**。
- 每台设备分配独立的只写采集 token，设备身份由服务端绑定。
- 详细配置、Gemini 采集与自定义来源插件开发见 [docs/collect.md](docs/collect.md)。

---

## 鉴权与访问边界

| 角色 | 凭据 / 配置 | 访问范围 |
|---|---|---|
| 应用与客户端 | `gateway.keys[]`（可按应用与设备独立发 key 并归因用量） | `/v1/*`（含 `/v1/availability`） |
| 管理者或 AI Agent | `gateway.adminKeyRef` | `/admin/v1/*`、`/internal/*` |
| 采集设备 | `observedUsage.devices[].keyRef` | 仅限推送 observed 用量、额度快照与受控激活回执 |
| 看板浏览 | `dashboard.accessKeyRef`（口令）或 `dashboard.public: private`（仅放行内网/WireGuard） | 看板页面与只读数据；未配置口令且非公开时默认仅本机可访问 |

> 未配置 `adminKeyRef` 时网关处于兼容的 legacy 模式（内部端点信任私网 IP 并在事件中提示升级）。暴露到反向代理或公网前，请务必配置 `adminKeyRef` 与看板访问控制。

---

## 项目架构

单进程模块化分层，核心与厂商实现完全解耦：

- `src/providers/`：类 ODBC 能力驱动注册表。每个厂商目录下用纯元数据 `manifest.js` 声明 6 个能力槽（`transport` / `quota` / `activation` / `discovery` / `observed` / `addons`），按需懒加载，核心层零厂商分支。
- `src/gateway/`：数据面，负责 `/v1/*` 协议路由、fallback 与熔断、视觉路由、图片字节预算与原生透传，产出 `served` 用量。
- `src/ops/`：订阅运维，负责额度探测、5 小时窗口激活、模型守护与 Inbox、以及 `/v1/availability` 可用性聚合。
- `src/monitor/`：只读用量观测层，内置 `node:sqlite` 存储、`models.dev` 定价/能力缓存与多来源 `observed` 解析（与 `ops`/`gateway` 静态单向隔离）。
- `src/admin/`：`/admin/v1` 管理接口、OpenAPI 契约与 JSON Patch 配置事务。
- `src/collect/`：跨平台设备端只读采集器与系统服务安装器。
- `src/dashboard/`：中英双语零构建看板与实时拓扑可视化。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/install.md](docs/install.md) | CLI 安装、跨平台配置/数据目录与环境变量说明 |
| [docs/providers.md](docs/providers.md) | 渠道配置配方、fallback 顺序、视觉路由与新增 Provider 驱动指南 |
| [docs/codex.md](docs/codex.md) | ChatGPT OAuth（Codex 驱动）接入与凭据轮换说明 |
| [docs/collect.md](docs/collect.md) | 多设备订阅用量采集、Gemini 快照/激活与自定义来源插件 |
| [docs/availability.md](docs/availability.md) | `GET /v1/availability` 任务前额度预检接口契约 |
| [docs/openapi.json](docs/openapi.json) | `/admin/v1` Admin API OpenAPI 3.1 规范 |
| [skills/model-gateway/SKILL.md](skills/model-gateway/SKILL.md) | 给 AI Agent 使用的网关管理 Skill |
| [docs/site.md](docs/site.md) | 产品介绍页（`site/`）同步、冒烟检查与发布流程 |

---

## 开发与验证

```bash
npm test            # node:test 全量单元测试
npm run lint        # node --check 语法门禁
npm run demo        # 离线合成数据演示模式
npm run site:check  # 校验 site/ 与看板同步状态
```

仓库开发约定与架构护栏详见 [AGENTS.md](AGENTS.md)。

## License

[MIT](LICENSE)
