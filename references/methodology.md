# 方法论背景、回测依据与脚本参数手册

> 本文件为按需参考文档：日常推荐分析遵循 `SKILL.md` 即可，仅当需要向用户解释规则来由、排查参数或兼容旧格式时读取。

---

## 一、抽水结构与长赔防护（1917 场实测依据）

用 2026-06~12 竞彩官方收盘固定奖金 + 赛果共 1917 场回测，水位中位数 1.129，**没有任何赔率段等注为正**；但亏损极不均匀：

- 固定奖金 < 1.3：等注 ROI −5%
- 固定奖金 1.8~4：约 −11%
- 固定奖金 5~7：−24%
- 固定奖金 ≥ 7：−42%

按比例去水会把长赔方向的公允概率高估 2~3pp、把 70%+ 的热门低估 8pp；Shin 法在同一批数据上校准更好，故脚本默认 Shin。由此两条结构规则进脚本：

- **长赔防护**：公允概率 < 18% 的方向直接弃盘。EV 铁线要求采信概率 ≥ 1.08/O，折算成绝对 pp 后长赔方向所需偏离最小（旧版回测中"所需偏离最小的方向"100% 是该场最长赔方向）——"哪边容易过线"恰好指向最亏的区域，绝不能据此选方向。
- **相对偏离上限**：`dev` 不得超过公允概率的 50%。公允 20% 的方向主张 +10pp 等于说市场把概率低估了一半，这种主张几乎不可能由公开信息支撑。

---

## 二、正路通道与逆正路门槛（v1.7.0，1917 场实测依据）

「正路」指胜平负盘的热门方按预期赢球。同一批 1917 场回测显示，旧规则在结构上选不到正路方向——EV 铁线叠加 λ 收缩后，过线所需偏离随公允概率单调上升：

| 方向公允概率 | 实际命中 | 等注 ROI | 过线所需 dev 中位（EV>+8%、λ=0.7） |
|---|---|---|---|
| 18%~25% | 23.5% | −9.2% | 8.7pp |
| 25%~33% | 30.2% | −7.4% | 9.7pp |
| 42%~50% | 46.2% | −8.6% | 12.6pp |
| 60%~70% | 63.7% | −9.4% | 15.8pp |
| 70%~80% | 74.5% | −7.2% | 17.3pp |

`dev≤12pp` 时，1159 个正路方向（热门且公允 ≥50%）**没有一个能过线**；能过线的方向平均命中只有 31%，两腿串起来不到 10%。结果是候选全部落在平局、冷门胜、受让方不败这类反热门方向上，热门一赢全输。而正路本身的定价并不差：公允 ≥60% 的热门 726 场命中 70.4%（公允 70.5%）、等注 ROI −7.7%，不比旧规则实际选中的区域（−9.7%）更亏。

- **正路通道**：胜平负盘、该场热门方（主/客中公允较高者）且公允 ≥60% 的方向，单腿 EV 线为 +4%（`--fav-min-ev`，设为 0.08 即关闭通道）。两条 +4% 的腿串起来整串 EV 仍 >+8%，脚本在组合层面再查一次整串 EV。通道放宽的只是价格门槛，不是证据标准；证据日期之后盘口反向移动 ≥1.5pp（热门在退盘）→ 通道拒收。胜平负未开售的超级热门（通常只开让球 −2 盘）没有正路通道。
- **正路仓位封顶**：含正路腿的串关仓位不超过 1%（`--fav-stake-cap`），单关参考仓位不超过 2%。短赔下凯利值对概率误差极敏感（固定奖金 1.25 时采信概率差 1pp，凯利值差 5pp）。
- **逆正路门槛**：本场存在公允 ≥60% 的热门，而提交的方向在热门赢球时必输（胜平负的平 / 冷门胜、让球 ±1 盘的不败方向）——脚本标注〔逆正路〕。热门公允 60%~70% 时「热门不胜」合计 36.3%，70% 以上只有 22.1%。证据必须尚未被定价：最新证据早于开盘（比开盘日早超过 1 天）、证据之后盘口已顺势移动 ≥1.5pp、或无赔率历史可核对 → **拒收，下调 dev 也不能通过**（`--anti-fav-gate off` 可退回仅警告）。
- **浅盘热门不进通道**：公允 50%~60% 的热门（固定奖金约 1.6~1.85）在回测的两个时段都是命中约 48%、公允约 55%，等注 ROI −20%（样本 433 场，按"警惕"使用），仍按 +8% 铁线执行。

命中率上去不等于有边际：正路基础 ROI 仍是 −7.7%，通道是否兑现由 `calibrate` 的「正路 / 逆正路分组」跟踪，正路组长期跑输就把 `--fav-min-ev` 调回 0.08。

---

## 三、让球盘方向语义（396 场让球 ±1 实测依据）

- 396 场让球 ±1 实测：受让方胜固定奖金中位 3.77、命中 23.5%（单腿易过线却极难配票）；不败方向中位 1.86、命中 47.2%、等注 ROI −7.2%；让球方赢 2 球以上等注 ROI −21.0%（最贵产品）。
- 不败方向（让球(−1)负 / 让球(+1)胜）等价于胜平负盘的"让球方不胜"，属于结果判断，封顶 16pp（`--nolose-cap`）；超过 12pp 的部分须过盘口走势硬门槛（证据早于开盘 / 盘口已顺势 / 无赔率历史 → 拒收）。
- 净胜球方向（赢 2 球以上 / 恰赢 1 球，及让球 ±2 盘全部方向）封顶 12pp（`--hhad-cap`），只吃净胜球边际证据。

---

## 四、数据源接口结构

竞彩网官方接口（脚本已封装，带超时与 2 次重试）：

```text
实时固定奖金  https://webapi.sporttery.cn/gateway/uniform/football/getMatchCalculatorV1.qry?channel=c
赔率变动历史  https://webapi.sporttery.cn/gateway/uniform/football/getFixedBonusV1.qry?clientCode=3001&matchId=<matchId>
赛果与收盘价  https://webapi.sporttery.cn/gateway/uniform/football/getUniformMatchResultV1.qry?matchBeginDate=…&matchEndDate=…
```

- `value.matchInfoList[]` 按 `businessDate`（业务日）分组，`subMatchList[]` 为当日可售场次。
- `hf/df/af` 是**固定奖金涨跌箭头**（1 升 / −1 降 / 0 不变），**不是单关标记**；单关标志在 `poolList[]` 的 `single`，串关门槛在 `poolList[]` 的 `bettingAllup`（投注端标志，脚本写入 `single`/`bettingAllup`/`selling`）。**不要用 `poolList[].allUp` 当串关门槛**——它是渠道位标志，实测跨 2 个业务日 29 场恒为 0（同期 `bettingAllup` 恒为 1），用它当门槛会把全场误标「不可串」、无损剪枝后 0 场直接弃盘（v1.13.1 修复）；顶层 `subMatchList[].bettingAllUp` 同样恒为 0，也不可用。字段缺失记 null，**正式流程**保持 v1.13.1 仅拦显式 false（与 `selling` 同口径）；**弃盘备选**从实时响应取值，必须明确在售且可串。
- 赔率变动历史写入数据文件的 `history`，是判断"证据是否已被定价"的客观依据。

---

## 五、脚本完整参数参考

`fetch`、`calc` 默认 `--mode daily-required`，显式 `--mode strict` 仅按正式规则筛选。默认保留数学上无法达到正式价格线但仍可评估的场次。每日等级顺序为正式 A、非弱证据 B、含弱证据 C。B/C 不接受逆正路或纯市场补位，按联合概率降序、非同构优先、情景 EV 降序选择；概率乘积采用独立假设，跨联赛不保证独立。每日模式一组；B/C 不按凯利，固定 2 元且不超银行库 0.1% 和预算，不足 2 元只展示。下述 EV 与凯利门槛用于正式组合。

```text
scripts/sporttery_2c1.mjs fetch [--date YYYY-MM-DD] [--out FILE] [--no-history] [--show-skipped]
    [--devig shin|proportional] [--shrink 0.7] [--dev-cap 20] [--hhad-cap 12] [--nolose-cap 16]
    [--dev-rel-cap 0.5] [--min-fair 0.18] [--min-ev 0.08] [--fav-min-ev 0.04] [--fav-min-fair 0.6]
    抓取业务日可售赛事总览 + 无损结构/数学剪枝 + 逐场赔率变动历史（盘口走势表），写 sporttery-matches-<date>.json

scripts/sporttery_2c1.mjs calc --data FILE --picks FILE --bankroll N
    [--legs 2|3] [--min-ev 0.08] [--shrink 0.7] [--devig shin|proportional]
    [--dev-cap 20] [--dev-rel-cap 0.5] [--hhad-cap 12] [--nolose-cap 16] [--min-fair 0.18] [--dev-ladder 8,12,16]
    [--min-hit 0.18] [--max-show 8] [--max-total N] [--show-gap] [--no-save] [--pred-out FILE]
    [--fav-min-ev 0.04] [--fav-min-fair 0.6] [--fav-stake-cap 1] [--anti-fav-gate on|off] [--open-grace-days 1]
    [--receipt FILE] [--lessons-dir DIR]
    先校验教训读取回执（没读过 / 超 4 小时 / 教训有变动 → 报错退出），再评估候选 + 生成跨联赛 2串1 组合，
    输出「教训对照」（按合格候选特征匹配有效教训），自动累积写预测快照 sporttery-predictions-<businessDate>.json

scripts/sporttery_2c1.mjs results [--date YYYY-MM-DD] [--out FILE] [--pred FILE]
    抓取业务日官方赛果 + 收盘固定奖金，累积写入 sporttery-results.json（--date 缺省为昨天）

scripts/sporttery_2c1.mjs calibrate --pred FILE [--pred FILE2 ...] --results FILE
    计算 Brier / 命中数对比 / 经验最优 λ / CLV / 盘口走势分组 / 校准分桶 / 偏离分组 / 分池 ROI / 正路·逆正路分组 / 串关实际命中率

scripts/sporttery_2c1.mjs lessons [--compact] [--list] [--dir DIR] [--receipt FILE]
    输出 lessons/ 目录下的经验教训（推荐分析用 --compact 读有效行动清单省 token；复盘写新教训用默认全文；--list 只列清单）
    --compact 与全文模式读完后写读取回执 ./sporttery-lessons-read.json（--list 不写）
```

### 关键参数说明

- `--shrink`：采信系数 λ（默认 0.7；1 = 关闭收缩；调低更保守）。
- `--devig`：去水方法（默认 `shin`，可选 `proportional`）。
- `--dev-cap`：偏离硬上限（默认 20pp）。
- `--dev-rel-cap`：相对偏离上限（默认 0.5，即 `dev ≤ 公允概率 × 50%`）。
- `--min-fair`：长赔防护的公允概率下限（默认 0.18；0 = 关闭）。
- `--hhad-cap`：让球盘净胜球方向 dev 上限（默认 12pp；也兼容旧档位名 `medium`→12）。
- `--nolose-cap`：让球 ±1 盘不败方向 dev 上限（默认 16pp；设为 12 即与净胜球方向同封顶）。
- `--dev-ladder`：旧 `claim` 档位固定偏离映射表（`weak,medium,strong`，默认 `8,12,16`，仅兼容用）。
- `--fav-min-ev` / `--fav-min-fair` / `--fav-stake-cap`：正路通道单腿 EV 线（默认 0.04，设 0.08 关闭）、热门公允下限（默认 0.6）、含正路腿串关仓位上限（默认 1%）。
- `--anti-fav-gate`：逆正路硬门槛开关（默认 `on`；`off` 退回仅警告）。
- `--open-grace-days`：证据时效宽限天数（默认 1；0 = 早于开盘日即视为已定价）。
- `--min-hit`：串关命中率下限（默认 0.18）。
- `--max-show` / `--max-total`：组合展示条数上限（默认 8）/ 总投入上限（元，按串关凯利贪心保留）。
- `--show-gap`：输出方向缺口表（仅事后诊断，严禁据此填 dev 或选方向）。
- `--show-skipped`：（fetch）展示被无损剪枝跳过场次的盘口走势。
- `--receipt`：（lessons / calc / fetch）教训读取回执路径（默认 `./sporttery-lessons-read.json`；`lessons` 与 `calc` 不在同一目录运行时两边传同一路径）。
- `--lessons-dir`：（calc）校验回执与匹配「教训对照」所用的教训目录（默认技能目录下的 `lessons/`；`lessons` 子命令对应的是 `--dir`）。

**调参红线**：参数最终取值由 `calibrate` 累计数据决定——不要为了多出单而放宽 `--min-fair`、`--dev-rel-cap`、`--nolose-cap`、`--shrink`，或把 `--fav-min-ev` 调到 0.04 以下、关闭 `--anti-fav-gate`。picks 主格式为 `dev`（pp 数值）；旧 `claim`/`prob` 仅兼容并输出弃用警告。
