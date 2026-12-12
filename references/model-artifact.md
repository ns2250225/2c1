# 独立模型与人工复核契约

`calc` 自动读取状态目录中的 `model-artifact.json` 与 `model-trust.json`，也可用 `--model-artifact` / `--model-trust` 显式指定。没有有效工件时仍运行正式流程，但不会标星或给金额。**不要让生成分析的同一个代理自建审批名单、签发工件或代签。** 管理员通过独立渠道取得公钥，检查特征血缘、训练/OOS 分割及可重跑原始工件，再固定信任登记；模型供应者和人工复核者各自持有不同私钥，均不得入包。签名验证负责人和内容一致性，不证明数据天然真实，也不能阻止本机管理员自行更换信任文件。

## `model-trust.json`

```json
{
  "models": [{
    "keyId": "provider-v1",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n",
    "modelId": "score-model", "modelVersion": "1.0", "dataVersion": "2026.12",
    "strategy": "news", "features": ["independent-historical-scores", "confirmed-lineups"],
    "evaluationHash": "<经审核并冻结的样本与窗口 SHA-256>",
    "auditUrl": "https://provider.invalid/reproducible-audit"
  }],
  "reviewers": [{ "id": "reviewer-one", "publicKey": "-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n" }]
}
```

占位 URL 和密钥不能用于推荐。一个 `keyId` 只登记一个模型+数据版本；历史版本单独保留。`auditUrl` 由审核人员实际打开和检查，程序不访问它。使用 `scripts/model_artifact.mjs` 的 `evaluationHash(doc)` 冻结窗口和原始评估行；发布新预测不能改动这部分，变更须重新审批。

## `model-artifact.json`

封包为 `{ "keyId": "provider-v1", "payload": "<原始 UTF-8 JSON 的 Base64>", "signature": "<同一原始字节的 Ed25519 签名 Base64>" }`，用 Node `crypto.sign(null, raw, privateKey)` 或等价工具签名。原始 JSON：

| 字段 | 要求 |
|---|---|
| `schema`、版本 | `schema: 1`，以及 `modelId`、`modelVersion`、`dataVersion`、`strategy`，匹配审批登记 |
| `features`、`usesTargetOdds` | 有独立审查的特征集合；不能用竞彩目标价或其再发布数据生成概率。`usesTargetOdds: false`；目标市场只作评估时的同点基准 |
| `evaluatedThrough` | 样本内所有 OOS 结果已结算且早于当前预测发出时间；日期均带时区 |
| `folds[]` | 至少两个从早到晚、不重叠的 `{id, trainedThrough, start, end}`，训练截止必须早于验证窗 |
| `evaluation[]` | 每条 `matchId, foldId, pool, pick, goalLine, horizon, observedAt, kickoffAt, settledAt, probability, benchmarkObservedAt, benchmarkProbability, hit`。同组比赛不能重复，`hit` 为 0/1；`observedAt` 在验证窗且早于开赛，开赛不晚于 `settledAt`。同截点基准的时间与 `observedAt` 一致，仅进入评分 |
| `forecasts[]` | 每条 `businessDate, matchId, pool, pick, goalLine, kickoffAt, observedAt, featureThrough, horizon, probability, eventKeys`，与当前报价同赛前分段，且距报价不超过 6 小时；已提交主项的 `eventKey` 必须已包含、其首发时间不晚于模型特征截点 |

`horizon` 定义为距开赛 `t90m`（≤90 分钟）、`t6h`（>90 分钟且 ≤6 小时）、`early`（>6 小时）。`had` 不使用让球线，`hhad` 必须给整数线。按玩法、方向、让球线、赛前段及 10pp 点估计区间，对同段 ≥100 场、跨 ≥2 窗的实际 OOS 行重新计算 Brier；必须优于同批基准。下注估值采用分组命中率的单侧 95% Wilson 保守估计，不允许输入自报下界，也不允许结果等于或高于点估计。这是**分组**近似，依赖样本可比/独立等假设，不保证单场，不验证未来覆盖。模型升级需另留时间前滚的策略样本以评估变化。

## 候选 `review`

- 包含 `status: "approved"`、`by`（登记 ID）、`at`、`matchId`、`pool`、`pick`、`goalLine`（让球）、`strategy`、与候选一致的 `devPp`（定价路径省略 dev 时为 0）与裁去首尾空格后的 `reason`。复核时间在最新证据复核、预测发出之后，不晚于报价。
- `factIds` 覆盖候选全部证据；`factsHash = evidenceHash(pick.evidence)`；`artifactHash` 为模型原始 `payload` 解码字节的 SHA-256 十六进制；`lessonDigest` 从 `lessons --compact` 产生的回执读取。不要改写签名后的输入或绑定内容。
- `counterevidence: { status: "checked-none" | "resolved", reason, sources: [URL, ...] }`，实际记录反证或搜寻结果。定价策略另需 `market: { status: "reviewed", reason }`。有更正时可加 `correction: { decisionId, reason }`；它不会解除过去票据的限制。
- 审核人将**不含 `signature`** 的完整对象按 `scripts/analysis_guards.mjs` 导出的 `canonicalJson` 序列化，再用 `crypto.sign(null, Buffer.from(canonicalJson(review)), privateKey).toString('base64')` 填写 `signature`。对象键排序、数组顺序保留；任意字段变更都须重签。
