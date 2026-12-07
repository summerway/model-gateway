# /v1/availability：任务开工前额度预检（MG65）

herdr / task-dispatch 等调度方在**起 agent 之前**问一句「这个模型（或渠道）现在有没有额度」。持普通网关 key 调 `GET /v1/availability`，得到整体结论、最早恢复时间和链上每个渠道的明细。

**纯只读**：聚合 provider 凭据健康位、熔断相位、QuotaProbe（served）与 observed 订阅额度快照；不触发额度探测（不调 refresh）、不改链序与路由。

## 参数与鉴权

| 参数 | 必填 | 说明 |
|---|---|---|
| `model` | 二选一 | 模型名，如 `glm-5.3`；检查它的 fallback 链上全部渠道 |
| `provider` | 二选一 | 渠道 id，如 `gemini`、`glm-primary`；只检查该渠道 |

`model` 与 `provider` **恰好给一个**：都给或都不给 → `400`；模型/渠道不存在 → `404`。

鉴权与其它 `/v1/*` 端点相同：普通网关 key，`Authorization: Bearer <key>`（或 `x-api-key`）。缺 key → `401`。响应带 `cache-control: no-store`（每次实时聚合，不要缓存）。

## 响应字段

```json
{
  "status": "available",
  "target": { "model": "glm-5.3" },
  "checkedAt": "2026-12-01T08:00:00.000Z",
  "earliestResetAt": "2026-12-01T10:00:00.000Z",
  "providers": [
    {
      "id": "glm-primary", "type": "glm",
      "status": "exhausted", "reason": "quota_fiveHour",
      "resetAt": "2026-12-01T10:00:00.000Z",
      "fetchedAt": "2026-12-01T07:55:00.000Z", "stale": false
    },
    { "id": "glm-backup", "type": "glm", "status": "available", "reason": "ok", "resetAt": null, "fetchedAt": null, "stale": null },
    { "id": "deepseek", "type": "openai", "status": "available", "reason": "no_probe", "resetAt": null, "fetchedAt": null, "stale": null }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `status` | 整体结论（枚举见下）：任一渠道 `available` 即 `available`；否则有 `exhausted` 即 `exhausted`；否则 `unknown` |
| `target` | 请求回显 `{ model }` 或 `{ provider }` |
| `checkedAt` | 本次判定时间（ISO） |
| `earliestResetAt` | 最早恢复时间（ISO 或 null）：非 available 渠道 `resetAt` 的最小值——跨渠道**任一恢复**即可用；整体 available 或全部缺恢复时间时为 null |
| `providers` | 链上每个渠道的明细，按 fallback 链顺序 |
| `providers[].resetAt` | 该渠道恢复时间（ISO 或 null）；exhausted 时取所有命中窗口中**最晚**的重置（单渠道要等全部窗口恢复） |
| `providers[].fetchedAt` / `stale` | 来自额度快照；无快照的渠道为 null |
| `providers[].account` | 仅 observed 快照有：已脱敏的账号标识，原样带出 |

## status / reason 枚举

渠道按「凭据 → 熔断 → 额度快照」顺序判定，首个命中即定：

| status | reason | 含义 |
|---|---|---|
| `unavailable` | `credentials` | provider 凭据不可用（registry 健康位 `healthy:false`），无恢复时间 |
| `unavailable` | `circuit_open` | 熔断 open，冷却中；`resetAt` = 冷却结束时间 |
| `exhausted` | `balance` | 按量渠道余额 ≤ 0 或 probe 明确 `isAvailable:false` |
| `exhausted` | `quota_fiveHour` / `quota_weekly` / `quota_fiveHour+weekly` | 订阅额度用满（5h 档 100% 且快照新鲜；周额度/30 天档 stale 也生效） |
| `unknown` | `stale` | 快照已过期（stale）且无额度命中，不敢下结论 |
| `unknown` | `probe_failed` | 最近一次额度探测失败 |
| `unknown` | `no_snapshot` | 渠道在探针名单里但快照尚未到达 |
| `available` | `no_probe` | 按量渠道无额度探针：凭据与熔断均无恙即视为可用 |
| `available` | `ok` | 额度快照健康且未用满 |

周额度/30 天档缺重置时间时按百分比生效，此时 `resetAt`/`earliestResetAt` 为 null（无法预告恢复点）。

## 示例

```bash
# 模型维度（整条 fallback 链）
curl -s -H "Authorization: Bearer $GATEWAY_KEY" \
  "http://127.0.0.1:8080/v1/availability?model=glm-5.3"

# 渠道维度（如 Gemini 订阅监控位）
curl -s -H "Authorization: Bearer $GATEWAY_KEY" \
  "http://127.0.0.1:8080/v1/availability?provider=gemini"
```

错误：`401 {"error":"unauthorized"}`、`400 {"error":"exactly one of model or provider is required"}`、`404 {"error":"unknown model or provider"}`。

## 边界

预检**只降低开工即撞墙的概率，不承诺任务途中不耗尽**：额度是探针最近一次的观测（默认分钟级），长任务跑一半撞上窗口用满是正常情况；`available` 只代表「现在能开工」。`unknown` 表示数据不足（快照过期/探测失败/未到达），调度方可自行决定按 available 重试或换目标。
