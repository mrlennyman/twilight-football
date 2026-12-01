const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers/harness');

let h;
let kids;
test.before(async () => {
  h = await startApp();
  await h.login();
  kids = await h.createScheduledLeague({ name: 'Kids Twilight', teams: 8, pitches: 4 });
  h.db.prepare("UPDATE teams SET kit_colour = 'Red' WHERE league_id = ? AND id = (SELECT MIN(id) FROM teams WHERE league_id = ?)").run(kids, kids);
  const first = h.db.prepare('SELECT id FROM teams WHERE league_id = ? ORDER BY id LIMIT 1').get(kids).id;
  h.db.prepare("INSERT INTO players (team_id, name, is_captain) VALUES (?, 'Sam', 1), (?, 'Alex', 0)").run(first, first);
  await h.request('POST', `/admin/league/${kids}/finals-format`, { format: 'knockout8' });
  // twelve rounds played, rounds 13 and 14 still to come, plus a repeat of round 1 as round 15
  const ms = h.db.prepare("SELECT m.id, m.home_team_id AS h, m.away_team_id AS a FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.round_number <= 12").all(kids);
  for (const m of ms) await h.request('POST', `/admin/league/${kids}/results/match/${m.id}`, { home_score: m.h > m.a ? '2' : '0', away_score: m.h > m.a ? '0' : '2' });
  await h.request('POST', `/admin/league/${kids}/add-league-round`, { date: '2035-12-30', repeat: '1' });
});
test.after(async () => {
  await h.close();
});

const counts = (leagueId) => ({
  teams: h.db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(leagueId).n,
  players: h.db.prepare('SELECT COUNT(*) AS n FROM players p JOIN teams t ON t.id = p.team_id WHERE t.league_id = ?').get(leagueId).n,
  rounds: h.db.prepare('SELECT COUNT(*) AS n FROM rounds WHERE league_id = ?').get(leagueId).n,
  matches: h.db.prepare('SELECT COUNT(*) AS n FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ?').get(leagueId).n,
  played: h.db.prepare("SELECT COUNT(*) AS n FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND m.status = 'played'").get(leagueId).n,
});
const named = (leagueId) =>
  h.db
    .prepare(
      `SELECT r.round_number, r.date, r.kickoff_time, ht.name AS h, at.name AS a, m.pitch_id, m.home_score, m.away_score, m.status, m.bracket_slot
       FROM matches m JOIN rounds r ON r.id = m.round_id JOIN teams ht ON ht.id = m.home_team_id JOIN teams at ON at.id = m.away_team_id
       WHERE r.league_id = ? ORDER BY r.round_number, m.id`
    )
    .all(leagueId)
    .map((m) => ({ ...m }));

test('a practice copy has the same teams, players, fixtures, scores and settings, and is hidden', async () => {
  const res = await h.request('POST', `/admin/league/${kids}/practice-copy`);
  assert.equal(res.status, 302);
  const copyId = Number(res.location.match(/league\/(\d+)\/results/)[1]);
  assert.notEqual(copyId, kids);

  const original = h.db.prepare('SELECT * FROM leagues WHERE id = ?').get(kids);
  const copy = h.db.prepare('SELECT * FROM leagues WHERE id = ?').get(copyId);
  assert.equal(copy.name, 'Practice: Kids Twilight');
  assert.equal(copy.hidden, 1);
  assert.equal(copy.finals_format, 'knockout8');
  for (const col of ['season', 'status', 'num_teams', 'num_pitches', 'rounds_per_week', 'start_date', 'kickoff_start_time', 'slot_minutes']) assert.equal(copy[col], original[col], col);

  assert.deepEqual(counts(copyId), counts(kids));
  assert.equal(counts(copyId).rounds, 15);
  assert.deepEqual(named(copyId), named(kids), 'every fixture, pitch, score and the extra-round marker match, by team name');
  const kit = h.db.prepare("SELECT name, kit_colour FROM teams WHERE league_id = ? AND kit_colour = 'Red'").all(copyId);
  assert.equal(kit.length, 1);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM players p JOIN teams t ON t.id = p.team_id WHERE t.league_id = ? AND p.is_captain = 1").get(copyId).n, 1);
  // the copy's teams are its own, not the original's
  const sharedTeams = h.db.prepare('SELECT COUNT(*) AS n FROM teams a JOIN teams b ON a.id = b.id WHERE a.league_id = ? AND b.league_id = ?').get(kids, copyId).n;
  assert.equal(sharedTeams, 0);

  // hidden from the public, visible to the logged-in admin
  assert.equal((await fetch(h.base + `/league/${copyId}`, { redirect: 'manual' })).status, 404);
  assert.equal((await h.request('GET', `/league/${copyId}`)).status, 200);
  assert.doesNotMatch(await (await fetch(h.base + '/leagues')).text(), /Practice: Kids/);
  assert.match((await h.request('GET', '/admin')).text, /Practice: Kids Twilight/);
});

test('rehearsing in the copy never touches the real league', async () => {
  const copyId = h.db.prepare("SELECT id FROM leagues WHERE name = 'Practice: Kids Twilight'").get().id;
  const before = named(kids);
  const beforeCounts = counts(kids);

  // play the rest of the copy's league games, draw the quarter-finals there, and play the finals through
  const post = (url, form = {}) => h.request('POST', `/admin/league/${copyId}${url}`, form);
  const todo = h.db.prepare("SELECT m.id, m.home_team_id AS h, m.away_team_id AS a FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND m.status != 'played'").all(copyId);
  assert.equal(todo.length, 12, 'rounds 13, 14 and the extra round 15');
  for (const m of todo) await post(`/results/match/${m.id}`, { home_score: m.h > m.a ? String(m.h % 7 + 1) : '0', away_score: m.h > m.a ? '0' : String(m.a % 7 + 1) });
  assert.equal((await post('/generate-knockout8')).status, 302);
  const ko = h.db.prepare("SELECT m.id, m.bracket_slot FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'cup'").all(copyId);
  assert.equal(ko.length, 12);

  // the real league is exactly as it was
  assert.deepEqual(named(kids), before);
  assert.deepEqual(counts(kids), beforeCounts);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM rounds WHERE league_id = ? AND stage = 'cup'").get(kids).n, 0, 'no quarter-finals in the real league');
  assert.equal(h.db.prepare('SELECT status FROM leagues WHERE id = ?').get(kids).status, 'in_progress');
});

test('a second copy gets its own name, and a practice copy can be deleted like any league', async () => {
  const res = await h.request('POST', `/admin/league/${kids}/practice-copy`);
  const second = Number(res.location.match(/league\/(\d+)\/results/)[1]);
  assert.equal(h.db.prepare('SELECT name FROM leagues WHERE id = ?').get(second).name, 'Practice: Kids Twilight (2)');

  const del = await h.request('POST', `/admin/league/${second}/delete`, { confirm_name: 'Practice: Kids Twilight (2)' });
  assert.equal(del.status, 302);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM leagues WHERE id = ?').get(second).n, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(second).n, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM leagues WHERE id = ?').get(kids).n, 1, 'the real league is still there');
});

test('a scorer cannot make a practice copy', async () => {
  await h.request('POST', '/admin/scorers', { name: 'Sam', password: 'sideline-1', league_id: String(kids) });
  const login = await fetch(h.base + '/admin/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: 'Sam', password: 'sideline-1' }).toString() });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const before = h.db.prepare('SELECT COUNT(*) AS n FROM leagues').get().n;
  const res = await fetch(h.base + `/admin/league/${kids}/practice-copy`, { method: 'POST', redirect: 'manual', headers: { cookie } });
  assert.equal(res.status, 403);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM leagues').get().n, before);
});
