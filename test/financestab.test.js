const test = require('node:test');
const assert = require('node:assert/strict');
const { getFixtureWeeks, getDefaultFixtureTab } = require('../src/lib/queries');
const { startApp } = require('./helpers/harness');

let h;
let ko; // 8 teams, "everyone keeps playing" finals
let std; // 8 teams, ordinary Cup & Plate
test.before(async () => {
  h = await startApp();
  await h.login();
  ko = await h.createScheduledLeague({ name: 'Kids', teams: 8, pitches: 4 });
  std = await h.createScheduledLeague({ name: 'Standard', teams: 8, pitches: 4 });
  await h.request('POST', `/admin/league/${ko}/finals-format`, { format: 'knockout8' });
});
test.after(async () => {
  await h.close();
});

const page = async (id, week) => (await h.request('GET', `/league/${id}/fixtures${week ? `?week=${week}` : ''}`)).text;
const tabsOf = (html) => [...html.matchAll(/<a href="\?week=([^"]+)" class="(active)?">([^<]+)<\/a>/g)].map((m) => ({ key: m[1], label: m[3], active: m[2] === 'active' }));
const playAll = async (id) => {
  const ms = h.db.prepare("SELECT m.id, m.home_team_id AS h, m.away_team_id AS a FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'group' AND m.status != 'played'").all(id);
  for (const m of ms) {
    const goals = String(Math.max(m.h, m.a));
    await h.request('POST', `/admin/league/${id}/results/match/${m.id}`, { home_score: m.h > m.a ? goals : '0', away_score: m.h > m.a ? '0' : goals });
  }
};

test('a finals night with only finals on it is called "Finals"; others stay "Week N"', () => {
  const tabs = getFixtureWeeks(h.db, ko, 'knockout8');
  assert.deepEqual(tabs.map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Finals']);
  assert.equal(tabs.at(-1).placeholder, true, 'a "coming soon" tab until the finals are drawn');
  assert.deepEqual(getFixtureWeeks(h.db, std, null).map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5'], 'a league with no finals format gets no extra tab');
  assert.equal(getDefaultFixtureTab(tabs, '2000-01-01').key, '1', 'opens on the next night coming up');
  assert.equal(getDefaultFixtureTab(tabs, '2100-01-01').key, '5', 'once everything is over, the last night with fixtures (not the empty Finals tab)');
});

test('before the finals are drawn the Finals tab is a note', async () => {
  const html = await page(ko);
  assert.deepEqual(tabsOf(html).map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Finals']);
  assert.equal(tabsOf(html).find((t) => t.active).label, 'Week 1');
  const finals = await page(ko, 'finals');
  assert.equal(tabsOf(finals).find((t) => t.active).label, 'Finals');
  assert.match(finals, /will appear here once the last league game has been played/);
  assert.doesNotMatch(finals, /match-card/);
  // a league without a finals format has no such tab
  assert.doesNotMatch(await page(std), />Finals</);

  // the admin Results page has the tab too
  const admin = (await h.request('GET', `/admin/league/${ko}/results`)).text;
  assert.deepEqual(tabsOf(admin).map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Finals']);
  const adminFinals = (await h.request('GET', `/admin/league/${ko}/results?week=finals`)).text;
  assert.equal(tabsOf(adminFinals).find((t) => t.active).label, 'Finals');
  assert.match(adminFinals, /The finals haven&#39;t been drawn yet|The finals haven't been drawn yet/);
  assert.doesNotMatch(adminFinals, /Save round/, 'no group scoring boxes on the Finals tab');
});

test('after the draw: the quarter-finals sit with the last league night and the semis and finals get the Finals tab', async () => {
  await playAll(ko);
  // an extra league round on a later night, then the quarter-finals
  assert.equal((await h.request('POST', `/admin/league/${ko}/add-league-round`, { date: '2035-12-30', repeat: '1' })).status, 302);
  await playAll(ko);
  assert.equal((await h.request('POST', `/admin/league/${ko}/generate-knockout8`)).status, 302);

  const html = await page(ko);
  assert.deepEqual(tabsOf(html).map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Week 6', 'Finals'], 'the extra night is Week 6; the semis and finals are "Finals"');

  // Week 6: the extra league round and the quarter-finals, same night
  const week6 = await page(ko, '6');
  assert.match(week6, /Round 15 \(extra round\)/);
  assert.match(week6, /Quarter-finals/);
  assert.match(week6, /Quarter-final: 1st v 8th/);
  assert.doesNotMatch(week6, /Semi-finals/);

  // Finals: semis then finals, with the teams still to be decided
  const finals = await page(ko, '7');
  assert.equal(tabsOf(finals).find((t) => t.active).label, 'Finals');
  assert.match(finals, /Semi-finals/);
  assert.match(finals, /Winners(&#39;|') semi-final/);
  assert.match(finals, /Losers(&#39;|') semi-final/);
  assert.match(finals, /The final: 1st &amp; 2nd place/);
  assert.match(finals, /7th &amp; 8th place/);
  assert.match(finals, />TBD</);
  assert.equal((finals.match(/class="match-card/g) || []).length, 8, 'four semi-finals and four finals');

  // as the quarter-finals are scored the teams appear on the Finals tab
  const qf = h.db.prepare("SELECT m.id FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND m.bracket_slot = 'k_qf_1'").get(ko).id;
  await h.request('POST', `/admin/league/${ko}/knockout-results/match/${qf}`, { home_score: '2', away_score: '0' });
  const after = await page(ko, '7');
  assert.ok((after.match(/>TBD</g) || []).length < (finals.match(/>TBD</g) || []).length, 'the winner and loser of 1st v 8th now show');

  // admin Results: the Finals tab holds the semis and finals to score; Week 6 shows its quarter-finals under the league round
  const adminTabs = tabsOf((await h.request('GET', `/admin/league/${ko}/results`)).text).map((t) => t.label);
  assert.deepEqual(adminTabs, ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Week 6', 'Finals']);
  const adminFinals = (await h.request('GET', `/admin/league/${ko}/results?week=7`)).text;
  assert.equal(tabsOf(adminFinals).find((t) => t.active).label, 'Finals');
  assert.match(adminFinals, /Semi-finals/);
  assert.match(adminFinals, /Winners(&#39;|') semi-final/);
  assert.match(adminFinals, />TBD</, 'a match with unknown teams can not be scored yet, so it has no score boxes');
  assert.doesNotMatch(adminFinals, /Save round/);
  const adminWeek6 = (await h.request('GET', `/admin/league/${ko}/results?week=6`)).text;
  assert.match(adminWeek6, /Finals on this night/);
  assert.match(adminWeek6, /Quarter-finals/);
  assert.match(adminWeek6, /Group results are <strong>locked<\/strong>/, 'the league round is locked once the finals are drawn');
  assert.doesNotMatch(adminWeek6, /Save round/);
  assert.match(adminWeek6, /knockout-results\/match\/\d+/, 'but the quarter-finals have their own score forms');

  // a scorer for this league sees the same tabs and can score finals matches from the Finals tab
  await h.request('POST', '/admin/scorers', { name: 'Sam', password: 'sideline-1', league_id: String(ko) });
  const login = await fetch(h.base + '/admin/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: 'Sam', password: 'sideline-1' }).toString() });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const scorerPage = await (await fetch(h.base + `/admin/league/${ko}/results?week=6`, { headers: { cookie } })).text();
  assert.deepEqual(tabsOf(scorerPage).map((t) => t.label), adminTabs);
  assert.match(scorerPage, /action="\/admin\/league\/\d+\/knockout-results\/match\/\d+"/, 'the quarter-finals have their own score forms');
  // the finals are listed once (on their tab), not again at the bottom of every week
  const bottom = scorerPage.split('<h2>Standings</h2>')[1] || '';
  assert.doesNotMatch(bottom, /knockout-results\/match\/\d+"/, 'no second copy of the finals matches below the standings');
  const qf2 = h.db.prepare("SELECT m.id FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND m.bracket_slot = 'k_qf_2'").get(ko).id;
  const scored = await fetch(h.base + `/admin/league/${ko}/knockout-results/match/${qf2}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ home_score: '3', away_score: '1' }).toString() });
  assert.equal(scored.status, 302);
  assert.equal(h.db.prepare('SELECT status FROM matches WHERE id = ?').get(qf2).status, 'played');
});

test('an ordinary Cup & Plate league gets a Finals tab for its finals night too, with Cup and Plate named', async () => {
  await playAll(std);
  assert.equal((await h.request('POST', `/admin/league/${std}/generate-knockouts`)).status, 302);
  const html = await page(std);
  assert.deepEqual(tabsOf(html).map((t) => t.label), ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Finals']);
  const finals = await page(std, '6');
  assert.match(finals, /Cup Semi-finals/);
  assert.match(finals, /Plate Semi-finals/);
  assert.match(finals, /Cup Final/);
  assert.match(finals, /Plate Final/);
});
