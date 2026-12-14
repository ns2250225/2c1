# 模型锚 · 环境搭建与使用指南（Match_Prediction × football-analysis）

`model` 子命令提供两类定量锚（同一份报告、同一套 `model://` 证据机制、同一个 +4pp 保守上限）：

| 锚 | 覆盖 | 模型 | 来源与许可 |
|---|---|---|---|
| **国际赛 ML 锚**（标记 ⚑国际赛） | 国家队 A 级赛 | [Match_Prediction](https://github.com/Luis-ntonio/Match_Prediction) 1X2 概率 + 期望进球（数据集 martj42 2002+，CC0） | 模型文件随技能内置（`scripts/model/vendor/`） |
| **俱乐部泊松锚**（白名单联赛） | 英超/西甲/意甲/德甲/法甲/荷甲/葡超/日职/韩K联/巴甲/挪超/瑞超（含状态）+ 英冠/美职联/芬超/欧冠/资格赛（纯基准） | λ = 联赛攻防基准 × 状态指数 × 主场系数 → 泊松网格（公式与参数改编自 [football-analysis](https://github.com/MattCheng23/football-analysis) **MIT 代码** `poisson_predict.py` V10.36，含署名） | 攻防基准/联赛xG基准 JSON 为其**内容材料（保留所有权利）**——技能只做**运行时引用 + 署名 + 本地缓存，不入库不分发** |

**先读定位（重要）**：模型锚 = ① `★分歧` 深查指引 + ② 净胜球/大小球定量参考 + ③ 受限 `[数据]` 类证据（`model://` 引用，calc 字节级校验，**单独最多支撑 dev +4pp**，任何一票永远不可能只靠模型出票）。两个上游都自述"庄家收盘赔率是最强预测器"——模型大概率不比市场准；真实增益由复盘 `calibrate` 的「模型锚分组」用赛果回答，长期跑输就收紧或停用。

---

## 一、一次性安装（约 10 分钟，无训练）

**模型本体不用找**——`scripts/model/vendor/` 内置了上游训练好的校准模型 + 编码器 + 期望进球回归器 + 赛果 parquet（来源、打包时点与刷新方式见 `vendor/UPSTREAM.md`）。唯一要装的是 Python 推理依赖：

```bash
cd <技能目录>/scripts/model/vendor
python -m venv .venv
.venv/Scripts/python.exe -m pip install pandas==3.0.3 numpy==2.4.6 scipy==1.18.0 scikit-learn==1.9.0 xgboost==3.3.0 pyarrow==24.0.0 joblib
# macOS/Linux 用 .venv/bin/python
```

> scikit-learn 建议固定 1.9.0：内置的校准模型 joblib 是用它序列化的，版本偏差可能导致加载失败。

装完自检：

```bash
node <skill目录>/scripts/sporttery_2c1.mjs model --doctor
```

全部 ✅ 即可。模型目录的解析顺序（`--model-dir` > 环境变量 `SPORTTERY_MODEL_DIR` > `scripts/model/model-path.local.json` > **内置 vendor**）——什么都不配置就用内置快照；想用更新鲜的数据或本地训练的评级，再按下方「外部目录」覆盖。

### 可选：外部目录模式（要新鲜数据 / 本地评级时）

```bash
git clone --depth 1 https://github.com/Luis-ntonio/Match_Prediction.git   # 直连失败换 gh-proxy.com 镜像前缀
cd Match_Prediction
python -m venv .venv && .venv/Scripts/python.exe -m pip install <同上依赖>
.venv/Scripts/python.exe src/data_cleaning.py   # 用仓库自带 results.csv 生成 parquet，分钟级
```

然后任选一种方式指向它：`model --model-dir <目录>` / 环境变量 `SPORTTERY_MODEL_DIR` / 在技能 `scripts/model/model-path.local.json` 写 `{"modelDir": "<目录>"}`（本地配置，不会打包）。外部模式的优势：results.csv 可随时刷新（见下节），vendor 内置快照则冻结在打包时点。

---

## 二、数据刷新（建议每 2–4 周 / 每个国际比赛日后）

模型的三类特征（Elo / 近期状态 / 在线攻防评级）都直接来自赛果数据——**数据越新模型越可用**。赛果截止早于业务日超过 60 天时，calc 直接拒收所有 `model://` 证据（`model --doctor` 会提前警告）。刷新流程（分钟级，无训练）：

```bash
# 外部目录模式：在 Match_Prediction 里
curl -L -o results.csv https://raw.githubusercontent.com/martj42/international_results/master/results.csv   # 直连失败换 gh-proxy.com 镜像前缀
.venv/Scripts/python.exe src/data_cleaning.py

# 内置 vendor 模式：把刷新后的两个 parquet 拷进 vendor（或直接在 vendor 里执行上述两步）
#   vendor/data/processed/results_clean.parquet
#   vendor/data/processed/mcmc_ratings.parquet
```

刷新后跑 `model --doctor` 确认截止日期变新。

---

## 二·五、俱乐部泊松锚：数据来源、时效收缩与置信规则

- **数据抓取**：首次运行时自动抓取上游两个 JSON（直连 → gh-proxy 镜像），缓存为工作目录的 `sporttery-league-base-cache.json` / `sporttery-xg-base-cache.json`（7 天内直接用缓存，抓取失败兜底最多 30 天）。需要代理时先 `set HTTPS_PROXY=http://127.0.0.1:17890` 再跑 model（urllib 自动识别）。全部失败 → 内置近似参数兜底（MIT，准确度较低，标注「内置近似参数」）。**缓存与上游 JSON 都不进技能仓库**（内容许可）。
- **状态指数与时效收缩**：xG 基准每队的主/客场场均进失球 ÷ 联赛基准 → 60% 吸收阻尼（`damp`，上游原式）→ λ。快照越旧状态权重越线性衰减：**≤30 天全额；30–120 天收缩（如 91 天快照 → ×0.32）；>120 天停用**。这是把技能的"λ 收缩"哲学应用到模型输入——过期状态是噪声不是边际。证据行会标注「含状态(时效收缩×f)」或「纯基准」。
- **置信规则（calc 强制）**：只有「攻防基准 JSON + 两队状态指数齐全」的泊松锚可作 evidence（≤4pp 保守上限照旧）；**纯基准 / 内置近似参数 / 队名映射缺失 → 低置信，calc 拒收为 evidence**，仍在 model 表完整展示供研究与大小球/净胜球结构参考。
- **队名映射**：`scripts/model/clubs_zh2en.json`（216 队全量 + 常用别名，英文名以 xG 快照键为准）。竞彩新译名/升降级新队 → 补一行；没映射的场次自动退化为纯基准锚并在说明行列出。**注意英冠/美职联/芬超/欧冠/资格赛没有 xG 快照，这些联赛的锚永远是纯基准（研究参考）**。
- **数据刷新**：上游仓库更新基准/快照 JSON（文件名带日期）后，改 `scripts/model/club_poisson.py` 顶部的 `LEAGUE_BASE_FILE` / `XG_FILE` / `XG_DATA_DATE` 三个常量即可切换新版本；删掉工作目录的两个缓存文件强制重抓。上游最后更新 2026-09-16——若长期不更新，俱乐部锚会随时间收缩到纯基准，属预期行为（诚实降级优于假装新鲜）。

---

## 三、降级模式（当前默认）与可选升级

**降级模式 = 无 MCMC 评级**。上游模型的完整版用 PyMC 训练逐赛季攻防评级（约 260MB 后验，上游 gitignore、未随仓库分发），训练一次 CPU 需 1–4 小时；vendor 内的 `mcmc_ratings.parquet` 是**空占位**，降级模式下 MCMC 特征全部取默认值，模型退化为 Elo + 近期状态 + 交锋 + 在线评级 + 锦标层级（上游消融：MCMC 评级承载了主要信号，Elo-only 基线准确率 ~0.596 / log loss ~0.895 vs 完整版 0.621 / 0.808）。

对技能的影响（已内置，不需要记）：

- `model` 输出与报告头部标注「降级(无MCMC·质量下降)」；规范证据行带 `模型锚(降级·无MCMC)` 标签；
- 保守红线不变：模型锚单独 ≤4pp，永不单独出票；
- **是否真有增益由数据回答**：复盘 calibrate 的「模型锚分组」跟踪含锚候选的命中/ROI 与「方向 Brier：模型 vs 市场公允 vs 采信」——模型持续劣于市场公允时收紧或停用，不要凭感觉保留。

**可选升级（默认不做，需要时再跑）**：若将来要完整版，在外部目录模式基础上补 `pip install pymc pytensor arviz h5netcdf`（Windows 需 mingw/g++ 工具链供 PyTensor 编译，推荐 conda `m2w64-toolchain`），然后按上游 README 顺序执行 `src/mcmc_model.py`（训练，1–4 小时）生成 `mcmc_ratings.parquet`。生成后桥接自动识别为完整模式（标签变为 `模型锚`），其余流程不变。注意：XGBoost 模型是按"带真实 MCMC 特征"训练的，特征分布变化对校准的影响同样交给 calibrate 分组检验。

---

## 四、已知局限（报告里如实对待）

1. **两类锚覆盖面**：ML 锚只覆盖国家队（俱乐部赛事没有数据）；泊松锚只覆盖白名单联赛（`leagues_zh2en.json` club 段），其余联赛自动跳过并在 ⛔ 行列出。青年队赛事（世青赛/U23/奥运会）两个数据集都不含，**不要往任何映射表里加**。
2. **中立场近似**：决赛圈赛事（世界杯/欧洲杯/美洲杯/亚洲杯/非洲杯/金杯赛）默认按中立场（无主场优势）；**东道主的真实主场优势没有被修正**——模型锚只到 4pp，这个误差可接受，但解读东道主场次时要心里有数。
3. **净胜球参考是独立泊松近似**：两类锚都没做 Dixon-Coles 修正，ML 期望进球回归 MAE ≈ 0.9 球，泊松锚无伤停/临场输入——只作"净胜球边际"类证据的粗粒度定量锚，不改 12pp/16pp 封顶。
4. **队名映射失败绝不静默降级**：上游 predict 对未知队名会悄悄用 Elo 1500 默认值（垃圾预测）；泊松锚对未知队名退化为纯基准并标注。桥接把映射问题显式列出——竞彩新译名往 `teams_zh2en.json`（国家队）/ `clubs_zh2en.json`（俱乐部）补一行，不要绕过校验。
5. **模型特征不知道阵容**：两个上游的数据都只有赛果/统计，没有征召/伤停/首发——`★分歧` 的解释权永远在检索证据那边。
6. **快照会过期**：vendor 赛果 parquet（ML 锚）冻结在打包时点，超 60 天触发证据失效——按第二节刷新；xG 快照（泊松锚）过期走时效收缩到纯基准——按二·五节换新版本常量。

---

## 五、命令速查

```text
model --data sporttery-matches-<日>.json [--out FILE] [--divergence-pp 8] [--model-dir DIR]
    跑国际赛模型锚：分歧表 + 净胜球参考 + 规范证据行，写 sporttery-model-<日>.json
model --doctor [--model-dir DIR]
    环境自检：模型目录 / venv / 推理依赖 / 赛果数据截止 / MCMC 评级模式
calc --model sporttery-model-<日>.json ...
    启用模型锚校验：model:// 逐字比对 + 新鲜度/置信度检查 + 保守上限 + 快照记录模型字段
calibrate --pred ... --results ...
    自动含「模型锚分组」：含锚 vs 其余候选的命中/ROI + 方向 Brier（模型 vs 市场公允 vs 采信）
```

无 ⚑国际赛 场次的日子不需要任何模型操作；依赖未装时 `model` 会明确报错，注明「模型锚不可用」即可继续正常流程。
