# 国际赛模型锚 · 环境搭建与使用指南（Match_Prediction 桥接）

`model` 子命令对接 [Match_Prediction](https://github.com/Luis-ntonio/Match_Prediction)（国家队 1X2 概率 + 期望进球模型，数据集 martj42 男子国家队 A 级赛 2002 至今，CC0 许可）。**模型文件已随技能内置**（`scripts/model/vendor/`，v1.18.0 起），本指南覆盖一次性依赖安装、数据刷新、降级模式说明与已知局限。

**先读定位（重要）**：模型锚 = ① `★分歧` 深查指引 + ② 净胜球定量参考 + ③ 受限 `[数据]` 类证据（`model://` 引用，calc 字节级校验，**单独最多支撑 dev +4pp**，任何一票永远不可能只靠模型出票）。模型大概率不比市场准——上游 FINDINGS.md 自己承认"庄家收盘赔率是最强预测器"；它的真实增益由复盘 `calibrate` 的「模型锚分组」用赛果回答，长期跑输就收紧或停用。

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

## 三、降级模式（当前默认）与可选升级

**降级模式 = 无 MCMC 评级**。上游模型的完整版用 PyMC 训练逐赛季攻防评级（约 260MB 后验，上游 gitignore、未随仓库分发），训练一次 CPU 需 1–4 小时；vendor 内的 `mcmc_ratings.parquet` 是**空占位**，降级模式下 MCMC 特征全部取默认值，模型退化为 Elo + 近期状态 + 交锋 + 在线评级 + 锦标层级（上游消融：MCMC 评级承载了主要信号，Elo-only 基线准确率 ~0.596 / log loss ~0.895 vs 完整版 0.621 / 0.808）。

对技能的影响（已内置，不需要记）：

- `model` 输出与报告头部标注「降级(无MCMC·质量下降)」；规范证据行带 `模型锚(降级·无MCMC)` 标签；
- 保守红线不变：模型锚单独 ≤4pp，永不单独出票；
- **是否真有增益由数据回答**：复盘 calibrate 的「模型锚分组」跟踪含锚候选的命中/ROI 与「方向 Brier：模型 vs 市场公允 vs 采信」——模型持续劣于市场公允时收紧或停用，不要凭感觉保留。

**可选升级（默认不做，需要时再跑）**：若将来要完整版，在外部目录模式基础上补 `pip install pymc pytensor arviz h5netcdf`（Windows 需 mingw/g++ 工具链供 PyTensor 编译，推荐 conda `m2w64-toolchain`），然后按上游 README 顺序执行 `src/mcmc_model.py`（训练，1–4 小时）生成 `mcmc_ratings.parquet`。生成后桥接自动识别为完整模式（标签变为 `模型锚`），其余流程不变。注意：XGBoost 模型是按"带真实 MCMC 特征"训练的，特征分布变化对校准的影响同样交给 calibrate 分组检验。

---

## 四、已知局限（报告里如实对待）

1. **只覆盖国家队**：俱乐部赛事（联赛/欧冠/亚冠等）没有数据，`⚑国际赛` 白名单（`scripts/model/leagues_zh2en.json`）之外的联赛一律不进模型；青年队赛事（世青赛/U23/奥运会）数据集不含，**不要往映射表里加**。
2. **中立场近似**：决赛圈赛事（世界杯/欧洲杯/美洲杯/亚洲杯/非洲杯/金杯赛）默认按中立场（无主场优势）；**东道主的真实主场优势没有被修正**——模型锚只到 4pp，这个误差可接受，但解读东道主场次时要心里有数。
3. **净胜球参考是独立泊松近似**：未做 Dixon-Coles 修正，且期望进球回归 MAE ≈ 0.9 球——只作"净胜球边际"类证据的粗粒度定量锚，不改 12pp/16pp 封顶。
4. **队名映射失败绝不静默降级**：上游 predict 对未知队名会悄悄用 Elo 1500 默认值（垃圾预测）。桥接把映射不到的场次直接拒收并列在 `⛔` 行——竞彩若出现新译名，往 `scripts/model/teams_zh2en.json` 补一行（value 必须与数据集队名完全一致），不要绕过校验。
5. **模型特征不知道阵容**：数据集只有赛果，没有征召/伤停/首发——`★分歧` 的解释权永远在检索证据那边。
6. **内置快照会过期**：vendor 的赛果 parquet 冻结在打包时点，超 60 天即触发证据失效——按第二节刷新（替换 vendor 内 parquet 或切外部目录模式）。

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
