# 俱乐部泊松模型锚 · 使用指南（football-analysis 桥接）

`model` 子命令对俱乐部白名单联赛提供定量锚：λ = 联赛攻防基准 × 状态指数 × 主场系数 → 独立泊松网格 → 1X2 概率 / 净胜球分布 / 让球线覆盖 / 比分 TOP3。λ 公式与联赛参数改编自 [football-analysis](https://github.com/MattCheng23/football-analysis) 的 **MIT 代码** `poisson_predict.py`（V10.36，含署名）；**状态数据采集改编自其采集方案**（`FotMob数据获取方案` 方案A + `team_form.py` 口径，MIT 代码，含署名）；v1.23.0 起采集升级为**多通道回退链**：fd（football-data.co.uk 赛果 CSV）→ fxdl（fixturedownload.com JSON）→ FotMob 方案A（兜底），fd/fxdl 赛果为免费公开数据源按引用方式使用。

**先读定位（重要）**：模型锚 = ① `★分歧` 深查指引 + ② 净胜球/大小球定量参考 + ③ 受限 `[数据]` 类证据（`model://` 引用，calc 字节级校验，**单独最多支撑 dev +4pp**，任何一票永远不可能只靠模型出票）。上游自述"庄家收盘赔率是最强预测器"——模型大概率不比市场准；真实增益由复盘 `calibrate` 的「模型锚分组」用赛果回答，长期跑输就收紧或停用。

---

## 一、运行要求（零安装；状态数据每次运行联网采集）

**纯 Python 标准库**——任意 Python 3 即可运行，无需 venv / pip / 第三方依赖。v1.23.0 起**状态数据每次运行实时采集**（多通道回退链：fd 赛果 CSV → fxdl JSON → FotMob SSR 兜底；传输优先系统 curl，缺失自动降级 urllib 直连）。校验：

```bash
node <skill目录>/scripts/sporttery_2c1.mjs model --doctor
```

检查 Python / curl / 映射表、桥接与采集模块 / 内置基准快照文件完整性。未装 Python 时 model 明确报错——报告如实注明「模型锚不可用」继续正常流程即可。

## 二、状态数据链路（三级降级，逐场显式标注）

1. **实时采集**（唯一可作 evidence 的口径）：`results_collect.py` 每联赛按 **fd → fxdl → fotmob** 顺序尝试，首个成功通道生效（`liveCollection.channelsUsed` 记录逐联赛通道）——**fd** 抓 football-data.co.uk 赛果 CSV（主联赛 `mmz4281/{season}/{code}.csv` 仅当季完赛、整年赛制 `new/{code}.csv` 按完赛年份过滤当年；赛季码自动推算 ≥6月按新赛季；注意 www→裸域 302 需跟随、UTF-8 BOM 需剥离；**fd 的 KOR.csv 实为挪威数据，勿用于韩K联**）；**fxdl** 抓 fixturedownload.com JSON feed（`{slug}-{起始年}`，如 `champions-league-2026`；已完赛 = HomeTeamScore/AwayTeamScore 非 null）；**fotmob** 抓 `https://www.fotmob.com/leagues/{id}/results/{slug}`（`__NEXT_DATA__` → `fixtures.allMatches`；**权威比分只用 `status.scoreStr`**——上游踩坑记录：点球大战场次 API 的 score 字段会返回点球比分）。fd 简写名（Man City）/fxdl 官方全称名（FC Barcelona）经 `team_aliases.json` 归一为 **FotMob 英文名**（输出键不变，`resolve_live_form` 零改动）。各通道算每队**联赛内最近 5 场主/客场**场均进失（完赛场次按时间序，样本 <2 视为无状态）。运行内按联赛去重，不做跨运行缓存——"每次运行实时采集"。
2. **快照回退**：采集失败 / 队名未命中 / 样本不足 → 回退内置 xG 快照（`scripts/league-xg-20260914.json`，12 联赛 216 队）。**快照数据已过期 → 一律低置信，仅研究参考，绝不冒充实时**。
3. **纯基准**：无任何状态数据 → 纯联赛基准锚（低置信）。

采集完全失败不中断流程：该场回退快照/纯基准，报告 `dataSources.liveCollection.failed` 列出失败联赛与原因；`notes` 逐场写明降级原因。

## 三、内置基准与许可（重要）

- **联赛攻防基准**：`scripts/league-base-20260816.json`（17 联赛 hg/ag 主客场基准，随技能分发；模型文件平铺在 `scripts/` 下，不得再建子目录）——λ 的基准层，静态参数。缺该联赛 → 内置近似参数（PARAMS，改编自上游 MIT 代码）→ **低置信**。
- **xG 回退快照**：`scripts/league-xg-20260914.json`（12 联赛 216 队）——仅实时采集失败时的回退数据源。来源与更新方法见 `scripts/BASELINE.md`。
- **许可**：两个 JSON 为上游的**内容材料，保留所有权利**（欢迎引用须注明来源，禁止商业使用与再分发）——按**引用方式**内置并明确署名（bridge 报告的 `dataSources.attribution` 与 `scripts/BASELINE.md`）；**技能包不得用于商业用途**；上游作者要求调整引用方式时应配合（更新或移除快照）。

## 四、覆盖范围与置信规则（calc 强制）

| 联赛 | 实时采集通道（fd→fxdl→fotmob） | 高置信形态（✅ evidence，≤4pp 照旧） | 低置信形态 |
|---|---|---|---|
| 英超/西甲/意甲/德甲/法甲/荷甲/葡超/日职/巴甲/挪超/瑞超/英冠/美职联/芬超 | fd（+ 美职联另有 fxdl） | 实时状态双侧齐全 + 攻防基准快照 → **含状态·实时** | 快照回退 / 纯基准（近似参数/映射缺失同样低置信） |
| 欧冠 | fxdl（fotmob 兜底） | 同上（基准快照缺欧冠 → 仍低置信） | 快照回退 / 纯基准 |
| 韩K联 | 仅 fotmob（无 fd/fxdl 免费源；fd 的 KOR.csv 实为挪威数据） | 同上 | 快照回退 / 纯基准 |
| 欧冠资格赛/欧罗巴资格赛 | 无通道 | —（恒低置信） | 纯基准 |

- **队名映射缺失**（竞彩新译名/升降级新队）→ 该场退化快照回退/纯基准 + 低置信；v1.26.1 起桥接在精确映射之外，会自动尝试 NFKC/空白规整和长度 ≥2 的唯一前缀（如 布伦特→布伦特福德→Brentford；富勒→富勒姆→Fulham），并同时复用于实时采集与 xG 快照回退；多目标歧义或过短简称不会被猜测。仍无法命中时再往 `clubs_zh2en.json` 补显式别名（英文名必须与 FotMob 联赛页球队键一致；12 个有 xG 快照的联赛 216 队已全量核对一致）。fd/fxdl 源队名出现新写法时先往 `team_aliases.json` 补一条（目标必须是 `clubs_zh2en.json` 里的英文名，回归测试会校验别名值完整性）。
- **FotMob 联赛 id 漂移**：FotMob 会重编联赛 id（实测：意甲 91→55、德甲 35→54、法甲 4→53、MLS→130）。采集报「allMatches 为空/应用壳页」时先核对 id——用 `curl -s -A "Googlebot UA" https://www.fotmob.com/leagues/{id}` 看 27 字节重定向提示里的规范 slug。
- **口径局限**：含**有界 Dixon-Coles 低比分修正**的泊松近似（v1.27.0：ρ 基线 −0.08，按市场总球线/总 λ/市场平局公允/深热门浮动，限幅 [−0.18, +0.035]，τ 只修 0-0/1-0/0-1/1-1 四格、τ 下限 0.05——思路改编自 football-quant-v3 `dynamic_rho_model.py`，输出 `rho` 字段含逐项 components 可审计）、无伤停/临场输入、状态是赛果统计（不知道阵容）、状态样本=联赛内近 5 主/客（上游 team_form.py 为全赛事口径，样本稍广）——只作粗粒度参考，不改 12pp/16pp 封顶。**模型反方 ≥8pp 为 calc 硬否决**（高置信锚在候选方向比市场公允低 ≥8pp 直接拒收，不进 B/C 回退）。

## 五、数据刷新

**状态数据**：无需刷新——每次运行实时采集，永远新鲜。

**内置基准/回退快照**（上游仓库更新 `01_当前模型/` 的基准 JSON 后）：

1. 下载新的 JSON 到 `scripts/`，按 ASCII 命名（`league-base-<YYYYMMDD>.json` / `league-xg-<YYYYMMDD>.json`）；
2. 更新 `scripts/club_poisson.py` 顶部的 `LEAGUE_BASE_FILE` / `XG_FILE` / `XG_DATA_DATE` 三个常量；
3. 更新 `scripts/BASELINE.md` 的表格与日期；
4. 重跑 `model --doctor` 与回归测试。

**采集通道维护**：fotmob 的联赛 id/slug 变了就改 `leagues_zh2en.json` 的 `fotmob` 字段（发现渠道：重定向提示法，见上节）；fd 联赛代码见 football-data.co.uk 各联赛页（跨年赛季码自动推算，整年赛制配置 `{"code": ..., "kind": "extra"}`）；fxdl 的 slug 见 fixturedownload.com 的 feed 列表（起始年自动推算）；fd/fxdl 源队名新写法补 `team_aliases.json`。

## 六、命令速查

```text
model --data sporttery-matches-<日>.json [--out FILE] [--divergence-pp 8] [--form-file 采集.json]
    跑俱乐部泊松锚：实时采集状态 → 分歧表 + λ 与净胜球参考 + 规范证据行，写 sporttery-model-<日>.json
    --form-file：离线回放（跳过联网；文件格式 = results_collect.collect() 输出，键为竞彩联赛名）
model --doctor
    环境自检：Python / curl / 映射表·桥接·采集模块 / 内置基准快照完整性
python -I scripts/results_collect.py --config scripts/leagues_zh2en.json --leagues 英超,西甲,欧冠
    采集模块自检：只抓指定联赛（fd→fxdl→fotmob 回退链）并打印采集 JSON（stderr 显示进度）
calc --model sporttery-model-<日>.json ...
    启用模型锚校验：model:// 逐字比对 + 置信度检查 + 保守上限 + 快照记录模型字段
calibrate --pred ... --results ...
    自动含「模型锚分组」：含锚 vs 其余候选的命中/ROI + 方向 Brier（模型 vs 市场公允 vs 采信）
```

白名单之外的联赛（含所有国际赛）自动跳过；国际赛场次的 `⚑国际赛` 标记仅供检索视角提示（征召/大名单），无模型锚。
