# 内置基准数据来源与说明（scripts/ 内置快照）

本文件与两个快照 JSON 平铺在 `scripts/` 目录（技能包仅支持两级目录，scripts/ 下不得再嵌套子目录），是俱乐部泊松锚（`scripts/club_poisson.py` / `model_bridge.py`）使用的**内置基准/回退快照**，随技能打包分发。**数据来源**：[MattCheng23/football-analysis](https://github.com/MattCheng23/football-analysis) `01_当前模型/` 目录（打包时点 2026-12-14）。

> **v1.22.0 起角色变化**：状态数据改为**每次运行实时采集**（v1.22.0 为 `fotmob_collect.py` 单通道；**v1.23.0 起为 `results_collect.py` 多通道回退链：fd → fxdl → FotMob 方案A**）；两个快照降级为——① 攻防基准（λ 基准层，仍是必需静态参数）；② xG 快照仅作实时采集失败时的**回退数据源**（数据已过期 → 回退锚一律低置信，仅研究参考）。

## 文件

| 文件 | 上游原始文件 | 内容 | 快照时点 |
|---|---|---|---|
| `league-base-20260816.json` | `联赛攻防基准_20260816.json` | 17 个联赛的主/客场均进失球基准（hg/ha/ag/aa）——λ 基准层 | 2026-08-16 |
| `league-xg-20260914.json` | `联赛xG基准_20260914.json` | 12 个联赛 216 队的场均进失/xG/主客场细分/近5场——仅实时采集失败的回退 | 2026-09-14 |

与上游的差异：仅重命名为 ASCII 文件名（内容一字未改），便于打包与跨平台。

## 许可说明

上游采用**双授权**：代码 MIT；**内容材料（含规则体系/数据/文档）保留所有权利**——欢迎学习与引用（注明来源），禁止商业使用与再分发。本目录两个 JSON 属于其内容材料，按**引用方式**内置并在此明确署名；**本仓库及其技能包不得用于商业用途**，不得脱离本技能的归属单独再分发这些数据；若上游作者要求调整引用方式，应从其要求（更新或移除快照，见下）。

## 更新方法

上游更新 `01_当前模型/` 的基准 JSON（文件名带日期）后：

1. 下载新的两个 JSON 到 `scripts/`，按同样的 ASCII 命名（`league-base-<YYYYMMDD>.json` / `league-xg-<YYYYMMDD>.json`）；
2. 更新 `scripts/club_poisson.py` 顶部的 `LEAGUE_BASE_FILE` / `XG_FILE` / `XG_DATA_DATE` 三个常量；
3. 更新本文件的表格与本段日期；
4. 重跑 `model --doctor` 与回归测试。

> **实时状态无需刷新**——每次运行由 `results_collect.py` 多通道采集（fd 赛果 CSV → fxdl JSON → FotMob 方案A 兜底；口径同上游 `team_form.py`：联赛内近 5 主/客场场均进失；fotmob 通道权威比分只用 `status.scoreStr`）。若上游采集方案/口径调整，应同步 `results_collect.py`/`fotmob_collect.py` 与 `club_poisson.py` 的注释与署名。
