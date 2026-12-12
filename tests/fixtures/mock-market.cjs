const { appendFileSync, readFileSync } = require('node:fs');

globalThis.fetch = async (url) => {
  const request = new URL(url);
  const fixture = JSON.parse(readFileSync('market-fixture.json', 'utf8'));
  let value;
  if (request.pathname.endsWith('getMatchCalculatorV1.qry')) {
    appendFileSync('market-requests.txt', 'calculator\n');
    if (fixture.outage) throw Error('fixture upstream unavailable');
    value = fixture.malformed ? {} : { matchInfoList: [{ businessDate: fixture.date, subMatchList: fixture.matches }] };
  } else {
    throw Error('unexpected fixture request');
  }
  return new Response(JSON.stringify({ success: true, errorCode: '0', value }));
};
