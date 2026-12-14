import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/sporttery_2c1.mjs', import.meta.url));
const teamsMap = fileURLToPath(new URL('../scripts/model/teams_zh2en.json', import.meta.url));
const leaguesMap = fileURLToPath(new URL('../scripts/model/leagues_zh2en.json', import.meta.url));
const bridge = fileURLToPath(new URL('../scripts/model/intl_bridge.py', import.meta.url));
const beijing = (offset = 0) => new Date(Date.now() + 8 * 3600000 + offset).toISOString();

// 合成模型锚报告 + 单国际赛场次，验证 calc 侧的 model:// 校验与保守上限。
// 不依赖本机模型环境（bridge 的真实链路由 model 子命令手工/e2e 验证）。
function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'sporttery-model-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);
  const kickoff = beijing(6 * 3600000);
  const match = {
    matchId: '1', matchNumStr: '测试001', matchDate: kickoff.slice(0, 10), matchTime: kickoff.slice(11, 19),
    league: '国际赛', intl: true, home: '日本', away: '巴西',
    had: { h: 2.05, d: 3.3, a: 2.98, single: 1, bettingAllup: 1, selling: null },
    hhad: { h: 3.9, d: 3.55, a: 1.78, goalLine: -1, single: 0, bettingAllup: 1, selling: null },
    history: null, screen: { skip: false },
  };
  const data = { fetchedAt: beijing(), businessDate: date, mode: 'daily-required', matches: [match] };
  writeFileSync(join(root, 'data.json'), JSON.stringify(data));
  const line = (name = 'model-report.json') =>
    `[数据] ${date} 模型锚(降级·无MCMC)：日本 vs 巴西 模型胜平负 45.4/29.8/24.7% vs 市场公允 43.3/26.9/29.8%，最大分歧 +4.7pp；期望进球 1.94-0.98，参考 主赢2+ 35.7%/恰赢1 24.1%；让球-1模型覆盖 胜35.7%/平24.1%/负40.2% model://${name}#测试001`;
  const report = (overrides = {}, name = 'model-report.json') => ({
    generatedAt: beijing(), businessDate: date, ratingsMode: 'degraded-no-mcmc', degraded: true,
    datasetCutoff: date, stalenessDays: 3, evidenceValid: true, stalenessLimitDays: 60, divergencePp: 8,
    matches: {
      测试001: {
        matchNumStr: '测试001', home: '日本', away: '巴西', tournament: 'Friendly', neutral: false, goalLine: -1,
        pModel: { h: 0.454, d: 0.298, a: 0.247 }, pMkt: { h: 0.4331, d: 0.2691, a: 0.2982 },
        divergence: { byDir: { h: 2.1, d: 2.9, a: -5.1 }, maxAbs: 5.1 }, divergent: false,
        expGoals: { home: 1.94, away: 0.98 },
        marginRefs: { pHomeWin2Plus: 0.357, pHomeWinExactly1: 0.241, pHomeNoLose: 0.752, pAwayNoLose: 0.646 },
        hhadGrid: { homeCover: 0.357, push: 0.241, awayCover: 0.402 },
        confidence: 'ok', notes: [], evidenceText: line(name),
      },
    },
    unmapped: [], errors: [], ...overrides,
  });
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
    return { result, out: (result.stdout ?? '') + (result.stderr ?? '') };
  };
  run('lessons', '--compact');
  writeFileSync(join(root, 'model-report.json'), JSON.stringify(report()));
  const urlEv = `[官方] ${date} 隔离测试中的合成退队公告 https://example.com/squad`;
  const calc = (picks, ...args) => {
    write('picks.json', { bankroll: 4000, legs: 2, picks });
    const { result, out } = run('calc', '--data', 'data.json', '--picks', 'picks.json', '--bankroll', '4000',
      '--devig', 'proportional', '--pred-out', 'pred.json', ...args);
    let prediction = null;
    try { prediction = JSON.parse(readFileSync(join(root, 'pred.json'), 'utf8')); } catch {}
    return { result, out, prediction };
  };
  return { root, date, run, calc, write, line, report, urlEv };
}

test('映射表与桥接脚本随技能存在且结构完整', () => {
  const tm = JSON.parse(readFileSync(teamsMap, 'utf8'));
  const keys = Object.keys(tm).filter((k) => !k.startsWith('_'));
  assert.ok(keys.length >= 150, '队名映射过少');
  assert.ok(keys.every((k) => typeof tm[k] === 'string' && tm[k].trim()));
  assert.equal(tm['日本'], 'Japan');
  assert.equal(tm['中国'], 'China');
  const lg = JSON.parse(readFileSync(leaguesMap, 'utf8'));
  const leagueKeys = Object.keys(lg).filter((k) => !k.startsWith('_'));
  assert.ok(leagueKeys.includes('国际赛') && leagueKeys.includes('世界杯'));
  for (const [k, v] of Object.entries(lg)) {
    if (k.startsWith('_')) continue;
    assert.equal(typeof v.tournament, 'string', `${k} 缺 tournament`);
    assert.equal(typeof v.neutralDefault, 'boolean', `${k} 缺 neutralDefault`);
  }
  assert.ok(existsSync(bridge), '缺少 intl_bridge.py');
});

test('内置模型快照（vendor）文件齐全，可作 resolveModelDir 兜底', () => {
  const vendor = fileURLToPath(new URL('../scripts/model/vendor/', import.meta.url));
  const required = [
    'src/predict.py', 'src/features.py', 'src/train_xgboost.py', 'src/seed_ensemble.py',
    'models/xgb_1x2_calibrated.joblib', 'models/encoders.joblib', 'models/xgb_home_goals.json', 'models/xgb_away_goals.json',
    'data/processed/results_clean.parquet', 'data/processed/mcmc_ratings.parquet',
    'LICENSE', 'UPSTREAM.md',
  ];
  for (const rel of required) assert.ok(existsSync(join(vendor, rel)), `vendor 缺少 ${rel}`);
  const joblib = statSync(join(vendor, 'models/xgb_1x2_calibrated.joblib'));
  assert.ok(joblib.size > 10 * 1024 * 1024, '校准模型文件异常（<10MB）');
  assert.ok(statSync(join(vendor, 'data/processed/results_clean.parquet')).size > 100 * 1024, '赛果 parquet 异常（<100KB）');
});

test('URL 证据主项 + 模型锚印证：合格并写入快照 modelAnchor', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const { result, out, prediction } = calc(
    [{ matchNumStr: '测试001', pool: 'had', pick: 'h', dev: 15, evidence: [urlEv, line()], reason: '合成证据' }],
    '--mode', 'strict', '--model', 'model-report.json'
  );
  assert.equal(result.status, 0, out);
  assert.match(out, /模型锚：model-report\.json（降级·无MCMC/);
  assert.match(out, /   模型锚：模型胜平负 45\.4\/29\.8\/24\.7%/);
  const cand = prediction.candidates.find((c) => c.matchNumStr === '测试001' && c.status === '合格');
  assert.ok(cand.modelAnchor);
  assert.equal(cand.modelAnchor.degraded, true);
  assert.equal(cand.modelAnchor.divergenceMaxAbs, 5.1);
  assert.deepEqual(cand.modelAnchor.hhadGrid, { homeCover: 0.357, push: 0.241, awayCover: 0.402 });
});

test('保守红线：纯模型锚 dev>4pp 且无 URL 证据 → 拒收', (context) => {
  const { calc, line } = fixture(context);
  const { result, out } = calc([{ matchNumStr: '测试001', pool: 'had', pick: 'h', dev: 8, evidence: [line()], reason: '仅模型锚' }],
    '--mode', 'strict', '--model', 'model-report.json');
  assert.equal(result.status, 0, out);
  assert.match(out, /超过模型锚单独支撑上限 \+4pp 且没有真实 URL 证据/);
});

test('每日模式纯模型锚候选不进 A/B/C，仅归档', (context) => {
  const { calc, line } = fixture(context);
  const { result, out } = calc([{ matchNumStr: '测试001', pool: 'had', pick: 'h', dev: 4, evidence: [line()], reason: '仅模型锚' }],
    '--mode', 'daily-required', '--model', 'model-report.json');
  assert.equal(result.status, 0, out);
  assert.match(out, /模型锚单独不构成每日模式可提交的盘外证据/);
});

test('字节级校验：改一个数字即拒收；无 --model、跨场次引用、低置信、数据过期同样拒收', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const base = [{ matchNumStr: '测试001', pool: 'had', pick: 'h', dev: 15, evidence: [urlEv], reason: '合成证据' }];
  const strict = ['--mode', 'strict'];

  const tampered = calc([{ ...base[0], evidence: [urlEv, line().replace('45.4', '45.5')] }], ...strict, '--model', 'model-report.json');
  assert.match(tampered.out, /逐字复制/);

  const noReport = calc([{ ...base[0], evidence: [urlEv, line()] }], ...strict);
  assert.match(noReport.out, /未加 --model/);

  const crossRef = calc([{ ...base[0], evidence: [urlEv, line('model-report.json').replace('#测试001', '#测试002')] }], ...strict, '--model', 'model-report.json');
  assert.match(crossRef.out, /场次编号 测试002 与本候选 测试001 不一致/);

  const wrongFile = calc([{ ...base[0], evidence: [urlEv, line('other-report.json')] }], ...strict, '--model', 'model-report.json');
  assert.match(wrongFile.out, /与 --model model-report\.json 不一致/);

  const lowConf = fixture(context);
  lowConf.write('report-low.json', lowConf.report({ matches: {
    测试001: { ...lowConf.report({}, 'report-low.json').matches['测试001'], confidence: 'low', notes: ['某队历史样本 <10 场'] },
  } }, 'report-low.json'));
  const low = lowConf.calc([{ ...base[0], evidence: [lowConf.urlEv, lowConf.line('report-low.json')] }], ...strict, '--model', 'report-low.json');
  assert.match(low.out, /低置信（某队历史样本 <10 场）→ 不得作为 evidence/);

  const stale = fixture(context);
  stale.write('report-stale.json', stale.report({ evidenceValid: false, stalenessDays: 75 }, 'report-stale.json'));
  const staleRun = stale.calc([{ ...base[0], evidence: [stale.urlEv, stale.line('report-stale.json')] }], ...strict, '--model', 'report-stale.json');
  assert.match(staleRun.out, /数据过期/);
});

test('同名双模型锚引用拒收', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const { out } = calc([{ matchNumStr: '测试001', pool: 'had', pick: 'h', dev: 15, evidence: [urlEv, line(), line()], reason: '合成证据' }],
    '--mode', 'strict', '--model', 'model-report.json');
  assert.match(out, /最多引用一条 model\:\/\/ 模型锚证据/);
});
