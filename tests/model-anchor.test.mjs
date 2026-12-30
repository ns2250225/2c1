import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/sporttery_2c1.mjs', import.meta.url));
const modelDir = fileURLToPath(new URL('../scripts/', import.meta.url));
const clubsMap = join(modelDir, 'clubs_zh2en.json');
const leaguesMap = join(modelDir, 'leagues_zh2en.json');
const beijing = (offset = 0) => new Date(Date.now() + 8 * 3600000 + offset).toISOString();

// 合成模型锚报告（俱乐部泊松）+ 单场次，验证 calc 侧的 model:// 校验与保守上限。
// 桥接的真实链路由 offline 集成测试覆盖（纯标准库 Python，无需第三方依赖）。
function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'sporttery-model-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);
  const kickoff = beijing(6 * 3600000);
  const match = {
    matchId: '1', matchNumStr: '测试001', matchDate: kickoff.slice(0, 10), matchTime: kickoff.slice(11, 19),
    league: '英超', intl: false, home: '曼联', away: '利物浦',
    had: { h: 2.9, d: 3.4, a: 2.3, single: 1, bettingAllup: 1, selling: null },
    hhad: { h: 3.9, d: 3.6, a: 1.8, goalLine: -1, single: 0, bettingAllup: 1, selling: null },
    history: null, screen: { skip: false },
  };
  const data = { fetchedAt: beijing(), businessDate: date, mode: 'daily-required', matches: [match] };
  writeFileSync(join(root, 'data.json'), JSON.stringify(data));
  const line = (name = 'model-report.json') =>
    `[数据] ${date} 模型锚(泊松·俱乐部)：曼联 vs 利物浦 模型胜平负 34.9/25.1/40.0% vs 市场公允 33.1/27.0/39.9%，最大分歧 +1.8pp；λ 主 1.19-客 1.40（含状态），参考 主赢2+ 17.2%/恰赢1 17.9%/比分TOP3 1-1/1-2/0-1；让球-1模型覆盖 胜35.1%/平25.1%/负39.8% model://${name}#测试001`;
  const report = (overrides = {}, name = 'model-report.json') => ({
    generatedAt: beijing(), businessDate: date, divergencePp: 8,
    kinds: ['poisson-club'],
    dataSources: { baseSource: '内置快照(20260816)', xgSource: '内置快照(20260914)', xgDataDate: '2026-09-14',
      attribution: '内置快照：引自 MattCheng23/football-analysis 01_当前模型（内容保留所有权利，按引用方式内置并署名，禁止商业使用与再分发）；λ公式与参数改编自其 MIT 代码 poisson_predict.py V10.36' },
    matches: {
      测试001: {
        matchNumStr: '测试001', kind: 'poisson-club', home: '曼联', away: '利物浦', league: '英超',
        goalLine: -1,
        pModel: { h: 0.349, d: 0.251, a: 0.4 }, pMkt: { h: 0.331, d: 0.27, a: 0.399 },
        divergence: { byDir: { h: 1.8, d: -1.9, a: 0.1 }, maxAbs: 1.9 }, divergent: false,
        expGoals: { home: 1.19, away: 1.4 },
        marginRefs: { pHomeWin2Plus: 0.172, pHomeWinExactly1: 0.179, pHomeNoLose: 0.6, pAwayNoLose: 0.651 },
        hhadGrid: { homeCover: 0.351, push: 0.251, awayCover: 0.398 },
        confidence: 'ok', notes: [],
        evidenceText: line(name),
      },
    },
    skipped: [], errors: [], ...overrides,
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
  const cm = JSON.parse(readFileSync(clubsMap, 'utf8'));
  const ckeys = Object.keys(cm).filter((k) => !k.startsWith('_'));
  assert.ok(ckeys.length >= 200, '俱乐部映射过少');
  assert.ok(ckeys.every((k) => typeof cm[k] === 'string' && cm[k].trim()));
  assert.equal(cm['曼联'], 'Manchester United');
  assert.equal(cm['利物浦'], 'Liverpool');
  assert.equal(cm['布伦特'], 'Brentford', '竞彩官方简称别名');
  assert.equal(cm['诺丁汉'], 'Nottingham Forest', '竞彩官方简称别名');
  assert.equal(cm['伊普斯'], 'Ipswich Town', '竞彩官方简称别名');
  assert.equal(cm['埃斯托里'], 'Estoril', '竞彩官方简称别名');
  assert.equal(cm['伯明翰'], 'Birmingham City', '英冠映射（v1.22.0 实时采集新增）');
  assert.equal(cm['迈阿密国际'], 'Inter Miami CF', '美职联映射（v1.22.0 实时采集新增）');
  const lg = JSON.parse(readFileSync(leaguesMap, 'utf8'));
  const leagueKeys = Object.keys(lg).filter((k) => !k.startsWith('_'));
  assert.ok(leagueKeys.includes('英超') && leagueKeys.includes('世界杯') === false, 'intl 模型配置应已移除');
  for (const [k, v] of Object.entries(lg)) {
    if (k.startsWith('_')) continue;
    assert.equal(v.kind, 'club', `${k} 应为 club 配置`);
    assert.equal(typeof v.base, 'string', `${k} 缺 base 基准键`);
    if (v.fotmob) {
      assert.equal(typeof v.fotmob.id, 'number', `${k} fotmob.id 应为数字`);
      assert.equal(typeof v.fotmob.slug, 'string', `${k} fotmob.slug 应为字符串`);
      assert.ok(v.fotmob.slug.length > 0, `${k} fotmob.slug 为空`);
    }
  }
  for (const k of ['英超', '意甲', '德甲', '法甲', '英冠', '美职联', '芬超', '欧冠']) {
    assert.ok(lg[k]?.fotmob?.id, `${k} 缺 fotmob 实时采集通道`);
  }
  assert.equal(lg['德甲'].fotmob.id, 54, '德甲 id（2026-12-14 实测：35 已失效）');
  assert.equal(lg['意甲'].fotmob.id, 55, '意甲 id（2026-12-14 实测：91 已失效）');
  assert.ok(Array.isArray(lg._intlNames) && lg._intlNames.includes('国际赛'), '⚑国际赛标记名单缺失');
  assert.ok(existsSync(join(modelDir, 'club_poisson.py')), '缺少 club_poisson.py');
  assert.ok(existsSync(join(modelDir, 'model_bridge.py')), '缺少 model_bridge.py');
  assert.ok(existsSync(join(modelDir, 'fotmob_collect.py')), '缺少 fotmob_collect.py（实时状态采集模块）');
  assert.ok(!existsSync(join(modelDir, 'vendor')), 'vendor（国际赛 ML 模型）应已移除');
});

test('多通道采集配置与别名表（v1.23.0）：每联赛至少一通道，别名值必须存在于俱乐部映射', () => {
  const lg = JSON.parse(readFileSync(leaguesMap, 'utf8'));
  const cm = JSON.parse(readFileSync(clubsMap, 'utf8'));
  const fotmobNames = new Set(Object.values(cm).filter((v) => typeof v === 'string'));
  assert.ok(existsSync(join(modelDir, 'results_collect.py')), '缺少 results_collect.py（多通道回退链采集模块）');
  const aliasesPath = join(modelDir, 'team_aliases.json');
  assert.ok(existsSync(aliasesPath), '缺少 team_aliases.json（fd/fxdl 队名别名表）');
  const al = JSON.parse(readFileSync(aliasesPath, 'utf8'));
  for (const [k, v] of Object.entries(lg)) {
    if (k.startsWith('_')) continue;
    const chans = ['fd', 'fxdl', 'fotmob'].filter((c) => v[c]);
    const channelLess = ['欧冠资格赛', '欧罗巴资格赛']; // 无通道恒为纯基准（SKILL.md 口径）
    assert.ok(chans.length > 0 || channelLess.includes(k), `${k} 缺任何采集通道（fd/fxdl/fotmob）`);
    if (v.fd) {
      assert.equal(typeof v.fd.code, 'string', `${k} fd.code 应为字符串`);
      assert.ok(['main', 'extra'].includes(v.fd.kind ?? 'main'), `${k} fd.kind 非法`);
      assert.ok(!['韩K联', '韩职'].includes(k), `${k} 不得配置 fd 通道（fd 的 KOR.csv 实为挪威数据，2026-12-18 实测）`);
    }
    if (v.fxdl) assert.equal(typeof v.fxdl.slug, 'string', `${k} fxdl.slug 应为字符串`);
    if (v.fotmob) assert.equal(typeof v.fotmob.id, 'number', `${k} fotmob.id 应为数字`);
  }
  // 别名完整性：目标必须是俱乐部映射里的 FotMob 名；键集合必须与联赛通道配置一致
  for (const [chan, key] of [['fd', 'code'], ['fxdl', 'slug']]) {
    for (const [code, tbl] of Object.entries(al[chan] || {})) {
      assert.ok(Object.values(lg).some((v) => typeof v === 'object' && v?.[chan]?.[key] === code),
        `${chan} 别名表存在未配置的联赛 ${code}`);
      for (const [src, dst] of Object.entries(tbl || {})) {
        assert.ok(fotmobNames.has(dst), `${chan}:${code} 别名 ${src}→${dst} 目标不在俱乐部映射表`);
        assert.notEqual(src, dst, `${chan}:${code} 别名 ${src} 与目标相同（无需别名）`);
      }
    }
  }
  assert.ok(Object.keys(al.fd?.E0 || {}).includes('Man City'), '英超 fd 别名应含 Man City');
  assert.equal(al.fd?.E0?.['Man City'], 'Manchester City');
  assert.equal(al.fxdl?.['champions-league']?.Paris, 'Paris Saint-Germain', '欧冠 fxdl 别名 Paris 须消歧到 PSG');
  assert.equal(al.fd?.USA?.['New York Red Bulls'], 'Red Bull New York');
});

test('URL 证据主项 + 模型锚印证：合格并写入快照 modelAnchor', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const { result, out, prediction } = calc(
    [{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 15, evidence: [urlEv, line()], reason: '合成证据' }],
    '--mode', 'strict', '--model', 'model-report.json'
  );
  assert.equal(result.status, 0, out);
  assert.match(out, /模型锚（俱乐部泊松）：model-report\.json/);
  assert.match(out, /   模型锚〔泊松〕：模型胜平负 34\.9\/25\.1\/40\.0%/);
  const cand = prediction.candidates.find((c) => c.matchNumStr === '测试001' && c.status === '合格');
  assert.ok(cand.modelAnchor);
  assert.equal(cand.modelAnchor.kind, 'poisson-club');
  assert.equal(cand.modelAnchor.divergenceMaxAbs, 1.9);
  assert.deepEqual(cand.modelAnchor.hhadGrid, { homeCover: 0.351, push: 0.251, awayCover: 0.398 });
});

test('保守红线：纯模型锚 dev>4pp 且无 URL 证据 → 拒收', (context) => {
  const { calc, line } = fixture(context);
  const { result, out } = calc([{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 8, evidence: [line()], reason: '仅模型锚' }],
    '--mode', 'strict', '--model', 'model-report.json');
  assert.equal(result.status, 0, out);
  assert.match(out, /超过模型锚单独支撑上限 \+4pp 且没有真实 URL 证据/);
});

test('低置信锚（纯基准/近似参数）calc 拒收为 evidence；每日模式纯模型锚候选只归档', (context) => {
  const { report, urlEv } = fixture(context);
  const lowFixture = fixture(context);
  const baseEntry = report().matches['测试001'];
  const lowLine = baseEntry.evidenceText.replace('（含状态）', '（纯基准）').replace('model-report.json', 'low-report.json');
  lowFixture.write('low-report.json', lowFixture.report({
    dataSources: { ...report().dataSources, baseSource: '内置近似参数' },
    matches: { 测试001: { ...baseEntry, confidence: 'low',
      notes: ['联赛「英超」无攻防基准 JSON → 使用内置近似参数（准确性较低）'],
      evidenceText: lowLine } },
  }, 'low-report.json'));
  const { result, out } = lowFixture.calc(
    [{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 3, evidence: [urlEv, lowLine], reason: '仅模型锚' }],
    '--mode', 'strict', '--model', 'low-report.json'
  );
  assert.equal(result.status, 0, out);
  assert.match(out, /低置信（.*内置近似参数/);
  assert.match(out, /不得作为 evidence/);
  const daily = lowFixture.calc(
    [{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 3, evidence: [urlEv, lowLine], reason: '仅模型锚' }],
    '--mode', 'daily-required', '--model', 'low-report.json'
  );
  // 低置信门控先于每日门控触发：两种拒收信息都属正确行为
  assert.match(daily.out, /模型锚低置信|模型锚单独不构成每日模式/);
});

test('字节级校验：改一个数字即拒收；无 --model、跨场次引用同样拒收', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const base = [{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 15, evidence: [urlEv], reason: '合成证据' }];
  const strict = ['--mode', 'strict'];

  const tampered = calc([{ ...base[0], evidence: [urlEv, line().replace('34.9', '35.0')] }], ...strict, '--model', 'model-report.json');
  assert.match(tampered.out, /逐字复制/);

  const noReport = calc([{ ...base[0], evidence: [urlEv, line()] }], ...strict);
  assert.match(noReport.out, /未加 --model/);

  const crossRef = calc([{ ...base[0], evidence: [urlEv, line('model-report.json').replace('#测试001', '#测试002')] }], ...strict, '--model', 'model-report.json');
  assert.match(crossRef.out, /场次编号 测试002 与本候选 测试001 不一致/);

  const wrongFile = calc([{ ...base[0], evidence: [urlEv, line('other-report.json')] }], ...strict, '--model', 'model-report.json');
  assert.match(wrongFile.out, /与 --model model-report\.json 不一致/);
});

test('同名双模型锚引用拒收', (context) => {
  const { calc, line, urlEv } = fixture(context);
  const { out } = calc([{ matchNumStr: '测试001', pool: 'had', pick: 'a', dev: 15, evidence: [urlEv, line(), line()], reason: '合成证据' }],
    '--mode', 'strict', '--model', 'model-report.json');
  assert.match(out, /最多引用一条 model\:\/\/ 模型锚证据/);
});

test('俱乐部泊松锚（实时采集桥接·离线回放集成）：实时→ok｜快照回退→低置信｜纯基准→低置信', (context) => {
  const py = ['python', 'python3'].find((cmd) => {
    const p = spawnSync(cmd, ['-c', 'print("ok")'], { encoding: 'utf8', timeout: 15000 });
    return p.status === 0 && String(p.stdout).includes('ok');
  });
  if (!py) return context.skip('未找到 python/python3，跳过桥接集成测试');
  const bridge = join(modelDir, 'model_bridge.py');
  const root = mkdtempSync(join(tmpdir(), 'sporttery-club-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);
  // 三场比赛覆盖三条状态链路：
  //  测试001 英超 曼联 vs 利物浦 —— 回放数据含两队实时 form → 含状态·实时（ok）
  //  测试002 西甲 皇马 vs 巴萨 —— 回放标记联赛采集失败 → 回退内置xG快照 → 低置信
  //  测试003 英冠 伯明翰 vs 布莱克本 —— 回放无英冠数据且英冠无xG快照 → 纯基准（低置信）
  const req = {
    businessDate: date, divergencePp: 8,
    matches: [
      { matchNumStr: '测试001', home: '曼联', away: '利物浦', league: '英超', goalLine: -1, pMkt: { h: 0.331, d: 0.27, a: 0.399 } },
      { matchNumStr: '测试002', home: '皇家马德里', away: '巴塞罗那', league: '西甲', goalLine: -1, pMkt: { h: 0.45, d: 0.26, a: 0.29 } },
      { matchNumStr: '测试003', home: '伯明翰', away: '布莱克本', league: '英冠', goalLine: -1, pMkt: { h: 0.41, d: 0.28, a: 0.31 } },
    ],
  };
  // 合成回放文件（格式 = results_collect.collect() 输出，键为竞彩联赛名，兼容旧 fotmob_collect 格式）
  const formFile = join(root, 'collected.json');
  writeFileSync(formFile, JSON.stringify({
    英超: {
      fetchedAt: `${date} 12:00`, id: 47, slug: 'premier-league',
      teams: {
        'Manchester United': { id: 1, home: { gf: 1.6, ga: 0.8, n: 5 }, away: { gf: 1.2, ga: 1.0, n: 5 } },
        'Liverpool': { id: 2, home: { gf: 1.8, ga: 0.9, n: 5 }, away: { gf: 1.4, ga: 1.1, n: 5 } },
      },
      leagueAvg: { hg: 1.5, ag: 1.3, nFinished: 149 }, matchesUsed: 149,
    },
    西甲: { error: 'RuntimeError: 抓取失败（2 次）：模拟离线失败' },
  }));
  const res = spawnSync(py, ['-I', bridge, '--out', 'sporttery-model-test.json', '--form-file', formFile],
    { input: JSON.stringify(req), cwd: root, encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, (res.stderr || '') + (res.stdout || '').slice(0, 300));
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.kinds, ['poisson-club']);
  assert.equal(report.dataSources.statusMode, 'form-file');
  const lc = report.dataSources.liveCollection;
  assert.ok(/MattCheng23\/football-analysis/.test(report.dataSources.attribution), '署名必须在报告里');
  assert.ok(lc && lc.requested >= 3 && /方案A/.test(lc.channel), 'liveCollection 溯源块缺失');

  // ① 英超：回放 form 双侧齐全 → 含状态·实时（confidence ok，唯一可作 evidence 的口径）
  const club = report.matches['测试001'];
  assert.equal(club.kind, 'poisson-club');
  assert.ok(Math.abs(club.pModel.h + club.pModel.d + club.pModel.a - 1) < 1e-6, '泊松 1X2 概率和应为 1');
  assert.ok(club.lambda.home > 0.3 && club.lambda.home < 4.5 && club.lambda.away > 0.3 && club.lambda.away < 4.5);
  assert.equal(club.lambda.status, '含状态·实时');
  assert.equal(club.lambda.baseSrc, '基准快照');
  assert.equal(club.confidence, 'ok');
  assert.equal(club.form.source, 'live');
  assert.equal(club.form.home.teamEn, 'Manchester United');
  assert.match(club.evidenceText, /模型锚\(泊松·俱乐部\)/);
  assert.match(club.evidenceText, /（含状态·实时）/);
  assert.match(club.evidenceText, /model:\/\/sporttery-model-test\.json#测试001/);
  assert.ok(club.hhadGrid && club.hhadGrid.homeCover + club.hhadGrid.push + club.hhadGrid.awayCover > 0.99,
    '让球线覆盖概率应覆盖全部结果');
  // v1.27.0：有界 Dixon-Coles ρ——输出含 value/clamp/components 且在限幅内，证据行带 ρ 值
  assert.ok(club.rho && Number.isFinite(club.rho.value), 'rho 字段缺失');
  assert.ok(club.rho.value >= -0.18 && club.rho.value <= 0.035, 'rho 超出限幅 [−0.18, +0.035]');
  assert.equal(club.rho.components.base, -0.08);
  assert.equal(club.rho.components.final, club.rho.value);
  assert.deepEqual(club.rho.clamp, [-0.18, 0.035]);
  assert.match(club.evidenceText, /DC ρ [+-]\d+\.\d{3}/);

  // ② 西甲：采集失败 → 回退内置xG快照（数据过期 → 低置信，绝不冒充实时）
  const fb = report.matches['测试002'];
  assert.equal(fb.lambda.status, '含状态·快照回退(2026-09-14)');
  assert.equal(fb.form.source, 'snapshot');
  assert.equal(fb.confidence, 'low');
  assert.match(fb.evidenceText, /（含状态·快照回退\(2026-09-14\)）/);
  assert.ok(fb.notes.some((n) => /实时采集未命中/.test(n)), '回退原因必须写入 notes');

  // ③ 英冠：无回放数据且无xG快照 → 纯基准（低置信）
  const champ = report.matches['测试003'];
  assert.equal(champ.lambda.status, '纯基准');
  assert.equal(champ.confidence, 'low');
  assert.equal(champ.form, null);
  assert.match(champ.evidenceText, /（纯基准）/);

  const ss = report.dataSources.statusSummary;
  assert.deepEqual({ live: ss.live, snapshotFallback: ss.snapshotFallback, baselineOnly: ss.baselineOnly },
    { live: 1, snapshotFallback: 1, baselineOnly: 1 }, 'statusSummary 应逐场计数');
});

test('队名简称解析（v1.26.1）：官方简称、唯一前缀、歧义拒绝与 xG 回退共用', (context) => {
  const py = ['python', 'python3'].find((cmd) => {
    const p = spawnSync(cmd, ['-c', 'print("ok")'], { encoding: 'utf8', timeout: 15000 });
    return p.status === 0 && String(p.stdout).includes('ok');
  });
  if (!py) return context.skip('未找到 python/python3，跳过简称解析集成测试');
  const bridge = join(modelDir, 'model_bridge.py');
  const root = mkdtempSync(join(tmpdir(), 'sporttery-club-alias-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);

  // ① 直接调用解析器：官方显式别名、未显式收录简称的唯一前缀、歧义/过短拒绝
  const probeCode = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(modelDir)})`,
    'import model_bridge',
    'cm = model_bridge.load_json_map(model_bridge.CLUBS_MAP_FILE)',
    "names = ['布伦特', '诺丁汉', '伊普斯', '埃斯托里', '富勒', '皇家', '曼']",
    'print(json.dumps({n: model_bridge.resolve_club_name(cm, n) for n in names}, ensure_ascii=False))',
  ].join('\n');
  const probeRes = spawnSync(py, ['-I', '-c', probeCode], { encoding: 'utf8', timeout: 30000 });
  assert.equal(probeRes.status, 0, (probeRes.stderr || '') + (probeRes.stdout || ''));
  const probe = JSON.parse(probeRes.stdout);
  assert.equal(probe['布伦特'][0], 'Brentford');
  assert.equal(probe['诺丁汉'][0], 'Nottingham Forest');
  assert.equal(probe['伊普斯'][0], 'Ipswich Town');
  assert.equal(probe['埃斯托里'][0], 'Estoril');
  assert.equal(probe['富勒'][0], 'Fulham', '未显式收录的简称应由唯一前缀解析');
  assert.match(probe['富勒'][1], /唯一前缀/);
  assert.equal(probe['皇家'][0], null, '多个不同英文目标的简称必须拒绝');
  assert.match(probe['皇家'][1], /歧义/);
  assert.equal(probe['曼'][0], null);
  assert.match(probe['曼'][1], /过短/);

  // ② 桥接离线回放：官方简称实时命中；唯一前缀简称实时命中；葡超采集失败时简称走 xG 快照
  const formFile = join(root, 'collected.json');
  const formSide = { gf: 1.4, ga: 1.1, n: 5 };
  const liveTeam = { home: formSide, away: formSide };
  writeFileSync(formFile, JSON.stringify({
    英超: {
      fetchedAt: `${date} 12:00`, id: 47, slug: 'premier-league',
      teams: {
        'Brentford': liveTeam, 'Nottingham Forest': liveTeam,
        'Ipswich Town': liveTeam, 'Fulham': liveTeam,
      },
      leagueAvg: { hg: 1.5, ag: 1.3, nFinished: 170 },
    },
    葡超: { error: 'RuntimeError: 抓取失败（模拟离线回退）' },
  }));
  const req = {
    businessDate: date, divergencePp: 8,
    matches: [
      { matchNumStr: '简称001', home: '布伦特', away: '诺丁汉', league: '英超', goalLine: -1,
        pMkt: { h: 0.4, d: 0.28, a: 0.32 } },
      { matchNumStr: '简称002', home: '伊普斯', away: '富勒', league: '英超', goalLine: -1,
        pMkt: { h: 0.4, d: 0.28, a: 0.32 } },
      { matchNumStr: '简称003', home: '埃斯托', away: '阿尔维卡', league: '葡超', goalLine: 1,
        pMkt: { h: 0.34, d: 0.28, a: 0.38 } },
    ],
  };
  const res = spawnSync(py, ['-I', bridge, '--out', 'sporttery-model-alias.json', '--form-file', formFile],
    { input: JSON.stringify(req), cwd: root, encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, (res.stderr || '') + (res.stdout || '').slice(0, 300));
  const report = JSON.parse(res.stdout);
  const live1 = report.matches['简称001'];
  assert.equal(live1.confidence, 'ok');
  assert.equal(live1.form.source, 'live');
  assert.equal(live1.form.home.teamEn, 'Brentford');
  assert.equal(live1.form.away.teamEn, 'Nottingham Forest');
  const live2 = report.matches['简称002'];
  assert.equal(live2.confidence, 'ok');
  assert.equal(live2.form.source, 'live');
  assert.equal(live2.form.home.teamEn, 'Ipswich Town');
  assert.equal(live2.form.away.teamEn, 'Fulham', '唯一前缀简称应命中实时状态');
  const snap = report.matches['简称003'];
  assert.equal(snap.confidence, 'low');
  assert.equal(snap.form.source, 'snapshot', '采集失败时简称也应命中 xG 快照回退');
  assert.equal(snap.form.home.teamEn, 'Estoril');
  assert.equal(snap.form.away.teamEn, 'Alverca');
  assert.equal(snap.lambda.status, '含状态·快照回退(2026-09-14)');
  const ss = report.dataSources.statusSummary;
  assert.deepEqual({ live: ss.live, snapshotFallback: ss.snapshotFallback, baselineOnly: ss.baselineOnly },
    { live: 2, snapshotFallback: 1, baselineOnly: 0 });
  assert.match(res.stderr, /队名简称解析：埃斯托 → Estoril（唯一前缀/);
});

test('Dixon-Coles ρ（v1.27.0）：总球线/总λ/平局公允浮动方向正确，DC 网格低比分上移', (context) => {
  const py = ['python', 'python3'].find((cmd) => {
    const p = spawnSync(cmd, ['-c', 'print("ok")'], { encoding: 'utf8', timeout: 15000 });
    return p.status === 0 && String(p.stdout).includes('ok');
  });
  if (!py) return context.skip('未找到 python/python3，跳过 ρ 集成测试');
  const probeCode = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(modelDir)})`,
    'import club_poisson as cp',
    // 低总球线(2.2)+低总λ(2.0) → −0.08−0.030−0.018 = −0.128；高总球线+低平局公允+深热门 → 抬升
    "low = cp.estimate_rho(1.0, 1.0, {'ou': 2.2}, {'h': 0.4, 'd': 0.3, 'a': 0.3})",
    "high = cp.estimate_rho(2.3, 2.3, {'ou': 3.3}, {'h': 0.75, 'd': 0.12, 'a': 0.13})",
    'grid0 = cp.score_grid(1.3, 1.0, rho=0.0)',
    'gridDC = cp.score_grid(1.3, 1.0, rho=-0.15)',
    "print(json.dumps({'low': low[0], 'high': high[0],",
    " 'p00indep': grid0[1]['0-0'], 'p00dc': gridDC[1]['0-0'],",
    " 'p11indep': grid0[1]['1-1'], 'p11dc': gridDC[1]['1-1'],",
    " 'drawindep': grid0[2]['d'], 'drawdc': gridDC[2]['d']}))",
  ].join('\n');
  const probeRes = spawnSync(py, ['-I', '-c', probeCode], { encoding: 'utf8', timeout: 30000 });
  assert.equal(probeRes.status, 0, (probeRes.stderr || '') + (probeRes.stdout || ''));
  const d = JSON.parse(probeRes.stdout);
  assert.equal(d.low, -0.128, '低总球线 + 低总λ 应叠加到 −0.128');
  assert.equal(d.high, -0.002, '高总球线 + 低平局公允 + 深热门 应基本抵消基线保护');
  assert.ok(d.p00dc > d.p00indep && d.p11dc > d.p11indep && d.drawdc > d.drawindep,
    'ρ<0 应抬升 0-0/1-1 与平局概率');
});

test('俱乐部泊松锚（真联网集成·可选）：单联赛实时采集 → 含状态·实时 ok', (context) => {
  const py = ['python', 'python3'].find((cmd) => {
    const p = spawnSync(cmd, ['-c', 'print("ok")'], { encoding: 'utf8', timeout: 15000 });
    return p.status === 0 && String(p.stdout).includes('ok');
  });
  if (!py) return context.skip('未找到 python/python3，跳过真联网集成测试');
  const bridge = join(modelDir, 'model_bridge.py');
  const root = mkdtempSync(join(tmpdir(), 'sporttery-club-live-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const date = beijing().slice(0, 10);
  const req = {
    businessDate: date, divergencePp: 8,
    matches: [
      { matchNumStr: '测试001', home: '曼联', away: '利物浦', league: '英超', goalLine: -1, pMkt: { h: 0.331, d: 0.27, a: 0.399 } },
    ],
  };
  const res = spawnSync(py, ['-I', bridge, '--out', 'sporttery-model-live.json'],
    { input: JSON.stringify(req), cwd: root, encoding: 'utf8', timeout: 120000 });
  if (res.status !== 0) return context.skip(`桥接退出码 ${res.status}（离线环境），跳过真联网集成`);
  let report;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    return context.skip('桥接输出解析失败（离线环境），跳过真联网集成');
  }
  const lc = report.dataSources.liveCollection ?? {};
  if (!lc.ok) return context.skip(`FotMob 采集失败（${(lc.failed ?? []).map((f) => f.error).join(';').slice(0, 120)}），跳过真联网集成`);
  const club = report.matches['测试001'];
  if (!club || club.lambda.status !== '含状态·实时') return context.skip('实时采集成功但两队状态未命中，跳过断言');
  assert.equal(club.confidence, 'ok');
  assert.equal(club.form.source, 'live');
  assert.ok(club.form.home.n >= 2 && club.form.home.n <= 5, '主场样本应在 2~5 场');
  assert.ok(club.form.home.gf > 0.1 && club.form.home.gf < 6, '场均进球应在合理范围');
  assert.match(club.evidenceText, /（含状态·实时）/);
});
