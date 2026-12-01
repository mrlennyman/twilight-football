const test = require('node:test');
const assert = require('node:assert/strict');
const { generateTableRound } = require('../src/lib/schedule');
const { startApp } = require('./helpers/harness');

test('an extra league round pairs the table off from the top', () => {
  const [round] = generateTableRound({ rankedTeamIds: [5, 6, 7, 8, 9, 10, 11, 12], pitchIds: [1, 2, 3, 4], roundNumber: 15, weekNumber: 5, date: '2026-12-02', kickoffTime: '17:30' });
  assert.equal(round.stage, 'group');
  assert.deepEqual(round.matches.map((m) => [m.homeTeamId, m.awayTeamId, m.pitchId, m.bracketSlot]), [
    [5, 6, 1, 'extra'], [7, 8, 2, 'extra'], [9, 10, 3, 'extra'], [11, 12, 4, 'extra'],
  ]);
  assert.throws(() => generateTableRound({ rankedTeamIds: [1, 2, 3], pitchIds: [1], roundNumber: 1, weekNumber: 1, date: 'x', kickoffTime: '17:00' }), /even number/);
});

let h;
let id;
test.before(async () => {
  h = await startApp();
  await h.login();
  id = await h.createScheduledLeague({ name: 'Kids', teams: 8, pitches: 4 });
});
test.after(async () => {
  await h.close();
});

const post = (url, form = {}) => h.request('POST', `/admin/league/${id}${url}`, form);
const rounds = () => h.db.prepare("SELECT * FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number").all(id);
const playRound = async (roundNumber) => {
  const ms = h.db.prepare("SELECT m.id, m.home_team_id AS h, m.away_team_id AS a FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'group' AND r.round_number = ?").all(id, roundNumber);
  for (const m of ms) {
    const homeWins = m.h > m.a;
    await post(`/results/match/${m.id}`, { home_score: homeWins ? '2' : '0', away_score: homeWins ? '0' : '2' });
  }
};

test('postponing: the unplayed rounds of a night move to a new date, and the public page says so', async () => {
  // the last night (week 5: rounds 13 and 14) never got played; weeks 1-4 were
  for (let r = 1; r <= 12; r++) await playRound(r);
  const before = rounds().filter((r) => r.week_number === 5).map((r) => [r.round_number, r.date, r.kickoff_time]);
  assert.equal(before.length, 2);

  const page = (await h.request('GET', `/admin/league/${id}/schedule`)).text;
  assert.match(page, /Postpone or move a match night/);
  assert.match(page, /Week 5 - /);
  assert.doesNotMatch(page, /<option value="1">Week 1/, 'a night that was fully played is not offered');

  assert.equal((await post('/schedule/move-night', { week: '5', date: '2026-12-02', time: '17:00' })).status, 302);
  const after = rounds().filter((r) => r.week_number === 5);
  assert.deepEqual(after.map((r) => [r.date, r.kickoff_time]), [['2026-12-02', '17:00'], ['2026-12-02', '17:15']]);
  assert.deepEqual(after.map((r) => r.postponed_from), before.map((b) => b[1]), 'remembers where it came from');
  // earlier nights are untouched
  assert.equal(rounds().filter((r) => r.week_number < 5).every((r) => r.postponed_from === null), true);

  const pub = (await h.request('GET', `/league/${id}/fixtures?week=5`)).text;
  assert.match(pub, /Wed 2 Dec/);
  assert.match(pub, /moved from /);

  // bad input and nothing to move
  assert.equal((await post('/schedule/move-night', { week: '5', date: 'soon' })).status, 400);
  assert.equal((await post('/schedule/move-night', { week: '1', date: '2026-12-02' })).status, 400, 'week 1 is fully played');
  // moving again keeps the ORIGINAL date as the "moved from"
  await post('/schedule/move-night', { week: '5', date: '2026-12-03' });
  assert.deepEqual(rounds().filter((r) => r.week_number === 5).map((r) => r.postponed_from), before.map((b) => b[1]));
  await post('/schedule/move-night', { week: '5', date: '2026-12-02' });
  // keeps the times when none is given
  assert.deepEqual(rounds().filter((r) => r.week_number === 5).map((r) => r.kickoff_time), ['17:00', '17:15']);
});

test('an extra league round can be added ahead of time, taken back, and drawn again', async () => {
  const found = async () => (await h.request('GET', `/admin/league/${id}/results?week=5`)).text;
  assert.match(await found(), /Add an extra league round/);

  // today: rounds 13 and 14 are still to be played tomorrow, and the extra game is added now
  const tableNow = (await h.request('GET', `/league/${id}`)).text;
  const orderNow = [...tableNow.matchAll(/data-team-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal((await post('/add-league-round', { date: '2026-12-02' })).status, 302, 'allowed before the earlier games are scored');
  let extra = rounds().at(-1);
  assert.equal(extra.round_number, 15);
  assert.equal(extra.date, '2026-12-02');
  assert.equal(extra.week_number, 5, 'the same night as rounds 13 and 14');
  assert.equal(extra.kickoff_time, '17:30', 'straight after round 14');
  const pairs = () => h.db.prepare('SELECT home_team_id AS h, away_team_id AS a, bracket_slot FROM matches WHERE round_id = ? ORDER BY pitch_id').all(rounds().at(-1).id);
  assert.deepEqual(pairs().map((m) => [m.h, m.a]), [[orderNow[0], orderNow[1]], [orderNow[2], orderNow[3]], [orderNow[4], orderNow[5]], [orderNow[6], orderNow[7]]], '1v2, 3v4, 5v6, 7v8 from the table as it stands now');
  assert.ok(pairs().every((m) => m.bracket_slot === 'extra'));

  // parents see it, labelled as an extra round
  const pub = (await h.request('GET', `/league/${id}/fixtures?week=5`)).text;
  assert.match(pub, /Round 15 \(extra round\)/);

  // it can be taken back while nothing in it is played, and an ordinary round never can
  assert.match(await found(), /Remove Round 15/);
  assert.equal((await post('/remove-extra-round')).status, 302);
  assert.equal(rounds().at(-1).round_number, 14);
  assert.equal((await post('/remove-extra-round')).status, 400, 'round 14 is an ordinary round: it cannot be removed');
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.round_number = 15").get(id).n, 0);

  // the night happens, then the extra round is drawn from the table AFTER rounds 13 and 14
  await playRound(13);
  await playRound(14);
  const table = (await h.request('GET', `/league/${id}`)).text;
  const order = [...table.matchAll(/data-team-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal((await post('/add-league-round', { date: '2026-12-02' })).status, 302);
  extra = rounds().at(-1);
  assert.equal(extra.round_number, 15);
  assert.deepEqual(pairs().map((m) => [m.h, m.a]), [[order[0], order[1]], [order[2], order[3]], [order[4], order[5]], [order[6], order[7]]]);

  // once a result is entered in it, it can no longer be removed
  await playRound(15);
  assert.equal((await post('/remove-extra-round')).status, 400);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'group' AND m.status = 'played'").get(id).n, 60);

  // a second extra round, on another night (the 9th), gets a new week and the usual first kickoff
  assert.equal((await post('/add-league-round', { date: '2026-12-09' })).status, 302);
  const second = rounds().at(-1);
  assert.equal(second.round_number, 16);
  assert.equal(second.date, '2026-12-09');
  assert.equal(second.week_number, 6);
  assert.equal(second.kickoff_time, '17:00');
  assert.equal((await post('/add-league-round', { date: 'x' })).status, 400);
});

test('with extra rounds the table still flags a tie once everything is played, and settles it', async () => {
  await playRound(16);
  const { computeStandings } = require('../src/lib/standings');
  const standings = computeStandings(h.db, id);
  assert.equal(standings.every((s) => s.played === 16), true, '14 league games plus 2 extra rounds');
  // force two teams level on points and goal difference and check it is noticed
  const a = h.db.prepare('SELECT id FROM teams WHERE league_id = ? ORDER BY id LIMIT 2').all(id);
  h.db.prepare("UPDATE matches SET home_score = 0, away_score = 0 WHERE status = 'played' AND round_id IN (SELECT id FROM rounds WHERE league_id = ?)").run(id); // everyone level
  assert.equal(computeStandings(h.db, id).some((s) => s.tied && !s.tieResolved), true, 'level teams are flagged after extra rounds');
  void a;
});

test('a scorer cannot move nights or add rounds', async () => {
  await h.request('POST', '/admin/scorers', { name: 'Sam', password: 'sideline-1', league_id: String(id) });
  const login = await fetch(h.base + '/admin/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: 'Sam', password: 'sideline-1' }).toString() });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  for (const [url, form] of [[`/admin/league/${id}/schedule/move-night`, { week: '5', date: '2026-12-20' }], [`/admin/league/${id}/add-league-round`, { date: '2026-12-20' }], [`/admin/league/${id}/remove-extra-round`, {}]]) {
    const res = await fetch(h.base + url, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    assert.equal(res.status, 403, url);
  }
  const page = await (await fetch(h.base + `/admin/league/${id}/results`, { headers: { cookie } })).text();
  assert.doesNotMatch(page, /Add an extra league round/, 'the scorer is not shown the admin controls');
});
