const { appendFileSync, readFileSync } = require('node:fs');

globalThis.fetch = async (url) => {
  const request = new URL(url);
  const fixture = JSON.parse(readFileSync('market-fixture.json', 'utf8'));
  let value;
  if (request.pathname.endsWith('getMatchCalculatorV1.qry')) {
    appendFileSync('market-requests.txt', 'calculator\n');
    if (fixture.outage) throw Error('fixture upstream unavailable');
    value = fixture.malformed ? {} : { matchInfoList: [{ businessDate: fixture.date, subMatchList: fixture.matches }] };
  } else if (request.pathname.endsWith('getUniformMatchResultV1.qry')) {
    // 聚合赛果接口：默认空（v1.27.0 逐场兜底测试走 getFixedBonusV1 的 sectionsNo999）
    appendFileSync('market-requests.txt', 'results\n');
    value = { pages: 1, matchResult: fixture.resultRows ?? [] };
  } else if (request.pathname.endsWith('getFixedBonusV1.qry')) {
    // 逐场赔率历史 / 终场比分兜底：fixture.history[matchId] = { isCancel, sectionsNo999, oddsHistory }
    appendFileSync('market-requests.txt', 'history\n');
    const id = request.searchParams.get('matchId') ?? '';
    const payload = (fixture.history ?? {})[id];
    if (!payload) throw Error(`no history for matchId ${id}`);
    value = payload;
  } else {
    throw Error('unexpected fixture request');
  }
  return new Response(JSON.stringify({ success: true, errorCode: '0', value }));
};
