const { readFileSync } = require('node:fs');

globalThis.fetch = async (url) => {
  const request = new URL(url);
  const fixture = JSON.parse(readFileSync('market-fixture.json', 'utf8'));
  let value;
  if (request.pathname.endsWith('getMatchCalculatorV1.qry')) {
    if (fixture.outage) throw Error('fixture upstream unavailable');
    value = fixture.malformed ? {} : { matchInfoList: [{ businessDate: fixture.date, subMatchList: fixture.matches }] };
  } else if (request.pathname.endsWith('getFixedBonusV1.qry')) {
    value = { oddsHistory: fixture.histories[request.searchParams.get('matchId')] };
  } else if (request.pathname.endsWith('getUniformMatchResultV1.qry')) {
    value = { pages: 1, matchResult: fixture.results ?? [] };
  } else {
    throw Error('unexpected fixture request');
  }
  return new Response(JSON.stringify({ success: true, errorCode: '0', value }));
};
