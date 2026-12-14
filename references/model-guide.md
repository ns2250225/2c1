# 俱乐部泊松模型锚 · 使用指南（football-analysis 桥接）

`model` 子命令对俱乐部白名单联赛提供定量锚：λ = 联赛攻防基准 × 状态指数 × 主场系数 → 独立泊松网格 → 1X2 概率 / 净胜球分布 / 让球线覆盖 / 比分 TOP3。λ 公式与联赛参数改编自 [football-analysis](https://github.com/MattCheng23/football-analysis) 的 **MIT 代码** `poisson_predict.py`（V10.36，含署名）；**状态数据采集改编自其采集方案**（`FotMob数据获取方案` 方案A + `team_form.py` 口径，MIT 代码，含署名）。

**先读定位（重要）**：模型锚 = ① `★分歧` 深查指引 + ② 净胜球/大小球定量参考 + ③ 受限 `[数据]` 类证据（`model://` 引用，calc 字节级校验，**单独最多支撑 dev +4pp**，任何一票永远不可能只靠模型出票）。上游自述"庄家收盘赔率是最强预测器"——模型大概率不比市场准；真实增益由复盘 `calibrate` 的「模型锚分组」用赛果回答，长期跑输就收紧或停用。

---

## 一、运行要求（零安装；状态数据每次运行联网采集）

**纯 Python 标准库**——任意 Python 3 即可运行，无需 venv / pip / 第三方依赖。v1.22.0 起**状态数据每次运行实时采集**（FotMob 联赛赛果 SSR 页，Googlebot UA；传输优先系统 curl，缺失自动降级 urllib 直连）。校验：

```bash
node <skill目录>/scripts/sporttery_2c1.mjs model --doctor
```

检查 Python / curl / 映射表、桥接与采集模块 / 内置基准快照文件完整性。未装 Python 时 model 明确报错——报告如实注明「模型锚不可用」继续正常流程即可。

## 二、状态数据链路（三级降级，逐场显式标注）

1. **实时采集**（唯一可作 evidence 的口径）：`fotmob_collect.py` 按请求涉及的白名单联赛抓 `https://www.fotmob.com/leagues/{id}/results/{slug}`（`__NEXT_DATA__` → `fixtures.allMatches` 全赛季赛果），算每队**联赛内最近 5 场主/客场**场均进失（finished 场次按时间序，样本 <2 视为无状态；**权威比分只用 `status.scoreStr`**——上游踩坑记录：点球大战场次 API 的 score 字段会返回点球比分）。运行内按联赛去重，不做跨运行缓存——"每次运行实时采集"。
2. **快照回退**：采集失败 / 队名未命中 / 样本不足 → 回退内置 xG 快照（`baseline/league-xg-20260914.json`，12 联赛 216 队）。**快照数据已过期 → 一律低置信，仅研究参考，绝不冒充实时**。
3. **纯基准**：无任何状态数据 → 纯联赛基准锚（低置信）。

采集完全失败不中断流程：该场回退快照/纯基准，报告 `dataSources.liveCollection.failed` 列出失败联赛与原因；`notes` 逐场写明降级原因。

## 三、内置基准与许可（重要）

- **联赛攻防基准**：`scripts/model/baseline/league-base-20260816.json`（17 联赛 hg/ag 主客场基准，随技能分发）——λ 的基准层，静态参数。缺该联赛 → 内置近似参数（PARAMS，改编自上游 MIT 代码）→ **低置信**。
- **xG 回退快照**：`baseline/league-xg-20260914.json`（12 联赛 216 队）——仅实时采集失败时的回退数据源。来源与更新方法见 `baseline/BASELINE.md`。
- **许可**：两个 JSON 为上游的**内容材料，保留所有权利**（欢迎引用须注明来源，禁止商业使用与再分发）——按**引用方式**内置并明确署名（bridge 报告的 `dataSources.attribution` 与 `baseline/BASELINE.md`）；**技能包不得用于商业用途**；上游作者要求调整引用方式时应配合（更新或移除快照）。

## 四、覆盖范围与置信规则（calc 强制）

| 联赛 | FotMob 采集通道 | 高置信形态（✅ evidence，≤4pp 照旧） | 低置信形态 |
|---|---|---|---|
| 英超/西甲/意甲/德甲/法甲/荷甲/葡超/日职/韩K联/巴甲/挪超/瑞超/英冠/美职联/芬超/欧冠 | 有（`leagues_zh2en.json` 的 `fotmob` 字段，id/slug 2026-12-14 逐一实测验证） | 实时状态双侧齐全 + 攻防基准快照 → **含状态·实时** | 快照回退 / 纯基准（近似参数/映射缺失同样低置信） |
| 欧冠资格赛/欧罗巴资格赛 | 无通道 | —（恒低置信） | 纯基准 |

- **队名映射缺失**（竞彩新译名/升降级新队）→ 该场退化快照回退/纯基准 + 低置信；往 `clubs_zh2en.json` 补一行即可（英文名必须与 FotMob 联赛页球队键一致；12 个有 xG 快照的联赛 216 队已全量核对一致）。
- **FotMob 联赛 id 漂移**：FotMob 会重编联赛 id（实测：意甲 91→55、德甲 35→54、法甲 4→53、MLS→130）。采集报「allMatches 为空/应用壳页」时先核对 id——用 `curl -s -A "Googlebot UA" https://www.fotmob.com/leagues/{id}` 看 27 字节重定向提示里的规范 slug。
- **口径局限**：独立泊松近似（无 Dixon-Coles 修正）、无伤停/临场输入、状态是赛果统计（不知道阵容）、状态样本=联赛内近 5 主/客（上游 team_form.py 为全赛事口径，样本稍广）——只作粗粒度参考，不改 12pp/16pp 封顶。

## 五、数据刷新

**状态数据**：无需刷新——每次运行实时采集，永远新鲜。

**内置基准/回退快照**（上游仓库更新 `01_当前模型/` 的基准 JSON 后）：

1. 下载新的 JSON 到 `scripts/model/baseline/`，按 ASCII 命名（`league-base-<YYYYMMDD>.json` / `league-xg-<YYYYMMDD>.json`）；
2. 更新 `scripts/model/club_poisson.py` 顶部的 `LEAGUE_BASE_FILE` / `XG_FILE` / `XG_DATA_DATE` 三个常量；
3. 更新 `baseline/BASELINE.md` 的表格与日期；
4. 重跑 `model --doctor` 与回归测试。

**FotMob 通道**：联赛 id/slug 变了就改 `leagues_zh2en.json` 的 `fotmob` 字段（发现渠道：重定向提示法，见上节）。

## 六、命令速查

```text
model --data sporttery-matches-<日>.json [--out FILE] [--divergence-pp 8] [--form-file 采集.json]
    跑俱乐部泊松锚：实时采集状态 → 分歧表 + λ 与净胜球参考 + 规范证据行，写 sporttery-model-<日>.json
    --form-file：离线回放（跳过联网；文件格式 = fotmob_collect.collect() 输出，键为竞彩联赛名）
model --doctor
    环境自检：Python / curl / 映射表·桥接·采集模块 / 内置基准快照完整性
python -I scripts/model/fotmob_collect.py --config scripts/model/leagues_zh2en.json --leagues 英超,西甲
    采集模块自检：只抓指定联赛并打印采集 JSON（stderr 显示进度）
calc --model sporttery-model-<日>.json ...
    启用模型锚校验：model:// 逐字比对 + 置信度检查 + 保守上限 + 快照记录模型字段
calibrate --pred ... --results ...
    自动含「模型锚分组」：含锚 vs 其余候选的命中/ROI + 方向 Brier（模型 vs 市场公允 vs 采信）
```

白名单之外的联赛（含所有国际赛）自动跳过；国际赛场次的 `⚑国际赛` 标记仅供检索视角提示（征召/大名单），无模型锚。
