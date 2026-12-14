# 内置模型来源与说明（vendor）

本目录是 [Luis-ntonio/Match_Prediction](https://github.com/Luis-ntonio/Match_Prediction) 的**推理子集快照**（上游许可证 CC0 1.0，见 LICENSE），随技能包分发，使技能无需外部模型目录即可运行。打包时间：2026-12-14。

## 内容

- `src/` — 推理所需的上游代码：`predict.py`（特征构建 + 模型加载）、`features.py`（Elo / 在线泊松评级 / 锦标层级）、`train_xgboost.py`（仅取 `FEATURE_COLS`）、`seed_ensemble.py`
- `models/` — 上游训练并随仓库分发的模型：校准 1X2 分类器（`xgb_1x2_calibrated.joblib`）、编码器、主/客期望进球回归器
- `data/processed/results_clean.parquet` — 赛果数据（martj42 数据集 2002+，已刷新至 **2026-11-17**，由技能方运行上游 `data_cleaning.py` 生成）
- `data/processed/mcmc_ratings.parquet` — **空占位**：上游的 MCMC 评级文件未随仓库分发（gitignore），缺失时桥接自动进入**降级模式**（MCMC 特征取默认值，模型质量下降，输出全程显式标注）。升级完整模式需本地训练一次（见技能 references/model-guide.md 可选章节）

## 数据刷新

parquet 是打包时点的快照：**赛果截止早于业务日超过 60 天后，calc 会拒收全部模型锚证据**。刷新方式见技能 `references/model-guide.md` 第二节（下载上游最新 results.csv → 重跑 data_cleaning.py → 替换本目录的 `results_clean.parquet`，分钟级、无训练）。

## 与上游的差异

仅裁剪（去掉了训练脚本、赛果 CSV、报告等推理非必需文件）与数据刷新，未改任何上游代码逻辑；上游原始版本以 GitHub 仓库为准。
