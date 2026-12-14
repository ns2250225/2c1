# 俱乐部泊松模型锚 · 使用指南（football-analysis 桥接）

`model` 子命令对俱乐部白名单联赛提供定量锚：λ = 联赛攻防基准 × 状态指数 × 主场系数 → 独立泊松网格 → 1X2 概率 / 净胜球分布 / 让球线覆盖 / 比分 TOP3。λ 公式与联赛参数改编自 [football-analysis](https://github.com/MattCheng23/football-analysis) 的 **MIT 代码** `poisson_predict.py`（V10.36，含署名）。

**先读定位（重要）**：模型锚 = ① `★分歧` 深查指引 + ② 净胜球/大小球定量参考 + ③ 受限 `[数据]` 类证据（`model://` 引用，calc 字节级校验，**单独最多支撑 dev +4pp**，任何一票永远不可能只靠模型出票）。上游自述"庄家收盘赔率是最强预测器"——模型大概率不比市场准；真实增益由复盘 `calibrate` 的「模型锚分组」用赛果回答，长期跑输就收紧或停用。

---

## 一、运行要求（零安装、零网络）

**纯 Python 标准库 + 内置数据快照**——任意 Python 3 即可运行，无需 venv / pip / 第三方依赖，也**不联网**（基准数据随技能内置）。校验：

```bash
node <skill目录>/scripts/sporttery_2c1.mjs model --doctor
```

检查 Python 可用性、映射表/桥接/内置快照文件完整性。未装 Python 时 model 明确报错——报告如实注明「模型锚不可用」继续正常流程即可。

## 二、内置数据快照与许可（重要）

- **数据文件**：`scripts/model/baseline/`（随技能打包分发）——`league-base-20260816.json`（17 联赛攻防基准）+ `league-xg-20260914.json`（12 联赛 216 队状态数据），来源与更新方法见 `baseline/BASELINE.md`。
- **许可**：两个 JSON 为上游的**内容材料，保留所有权利**（欢迎引用须注明来源，禁止商业使用与再分发）——按**引用方式**内置并明确署名（bridge 报告的 `dataSources.attribution` 与 `baseline/BASELINE.md`）；**技能包不得用于商业用途**；上游作者要求调整引用方式时应配合（更新或移除快照）。
- **不收缩**：v1.21.0 起状态指数**永远按快照数据全额使用**，不随快照日期衰减。快照是 λ 计算的"时点口径"——快照越旧，"含状态"锚反映的越接近快照时点而非当前状态，解读时注意证据行里的状态标注（含状态 / 纯基准）。

## 三、覆盖范围与置信规则（calc 强制）

| 联赛 | 状态数据 | 锚形态 | 可作 evidence？ |
|---|---|---|---|
| 英超/西甲/意甲/德甲/法甲/荷甲/葡超/日职/韩K联/巴甲/挪超/瑞超 | 内置 xG 快照每队主/客场场均进失（216 队映射 `clubs_zh2en.json`） | 含状态 | ✅（≤4pp 保守上限照旧） |
| 英冠/美职联/芬超/欧冠/欧冠资格赛/欧罗巴资格赛 | 快照无 xG 数据 | 纯基准（联赛平均 λ） | ❌ 低置信，仅研究参考 |

- **队名映射缺失**（竞彩新译名/升降级新队）→ 该场退化纯基准锚 + 低置信；往 `clubs_zh2en.json` 补一行即可（英文名必须与 xG 快照键完全一致）。
- **口径局限**：独立泊松近似（无 Dixon-Coles 修正）、无伤停/临场输入、状态数据是赛果统计（不知道阵容）——只作粗粒度参考，不改 12pp/16pp 封顶。

## 四、数据刷新（换快照文件）

上游仓库更新 `01_当前模型/` 的基准 JSON（文件名带日期）后：

1. 下载新的两个 JSON 到 `scripts/model/baseline/`，按 ASCII 命名（`league-base-<YYYYMMDD>.json` / `league-xg-<YYYYMMDD>.json`）；
2. 更新 `scripts/model/club_poisson.py` 顶部的 `LEAGUE_BASE_FILE` / `XG_FILE` / `XG_DATA_DATE` 三个常量；
3. 更新 `baseline/BASELINE.md` 的表格与日期；
4. 重跑 `model --doctor` 与回归测试。

## 五、命令速查

```text
model --data sporttery-matches-<日>.json [--out FILE] [--divergence-pp 8]
    跑俱乐部泊松锚：分歧表 + λ 与净胜球参考 + 规范证据行，写 sporttery-model-<日>.json
model --doctor
    环境自检：Python / 映射表与桥接文件 / 内置快照完整性
calc --model sporttery-model-<日>.json ...
    启用模型锚校验：model:// 逐字比对 + 置信度检查 + 保守上限 + 快照记录模型字段
calibrate --pred ... --results ...
    自动含「模型锚分组」：含锚 vs 其余候选的命中/ROI + 方向 Brier（模型 vs 市场公允 vs 采信）
```

白名单之外的联赛（含所有国际赛）自动跳过；国际赛场次的 `⚑国际赛` 标记仅供检索视角提示（征召/大名单），无模型锚。
