# Provider 配置（给 agent 的操作手册）

管理端 = `config.yaml`。键名、类型、默认值以 `config/config.schema.json` 为准（每个键带 `description`）；语义规则以 `src/config.js` `validateConfig` 为准。本文只记录 schema 表达不了的约定和坑。网关在运行、要通过 Admin API 改配置时，流程与 JSON Patch 写法见 `skills/model-gateway/`；字段语义仍以本文为准。

## 每次改动的固定流程

1. 改 `config.yaml`。所有密钥只写 `env:VAR` 引用，真实值放部署目录 `.env`。示例同步写进 `config/config.example.yaml`。
2. `npm run config:check -- <path>`：schema（含**未知键**——`validateConfig` 会静默丢弃它们）+ `validateConfig`。
3. 声明了新模型名时再加 `--models`：models.dev 未收录只告警，但要确认是拼写错误还是 models.dev 确实没有。
4. 发布：部署目录 `docker compose up -d --build`（配置变更需重启进程才生效）。

完成标准：第 2 步输出「通过」，且第 3 步的每条告警都有结论。

## 选 provider driver

provider 的驱动声明统一用 `driver` 字段；7 个内置驱动分两类角色：`routable`（可路由，进 /v1/chat/completions 链）与 `monitor`（只订阅监控，不进路由 catalog）。

| 场景 | driver | 角色 | 要点 |
|---|---|---|---|
| 任意 OpenAI 兼容 API | `openai` | routable | `baseUrl` 必须以 `/chat/completions` 结尾；网关自动注入 `stream_options.include_usage` |
| DeepSeek 官方 API | `deepseek` | routable | OpenAI 兼容形态（同样注入 `include_usage`）；作为独立驱动参与退役探测（官方 `/models`）与额度探测 |
| 智谱 Coding Plan | `glm` | routable | 自动获得额度探测与 5h 窗口激活；Claude Code 要走它就加 `anthropicBaseUrl` |
| ChatGPT 订阅（GPT / Codex 模型） | `codex` | routable | 不填 `baseUrl` / `apiKeyRef`；凭据在 `config/secrets/codex.json`（`scripts/import-from-pi.sh` 导入，见 `docs/codex.md`） |
| 阿里百炼文本向量 | `dashscope` | routable | `/v1/embeddings` 专用（`endpoints.embeddings`）；不支持 chat |
| Claude 消费级订阅（Pro/Max） | `claude` | monitor | 只读监控 + 5h 窗口激活 + 用量同步；凭据只读挂载 `credentialFile`，不可路由 |
| Gemini 订阅（Antigravity） | `gemini` | monitor | observed 用量 + 额度快照推送 + 委托激活，凭据留在采集设备，不可路由 |

历史配置里的 `type` 字段不再直接支持：`npm run config:migrate` 会把 `type` 迁成 `driver`（`type: openai` 且 baseUrl 指向 DeepSeek 自动识别为 `deepseek` 驱动）。迁移后进程内部仍会派生 `type` 别名（运行时对象上 `p.driver ?? p.type` 都可读），旧代码路径兼容；但配置文件里只认 `driver`。

## 配方

**加一个 OpenAI 兼容 provider**：`providers` 追加条目（`id`、`type: openai`、`baseUrl`、`apiKeyRef: env:XXX_API_KEY`、`models`），`.env` 增加同名变量。它在列表里的位置决定它在共享模型上的 fallback 次序。

**加模型**：在提供方的 `models` 里加。需要声明输入能力时用对象形态 `{ id, modalities: [text, image] }`；能力与价格的真实来源是 models.dev，config 只做本地覆盖。

**调整 fallback 顺序**：同一模型的链 = `providers` 列表里所有声明该模型的条目，按列表顺序。改顺序就是移动 provider 条目；只想影响一个模型时，用 `fallbackModelMap` 而不是挪整个 provider。

**跨渠道接棒改名**：在接棒方写 `fallbackModelMap: { 请求模型: 本渠道模型 }`，目标必须在本渠道 `models` 里。也可以把旧模型名映射到本渠道的新名字（`validateConfig` 允许源模型就是本渠道已有模型）。收件箱 replace/remove 落地时会同步改写/清理所有渠道里引用旧模型的映射项（仅 JSON 配置；YAML 行级安全编辑改不了其他渠道块，会直接拒绝并提示手动处理）。

**纯文本模型收到图片**：在该模型上加 `visionRouting: { strategy: reroute, target: <视觉模型> }`；target 必须在某个 provider 上声明 `image` 模态。编码代理（长工具循环）加 `uncertain: consumed`。同一模型在多个 provider 上声明的规则必须完全一致。

**让 Claude Code 经网关用某个模型**：该模型链上至少一个 provider 要有 `anthropicBaseUrl`（不含 `/v1/messages`）。没有原生渠道时 `/v1/messages` 直接返回 400——格式转换已移除，不要指望它兜底。

## 新增 Provider 驱动（能力驱动架构）

厂商差异全部住在 `src/providers/<driver>/`，网关/运维/监控/看板/采集器只按 manifest 声明分发，没有厂商 `if (p.type === …)` 分支（`test/architecture-guard.test.js` 钉死，允许名单已归零）。新增一个 provider 驱动：

1. 建 `src/providers/<driver>/manifest.js`，声明全部 6 个能力槽（`transport` / `quota` / `activation` / `discovery` / `observed` / `addons` —— 不支持的一律显式写 `false`），外加 `driver` / `role`（routable|monitor） / `modelsDevProviders` / `plan.normalize` / `configSchema`。manifest 是纯元数据，禁止 import 任何运行时能力模块。
2. 只实现启用的能力模块（懒加载：`transport.js` / `quota.js` / `activation.js` / `discovery.js` / `observed.js`），导出签名必须满足 `src/providers/contract.js` 的对应校验器（`validateTransportModule` / `validateQuotaModule` / `validateActivationModule` / `validateDiscoveryModule` / `validateObservedModule`）。
3. 在 `src/providers/index.js` 注册 manifest（静态 import + `createDriverRegistry`），并同步补 `config/config.example.yaml` 示例与 `package.json` `scripts.lint` 的 `node --check` 条目（新配置键走上面「新增顶层配置段时」的三处同步）。
4. 验证：`node --test test/driver-manifest-conformance.test.js test/driver-phase3-conformance.test.js test/architecture-guard.test.js` 全绿，`npm run config:check` 通过。gateway / ops / monitor / dashboard / collect 核心代码不需要动。

## 新增顶层配置段时

同一个改动里必须同时改三处：`validateConfig` 白名单、`config/config.schema.json`、`config.example.yaml`。漏了白名单，配置会被静默丢弃（2026-10 的历史事故）；漏了 schema，`config:check` 会把合法的键报成未知键。`test/config-schema.test.js` 会检查 schema 与 `validateConfig` 输出的顶层键是否一致。
