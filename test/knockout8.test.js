const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKnockout8, ko8Tag, placings8, DEPENDENTS } = require('../src/lib/knockout8');
const { slotTag, matchLabel, roundName } = require('../src/lib/knockoutResult');
const { addMinutes } = require('../src/lib/schedule');
const { startApp } = require('./helpers/harness');

test('the three rounds: quarter-finals 1v8 2v7 3v6 4v5, then empty semis and finals a week later', () => {
  const rounds = generateKnockout8({
    rankedTeamIds: [11, 12, 13, 14, 15, 16, 17, 18],
    pitchIds: [1, 2, 3, 4],
    roundNumberStart: 17,
    weekNumber: 6,
    qfDate: '2026-12-09',
    qfTime: '17:15',
    nextDate: '2026-12-16',
    nextTime: '17:00',
    slotMinutes: 15,
    addMinutes,
  });
  assert.deepEqual(rounds.map((r) => [r.roundNumber, r.weekNumber, r.stage, r.date, r.kickoffTime]), [
    [17, 6, 'cup', '2026-12-09', '17:15'],
    [18, 7, 'cup', '2026-12-16', '17:00'],
    [19, 7, 'cup', '2026-12-16', '17:15'],
  ]);
  assert.deepEqual(rounds[0].matches.map((m) => [m.bracketSlot, m.homeTeamId, m.awayTeamId, m.pitchId]), [
    ['k_qf_1', 11, 18, 1], ['k_qf_2', 12, 17, 2], ['k_qf_3', 13, 16, 3], ['k_qf_4', 14, 15, 4],
  ]);
  assert.deepEqual(rounds[1].matches.map((m) => [m.bracketSlot, m.homeTeamId, m.awayTeamId]), [['k_sw_1', null, null], ['k_sw_2', null, null], ['k_sl_1', null, null], ['k_sl_2', null, null]]);
  assert.deepEqual(rounds[2].matches.map((m) => m.bracketSlot), ['k_f_1', 'k_f_3', 'k_f_5', 'k_f_7']);
  assert.throws(() => generateKnockout8({ rankedTeamIds: [1, 2, 3, 4], pitchIds: [1, 2, 3, 4] }), /exactly 8 teams/);
  // every match feeds the right next matches
  assert.deepEqual(DEPENDENTS.k_qf_1.map((d) => [d.slot, d.side, d.take]), [['k_sw_1', 'home_team_id', 'winner'], ['k_sl_1', 'home_team_id', 'loser']]);
});

test('labels', () => {
  assert.equal(ko8Tag('k_qf_3'), 'Quarter-final: 3rd v 6th');
  assert.equal(ko8Tag('k_sw_1'), "Winners' semi-final");
  assert.equal(ko8Tag('k_sl_2'), "Losers' semi-final");
  assert.equal(ko8Tag('k_f_1'), 'The final: 1st & 2nd place');
  assert.equal(ko8Tag('k_f_7'), '7th & 8th place');
  assert.equal(slotTag('k_f_5'), '5th & 6th place');
  assert.equal(slotTag('place_2'), '3rd & 4th place');
  assert.equal(slotTag('semi_1'), '');
  assert.equal(roundName('k_qf_1'), 'Quarter-finals');
  assert.equal(roundName('k_sl_1'), 'Semi-finals');
  assert.equal(roundName('k_f_3'), 'Finals');
  assert.equal(matchLabel('cup', 'k_f_1'), 'Finals');
});

test('final places 1-8 from the four finals', () => {
  const f = (slot, h, a, hs, as, pens = null) => ({ bracket_slot: slot, status: 'played', home_team_id: h, away_team_id: a, home_team_name: `T${h}`, away_team_name: `T${a}`, home_score: hs, away_score: as, penalty_winner_id: pens });
  assert.equal(placings8([f('k_f_1', 1, 2, 1, 0)]), null);
  const p = placings8([f('k_f_7', 7, 8, 0, 1), f('k_f_1', 1, 2, 2, 2, 2), f('k_f_5', 5, 6, 3, 0), f('k_f_3', 3, 4, 1, 0)]);
  assert.deepEqual(p.map((x) => [x.place, x.teamId]), [[1, 2], [2, 1], [3, 3], [4, 4], [5, 5], [6, 6], [7, 8], [8, 7]]);
});

let h;
let id;
test.before(async () => {
  h = await startApp();
  await h.login();
  id = await h.createScheduledLeague({ name: 'Kids', teams: 8, pitches: 4 });
  await h.createScheduledLeague({ name: 'Twelve', teams: 12, pitches: 6 });
});
test.after(async () => {
  await h.close();
});

const post = (url, form = {}) => h.request('POST', `/admin/league/${id}${url}`, form);
const get = async (url) => (await h.request('GET', url.startsWith('/league') ? url.replace('/league', `/league/${id}`) : `/admin/league/${id}${url}`)).text;
const bySlot = () =>
  Object.fromEntries(
    h.db
      .prepare("SELECT m.*, r.date, r.kickoff_time, r.week_number, r.round_number FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'cup'")
      .all(id)
      .map((m) => [m.bracket_slot, m])
  );
const ko = (slot, home, away, extra = {}) => post(`/knockout-results/match/${bySlot()[slot].id}`, { home_score: String(home), away_score: String(away), ...extra });
const clearKo = (slot) => post(`/knockout-results/match/${bySlot()[slot].id}/clear`);
const playGroup = async () => {
  const ms = h.db
    .prepare("SELECT m.id, m.home_team_id AS h, m.away_team_id AS a FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'group' AND m.status != 'played'")
    .all(id);
  for (const m of ms) {
    const homeWins = m.h > m.a; // the higher id always wins, by as many goals as its id: no two teams end level
    const goals = String(Math.max(m.h, m.a));
    await post(`/results/match/${m.id}`, { home_score: homeWins ? goals : '0', away_score: homeWins ? '0' : goals });
  }
};

test('the option needs exactly 8 teams and 4 pitches', async () => {
  const twelve = h.db.prepare("SELECT id FROM leagues WHERE name = 'Twelve'").get().id;
  assert.match((await h.request('POST', `/admin/league/${twelve}/finals-format`, { format: 'knockout8' })).text, /exactly 8 teams/);
  assert.match(await get('/finals-format'), /value="knockout8"/);
  assert.equal((await post('/finals-format', { format: 'knockout8' })).status, 302);
  assert.equal(h.db.prepare('SELECT finals_format FROM leagues WHERE id = ?').get(id).finals_format, 'knockout8');
  assert.match(await get('/league'), /<span class="app-nav-label">Finals<\/span>/);
  assert.match(await get('/league/bracket'), /quarter-finals/i);
});

test('your plan: extra league rounds, then quarter-finals from the final table the same night, then semis and finals a week later', async () => {
  await playGroup();
  assert.match(await get('/results'), /Quarter-finals, semi-finals and finals/);
  assert.match(await get('/results'), /Draw the quarter-finals/);
  const lastDate = h.db.prepare("SELECT MAX(date) AS d FROM rounds WHERE league_id = ? AND stage = 'group'").get(id).d;
  assert.equal((await post('/add-league-round', { date: lastDate })).status, 302);
  await playGroup();
  assert.equal((await post('/add-league-round', { date: '2035-12-30' })).status, 302);
  await playGroup();
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM rounds WHERE league_id = ? AND stage = 'group'").get(id).n, 16);

  // the old one-step button does nothing for this format
  await post('/generate-knockouts');
  assert.equal(Object.keys(bySlot()).length, 0);

  assert.equal((await post('/generate-knockout8')).status, 302);
  const s = bySlot();
  assert.equal(Object.keys(s).length, 12);
  const table = [...(await get('/league')).matchAll(/data-team-id="(\d+)"/g)].map((x) => Number(x[1]));
  assert.equal(table.length, 8);
  assert.deepEqual(
    [s.k_qf_1, s.k_qf_2, s.k_qf_3, s.k_qf_4].map((m) => [m.home_team_id, m.away_team_id]),
    [[table[0], table[7]], [table[1], table[6]], [table[2], table[5]], [table[3], table[4]]],
    '1v8, 2v7, 3v6, 4v5'
  );
  const lastGroup = h.db.prepare("SELECT date, kickoff_time FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number DESC LIMIT 1").get(id);
  assert.equal(s.k_qf_1.date, lastGroup.date, 'the quarter-finals are the same night as the last league round');
  assert.equal(s.k_sw_1.date, new Date(Date.parse(`${lastGroup.date}T12:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10), 'semis and finals a week later');
  assert.equal(s.k_sw_1.date, s.k_f_1.date);
  assert.ok(s.k_f_1.kickoff_time > s.k_sw_1.kickoff_time, 'finals after the semis');
  assert.equal(s.k_sw_1.home_team_id, null);

  // locked
  const g = h.db.prepare("SELECT m.id FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'group' LIMIT 1").get(id);
  assert.equal((await post(`/results/match/${g.id}`, { home_score: '9', away_score: '9' })).status, 400);
  assert.match((await post('/finals-format', { format: 'standard' })).text, /locked/);
});

test('every round everyone plays: winners and losers both move on, and the places 1-8 come out', async () => {
  // a semi can't be played before its quarter-finals
  assert.equal((await ko('k_sw_1', 1, 0)).status, 400);

  // higher seed (home) wins each quarter-final except 4v5, which the lower seed wins
  assert.equal((await ko('k_qf_1', 2, 0)).status, 302);
  assert.equal((await ko('k_qf_4', 0, 1)).status, 302);
  let s = bySlot();
  assert.equal(s.k_sw_1.home_team_id, s.k_qf_1.home_team_id, 'winner of 1v8 -> winners semi 1');
  assert.equal(s.k_sw_1.away_team_id, s.k_qf_4.away_team_id, 'winner of 4v5 -> winners semi 1');
  assert.equal(s.k_sl_1.home_team_id, s.k_qf_1.away_team_id, 'loser of 1v8 -> losers semi 1');
  assert.equal(s.k_sl_1.away_team_id, s.k_qf_4.home_team_id, 'loser of 4v5 -> losers semi 1');
  assert.equal(s.k_sw_2.home_team_id, null, 'waiting for the other quarter-finals');

  await ko('k_qf_2', 3, 1);
  assert.equal((await ko('k_qf_3', 1, 1)).status, 400, 'a drawn quarter-final needs a shootout winner');
  assert.equal((await ko('k_qf_3', 1, 1, { penalty_winner_id: String(bySlot().k_qf_3.away_team_id) })).status, 302);
  s = bySlot();
  assert.equal(s.k_sw_2.home_team_id, s.k_qf_2.home_team_id);
  assert.equal(s.k_sw_2.away_team_id, s.k_qf_3.away_team_id, 'the shootout winner goes through');
  assert.equal(s.k_sl_2.away_team_id, s.k_qf_3.home_team_id);

  // semis
  assert.equal((await ko('k_sw_1', 1, 1)).status, 400, 'a draw with no shootout winner is refused');
  await ko('k_sw_1', 2, 1);
  await ko('k_sw_2', 0, 1);
  await ko('k_sl_1', 1, 0);
  await ko('k_sl_2', 0, 3);

  // can't change a quarter-final once a semi that depends on it has been played
  const blocked = await clearKo('k_qf_1');
  assert.equal(blocked.status, 400);
  assert.match(blocked.text, /Clear the Winners(&#39;|') semi-final first/);

  s = bySlot();
  assert.deepEqual([s.k_f_1.home_team_id, s.k_f_1.away_team_id], [s.k_sw_1.home_team_id, s.k_sw_2.away_team_id], 'winners of the winners semis');
  assert.deepEqual([s.k_f_3.home_team_id, s.k_f_3.away_team_id], [s.k_sw_1.away_team_id, s.k_sw_2.home_team_id], 'losers of the winners semis');
  assert.deepEqual([s.k_f_5.home_team_id, s.k_f_5.away_team_id], [s.k_sl_1.home_team_id, s.k_sl_2.away_team_id], 'winners of the losers semis');
  assert.deepEqual([s.k_f_7.home_team_id, s.k_f_7.away_team_id], [s.k_sl_1.away_team_id, s.k_sl_2.home_team_id], 'losers of the losers semis');
  // every team is in exactly one match in each round
  for (const slots of [['k_qf_1', 'k_qf_2', 'k_qf_3', 'k_qf_4'], ['k_sw_1', 'k_sw_2', 'k_sl_1', 'k_sl_2'], ['k_f_1', 'k_f_3', 'k_f_5', 'k_f_7']]) {
    const teams = slots.flatMap((k) => [s[k].home_team_id, s[k].away_team_id]);
    assert.equal(new Set(teams).size, 8, `${slots[0]}... has all 8 teams once`);
  }

  // the public page names everything, and there are no placings until the finals are played
  let pub = await get('/league/bracket');
  assert.match(pub, /Quarter-final: 1st v 8th/);
  assert.match(pub, /Winners(&#39;|') semi-final/);
  assert.match(pub, /5th &amp; 6th place/);
  assert.doesNotMatch(pub, /Final placings/);

  // finals: clearing a semi un-sets its finals; playing all four completes the league
  await clearKo('k_sl_2');
  s = bySlot();
  assert.equal(s.k_f_5.away_team_id, null, 'the winner of that semi is taken back out of the 5th/6th game');
  assert.equal(s.k_f_7.away_team_id, null, 'and its loser out of the 7th/8th game');
  assert.notEqual(s.k_f_5.home_team_id, null, 'the other semi still feeds its side');
  assert.notEqual(s.k_f_7.home_team_id, null);
  await ko('k_sl_2', 0, 3);
  await ko('k_f_1', 1, 0);
  await ko('k_f_3', 0, 2);
  await ko('k_f_5', 4, 0);
  assert.notEqual(h.db.prepare('SELECT status FROM leagues WHERE id = ?').get(id).status, 'complete');
  await ko('k_f_7', 1, 1, { penalty_winner_id: String(bySlot().k_f_7.home_team_id) });
  assert.equal(h.db.prepare('SELECT status FROM leagues WHERE id = ?').get(id).status, 'complete');

  s = bySlot();
  pub = await get('/league/bracket');
  assert.match(pub, /Final placings/);
  const order = [...pub.split('Final placings')[1].matchAll(/data-team-id="(\d+)"/g)].map((x) => Number(x[1]));
  assert.deepEqual(order, [s.k_f_1.home_team_id, s.k_f_1.away_team_id, s.k_f_3.away_team_id, s.k_f_3.home_team_id, s.k_f_5.home_team_id, s.k_f_5.away_team_id, s.k_f_7.home_team_id, s.k_f_7.away_team_id], '1st..8th');
  assert.match(await get('/log'), /Finals/);
});

test('resetting removes all three rounds and unlocks the league', async () => {
  assert.equal((await post('/knockouts/reset', { confirm_name: 'Kids' })).status, 302);
  assert.equal(Object.keys(bySlot()).length, 0);
  assert.notEqual(h.db.prepare('SELECT status FROM leagues WHERE id = ?').get(id).status, 'complete');
});
