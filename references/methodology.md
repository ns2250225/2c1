# 方法、赔率与参数

## 策略与限制

- 默认新闻路径 `news`：只在主项首发后有可比、路径平静的盘口证据时准入；`price` 是提前写定、用不同用途的受信工件验证的模型定价路径，可处理已变盘、首条可比报价之前的事实或没有特定新新闻的模型差值。两者不能混成同一个回测，也不能为出单临时切换。
- `had` 胜平负，`hhad` 让球后整数比分。让球 −1 的负是客队不败，+1 的胜是主队不败；其余方向须判断净胜球。Shin 或比例去水只提供基准，方向试算为公允概率加 `λ × dev`，不拿它计算正式金额。
- 现行 4%/8% 单腿 EV、8% 串关情景 EV、18% 公允/命中最低值、5% 单腿凯利门槛、深盘过滤、`dev` 上限、凯利档位、3.5% 总预留和负相关压力都是策略参数，不代表当前验证发现了最优值。旧版 1917 场收盘基准是观察性背景，不是当前售前策略的回测；仓库不附原始数据，不据此放宽门槛。
- `EV = p × O − 1`；`Kelly = EV / (O − 1)`。仓位按凯利档位再减半，不是严格意义的半凯利。节目输出的最差**测试情景**不等于真实最坏联合结果；跨联赛不消除相关、共同模型误差或高波动。无数据不许把假设填成实测。
- 早停不是无损。提前随机抽取一部分早停场做盲法深查，记录漏掉的可核实信号、价格仍可执行与否，和初审耗时；不能只数冷门或拿事后新闻证明赛前机会。证据与策略模型统一冻结后，在前滚窗口保留所有方向预测及入选/未入选原因。

## 官方数据与状态

- 竞彩统一接口：`getMatchCalculatorV1.qry`（业务日赛单）、`getFixedBonusV1.qry`（赔率历史）、`getUniformMatchResultV1.qry`（赛果和胜平负价格代理）。`poolList[].bettingAllup` 是串关标志，不用 `allUp` 或顶层 `bettingAllUp`；`hf/df/af` 只表示涨跌。报价查询失败、响应数据有缺失、未返回目标业务日与官方明确无可售场次分别说明。
- 赛果优先使用官方同业务日及比赛 ID；未提供业务日字段时，可用归档 ID 对照；仅凭星期推断的记录明示来源，不会覆盖冲突身份。盘口代理不等于可执行收盘价或成交。参见 [复盘](review-calibrate.md)。

## 常用参数

| 命令 | 关键选项 |
|---|---|
| `lessons` | `--compact` 写回执，`--list` 仅查索引；可用 `--dir`、`--receipt` 指定来源 |
| `fetch` | `--date YYYY-MM-DD`、`--out FILE`、`--no-history`、`--show-skipped`；报价快照不可覆盖 |
| `calc` | `--data FILE`、`--picks FILE`、`--bankroll N`、`--pred-out FILE`、`--legs 2\|3`、`--max-total N`、`--max-show N`、`--state-dir DIR`、`--model-trust FILE`、`--model-artifact FILE` |
| `calc` 试算 | `--no-save` / `--show-gap` / `--anti-fav-gate off` 与放宽默认风控参数禁止签发正式建议；旧日期宽限已移除 |
| `results` | `--date YYYY-MM-DD`、`--out FILE`、`--pred FILE`、`--matches FILE` |
| `calibrate` | `--results FILE`、可重复使用 `--pred FILE` / `--matches FILE`、`--state-dir DIR`、`--orders FILE` |

其余默认参数以命令行用法和 [输入契约](input-contract.md) 为准，正式运行必存策略版本与参数。
