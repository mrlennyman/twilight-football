const express = require('express');
const db = require('../db');
const { checkPassword, requireAdmin, safeReturnTo } = require('../middleware/auth');
const { createLimiter } = require('../middleware/loginLimiter');
const { computeStandings, getOpenTieBlocks, groupStageComplete } = require('../lib/standings');
const { generateGroupStageSchedule, generateCupAndPlate, generateCupPlateBowl, generatePlacementRound, generateTableRound, chooseRepeatPitches, addDays, addMinutes } = require('../lib/schedule');
const { tryFillFinal, feedOf, slotName, bracketSize, stageName, isThreeGroupFinals, isRoundRobinFirst, isPlacementFinal, isPlacementSlot, isKnockout8, matchLabel } = require('../lib/knockoutResult');
const { isKo8Slot, ko8Tag, generateKnockout8, ko8Dependents, fillKnockout8 } = require('../lib/knockout8');
const { getFinalsGroups, getFinalsState } = require('../lib/finalsGroups');
const { planFinalsGroups, planFinalsKnockouts, insertFinalsRounds } = require('../lib/finalsActions');
const { findDemoLeague, createDemoLeague } = require('../lib/demoLeague');
const { copyLeagueForPractice } = require('../lib/practiceCopy');
const {
  isValidDate,
  isValidTime,
  parseScore,
  parseLeagueInput,
  parseScheduleInput,
  pitchShortfallMessage,
  parsePageInput,
} = require('../lib/validate');
const { createPage, seedStarterPages } = require('../lib/pages');
const { renderMarkup } = require('../lib/markup');
const fs = require('fs');
const { snapshot, newestBackup, defaultBackupDir, makeDownloadCopy, markBackupDownloaded, daysSinceDownload } = require('../lib/backup');
const { formatNzDateTime } = require('../lib/format');
const { resolveDbPath } = require('../lib/paths');
const { getUsageStats } = require('../lib/usage');
const { getSplitSettings, resolveSplit, parseSplitInput } = require('../lib/standingsSplit');
const { DEFAULT_BLURB, MAX_LENGTH: BLURB_MAX, getFinalsBlurb, parseBlurbInput } = require('../lib/finalsBlurb');
const { parseFixtureCsv, planFixtureImport, applyFixtureImport, looksLikeFixtureCsv } = require('../lib/fixtureImport');
const { saveScore, clearScore } = require('../lib/results');
const { postponableNights, planPostpone, applyPostpone, undoPostpone, getUndo } = require('../lib/postpone');
const { hashPassword, authenticateScorer, parseScorerInput, cleanName, MIN_PASSWORD } = require('../lib/scorers');
const {
  getPages,
  getPageById,
  getAllLeagues,
  getLeague,
  getTeams,
  getPlayers,
  getPitches,
  getRoundsWithMatches,
  getRoundsForWeek,
  getFixtureWeeks,
  getRoundsForFixtureWeek,
  getDefaultFixtureTab,
  getWeekNumbers,
  getNavCounts,
  getDefaultWeek,
  todayNZ,
} = require('../lib/queries');
const { getNavSettings, parseNavInput } = require('../lib/navTabs');
const { parseRosterCsv, createLeagueFromRoster, SAMPLE_CSV } = require('../lib/rosterImport');
const { parsePlayerList, parseBlocks, planRosterImport, applyRosterImport, replaceRoster, splitCaptain, playerLine } = require('../lib/rosterText');

const router = express.Router();

// Marks every admin page so the footer leaves out the public-only scripts (auto-refresh, follow-a-team).
router.use((req, res, next) => {
  res.locals.adminPage = true;
  res.locals.scorer = (req.session && req.session.scorer) || null; // set for a scorer login, so pages can show "Log out"
  next();
});

/** Who is making a change, for the change log: the scorer's name, or "Admin" for the main login. */
const actor = (req) => ({ ip: req.ip, who: req.session && req.session.scorer ? req.session.scorer.name : 'Admin' });

function fail(res, message, status = 400) {
  return res.status(status).render('admin/error', { message });
}

function pickWeek(queryWeek, weekNumbers, defaultWeek) {
  const w = Number.parseInt(queryWeek, 10);
  if (weekNumbers.includes(w)) return w;
  return weekNumbers.includes(defaultWeek) ? defaultWeek : weekNumbers[0];
}

function teamInLeague(teamId, leagueId) {
  return db.prepare('SELECT 1 FROM teams WHERE id = ? AND league_id = ?').get(teamId, leagueId);
}

function getMatchForLeague(matchId, leagueId) {
  return db
    .prepare(
      `SELECT m.*, r.stage, r.week_number
       FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE m.id = ? AND r.league_id = ?`
    )
    .get(matchId, leagueId);
}

/** What a (re)generate would destroy: played group/knockout results and Cup/Plate brackets. */
function scheduleStats(leagueId) {
  const row = db
    .prepare(
      `SELECT
         COUNT(DISTINCT r.id) AS rounds,
         COUNT(CASE WHEN m.status = 'played' THEN 1 END) AS played,
         COUNT(DISTINCT CASE WHEN r.stage IN ('cup', 'plate', 'bowl') THEN r.id END) AS knockout_rounds
       FROM rounds r LEFT JOIN matches m ON m.round_id = r.id
       WHERE r.league_id = ?`
    )
    .get(leagueId);
  return { rounds: row.rounds, played: row.played, knockoutRounds: row.knockout_rounds };
}

const GROUP_LOCKED_MESSAGE =
  'Group results are locked because the finals brackets have been drawn. ' +
  'Reset the brackets first if a group score was wrong.';

function groupResultsLocked(leagueId) {
  return scheduleStats(leagueId).knockoutRounds > 0;
}

/** Group matches from earlier match nights that still have no result (forgotten scores). */
function missedResults(leagueId) {
  const rows = db
    .prepare(
      `SELECT r.id AS round_id, r.week_number, r.round_number
       FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE r.league_id = ? AND r.stage = 'group' AND m.status = 'scheduled' AND r.date < ?
       ORDER BY r.round_number`
    )
    .all(leagueId, todayNZ());
  if (rows.length === 0) return null;
  return { count: rows.length, week: rows[0].week_number, roundId: rows[0].round_id, round: rows[0].round_number };
}

/** Takes an automatic safety copy of the database; on failure tells the admin and returns false. */
function safetyBackup(res, label) {
  try {
    snapshot(db, label);
    return true;
  } catch (err) {
    console.error('Safety backup failed:', err);
    fail(res, 'Could not save a safety backup first, so nothing was changed. Please try again.', 500);
    return false;
  }
}

function ensurePitches(count) {
  const have = db.prepare('SELECT COUNT(*) AS c FROM pitches').get().c;
  const insert = db.prepare('INSERT INTO pitches (label) VALUES (?)');
  for (let i = have + 1; i <= count; i++) insert.run(`Pitch ${i}`);
}

// ---------- Auth ----------

const loginLimiter = createLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

router.get('/login', (req, res) => {
  res.render('admin/login', {
    error: null,
    notice: req.query.expired
      ? 'You were logged out, so your last change was not saved. Log in and enter it again.'
      : null,
  });
});

router.post('/login', (req, res) => {
  const gate = loginLimiter.check(req.ip);
  if (gate.blocked) {
    const mins = Math.ceil(gate.retryAfterSec / 60);
    return res.status(429).render('admin/login', {
      error: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
    });
  }

  // A name means a scorer login; no name means the main admin password, exactly as before.
  const name = cleanName(req.body.name);
  const scorer = name ? authenticateScorer(db, name, req.body.password) : null;
  if (name ? !scorer : !checkPassword(req.body.password)) {
    loginLimiter.recordFailure(req.ip);
    return res.status(401).render('admin/login', { error: name ? 'Incorrect name or password.' : 'Incorrect password.' });
  }

  loginLimiter.reset(req.ip);
  const returnTo = scorer ? `/admin/league/${scorer.league_id}/results` : safeReturnTo(req.session && req.session.returnTo); // read before the session is replaced
  // New session id on login so a pre-login cookie can't be reused.
  req.session.regenerate((err) => {
    if (err) return fail(res, 'Could not start a session. Please try again.', 500);
    if (scorer) req.session.scorer = { id: scorer.id, name: scorer.name, leagueId: scorer.league_id };
    else req.session.isAdmin = true;
    req.session.save(() => res.redirect(returnTo));
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/admin/login'));
});

router.use(requireAdmin);

// ---------- Dashboard / league setup ----------

router.get('/', (req, res) => {
  const leagues = getAllLeagues(db);
  res.render('admin/dashboard', { leagues, backupDays: daysSinceDownload(db) });
});

// ---------- Download a backup of all the data ----------

router.get('/backup', (req, res) => {
  let dbBytes = null;
  try {
    dbBytes = fs.statSync(resolveDbPath(process.env.DATABASE_PATH)).size;
  } catch (err) {
    /* shown as unknown */
  }
  res.render('admin/backup', {
    dbBytes,
    backupDays: daysSinceDownload(db),
    counts: {
      leagues: db.prepare('SELECT COUNT(*) AS n FROM leagues').get().n,
      teams: db.prepare('SELECT COUNT(*) AS n FROM teams').get().n,
      players: db.prepare('SELECT COUNT(*) AS n FROM players').get().n,
      results: db.prepare("SELECT COUNT(*) AS n FROM matches WHERE status = 'played'").get().n,
    },
  });
});

router.get('/backup/download', (req, res) => {
  let copy;
  try {
    copy = makeDownloadCopy(db);
  } catch (err) {
    console.error('Could not make a backup to download:', err);
    return fail(res, 'Could not make a backup just now. Please try again.', 500);
  }
  res.set('Cache-Control', 'no-store');
  res.download(copy.file, copy.name, (err) => {
    copy.remove();
    if (err) {
      if (!res.headersSent) fail(res, 'The download did not finish. Please try again.', 500);
      return;
    }
    markBackupDownloaded(db);
  });
});

// What the server sees about this request and its own housekeeping (for checking the proxy set-up).
router.get('/diagnostics', (req, res) => {
  let dbBytes = null;
  try {
    dbBytes = fs.statSync(resolveDbPath(process.env.DATABASE_PATH)).size;
  } catch (err) {
    /* shown as unknown */
  }
  const newest = newestBackup(defaultBackupDir());
  const backupAgeHours = newest ? (Date.now() - newest.mtimeMs) / 3600000 : null;
  res.render('admin/diagnostics', {
    info: {
      ip: req.ip,
      ips: req.ips,
      forwardedFor: req.get('x-forwarded-for') || '',
      cfConnectingIp: req.get('cf-connecting-ip') || '',
      protocol: req.protocol,
      trustProxy: req.app.get('trust proxy'),
      nodeVersion: process.version,
      dbBytes,
      newestBackup: newest ? newest.name : null,
      backupAgeHours,
      backupStale: backupAgeHours === null || backupAgeHours > 36,
    },
  });
});

router.get('/usage', (req, res) => {
  res.render('admin/usage', { stats: getUsageStats(db) });
});

router.post('/leagues', (req, res) => {
  const { errors, value } = parseLeagueInput(req.body);
  if (errors.length) return fail(res, errors.join(' '));

  const create = db.transaction(() => {
    ensurePitches(value.numPitches);
    const info = db
      .prepare(
        `INSERT INTO leagues (name, season, num_teams, num_pitches, rounds_per_week)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(value.name, value.season, value.numTeams, value.numPitches, value.roundsPerWeek);
    const insertTeam = db.prepare('INSERT INTO teams (league_id, name) VALUES (?, ?)');
    for (let i = 1; i <= value.numTeams; i++) {
      insertTeam.run(info.lastInsertRowid, `Team ${i}`);
    }
    seedStarterPages(db, Number(info.lastInsertRowid));
    return info.lastInsertRowid;
  });

  res.redirect(`/admin/league/${create()}/teams`);
});

// ---------- Scorer logins ----------

function renderScorers(res, { errors = [], notice = null, form = {}, status = 200 } = {}) {
  res.status(status).render('admin/scorers', {
    scorers: db
      .prepare('SELECT s.*, l.name AS league_name FROM scorers s JOIN leagues l ON l.id = s.league_id ORDER BY s.name')
      .all(),
    leagues: getAllLeagues(db),
    errors,
    notice,
    form: { name: form.name || '', league_id: form.league_id || '' },
  });
}

router.get('/scorers', (req, res) => renderScorers(res, { notice: req.query.saved === '1' ? 'Saved.' : null }));

router.post('/scorers', (req, res) => {
  const { errors, value } = parseScorerInput(db, req.body);
  if (errors.length) return renderScorers(res, { errors, form: req.body, status: 400 });
  db.prepare('INSERT INTO scorers (name, password_hash, league_id) VALUES (?, ?, ?)').run(value.name, hashPassword(value.password), value.leagueId);
  res.redirect('/admin/scorers?saved=1');
});

router.post('/scorers/:id/active', (req, res) => {
  db.prepare('UPDATE scorers SET active = ? WHERE id = ?').run(req.body.active === '1' ? 1 : 0, Number(req.params.id));
  res.redirect('/admin/scorers?saved=1');
});

router.post('/scorers/:id/password', (req, res) => {
  const password = String(req.body.password ?? '');
  if (password.length < MIN_PASSWORD) return renderScorers(res, { errors: [`The password needs at least ${MIN_PASSWORD} characters.`], status: 400 });
  db.prepare('UPDATE scorers SET password_hash = ? WHERE id = ?').run(hashPassword(password), Number(req.params.id));
  res.redirect('/admin/scorers?saved=1');
});

router.post('/scorers/:id/delete', (req, res) => {
  db.prepare('DELETE FROM scorers WHERE id = ?').run(Number(req.params.id));
  res.redirect('/admin/scorers?saved=1');
});

// ---------- Practice copy of a league (hidden; nothing in it touches the original) ----------

router.post('/league/:id/practice-copy', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  let newId;
  try {
    newId = copyLeagueForPractice(db, league.id);
  } catch (err) {
    console.error('Could not make a practice copy:', err);
    return fail(res, `Could not make a practice copy: ${err.message}`, 500);
  }
  res.redirect(`/admin/league/${newId}/results`);
});

// ---------- Example league (fully played, hidden from the public) ----------

router.post('/demo-league', (req, res) => {
  const existing = findDemoLeague(db);
  if (existing) return res.redirect(`/league/${existing.id}/bracket`);
  let id;
  try {
    id = createDemoLeague(db);
  } catch (err) {
    console.error('Could not build the example league:', err);
    return fail(res, `Could not build the example league: ${err.message}`, 500);
  }
  res.redirect(`/league/${id}/bracket`);
});

// ---------- Import a league from a CSV ----------

router.get('/import', (req, res) => {
  res.render('admin/import');
});

router.get('/import/sample.csv', (req, res) => {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="league-teams-sample.csv"');
  res.send(SAMPLE_CSV);
});

// A fixture list (date, time, home, away, pitch) sets up the whole league in one go: teams, pitches and schedule.
function createLeagueFromFixtures(req, res) {
  const parsed = parseFixtureCsv(req.body.csv);
  const preview = parsed.errors.length ? null : planFixtureImport(db, { id: 0, num_pitches: 4, slot_minutes: 35 }, parsed.rows);
  const errors = [...parsed.errors, ...(preview ? preview.errors : [])];
  let value = null;
  if (preview && errors.length === 0) {
    const checked = parseLeagueInput({
      ...req.body,
      num_teams: String(preview.teams.length),
      num_pitches: String(preview.pitchCount),
      rounds_per_week: String(preview.roundsPerWeek),
    });
    errors.push(...checked.errors);
    value = checked.value;
  }
  if (errors.length) return fail(res, errors.join(' '));
  const leagueId = createLeagueFromRoster(db, value, preview.teams.map((t) => ({ name: t.name, kit: '', players: [] })));
  const league = getLeague(db, leagueId);
  applyFixtureImport(db, league, planFixtureImport(db, league, parsed.rows));
  res.redirect(`/admin/league/${leagueId}/schedule`);
}

router.post('/import', (req, res) => {
  if (looksLikeFixtureCsv(req.body.csv)) return createLeagueFromFixtures(req, res);
  const csv = parseRosterCsv(req.body.csv);
  const { errors: leagueErrors, value } = parseLeagueInput({ ...req.body, num_teams: String(csv.teams.length) });
  // The team-count message is already covered by the CSV check, so don't show it twice.
  const errors = [...csv.errors, ...leagueErrors.filter((e) => !/number of teams/i.test(e))];
  if (errors.length) return fail(res, errors.join(' '));
  res.redirect(`/admin/league/${createLeagueFromRoster(db, value, csv.teams)}/teams`);
});

// ---------- Hide / show a league on the public site ----------

router.post('/league/:id/visibility', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  db.prepare('UPDATE leagues SET hidden = ? WHERE id = ?').run(req.body.hidden === '1' ? 1 : 0, league.id);
  res.redirect('/admin');
});

// ---------- Delete a league ----------

router.get('/league/:id/delete', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  res.render('admin/delete-league', { league });
});

router.post('/league/:id/delete', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (String(req.body.confirm_name ?? '').trim() !== league.name) {
    return fail(res, 'The name you typed did not match, so nothing was deleted.');
  }
  if (!safetyBackup(res, 'delete')) return;
  db.prepare('DELETE FROM leagues WHERE id = ?').run(league.id); // teams, players, matches, pages cascade
  res.redirect('/admin');
});

// ---------- Teams & rosters ----------

router.get('/league/:id/teams', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');

  const teams = getTeams(db, league.id).map((team) => ({
    ...team,
    players: getPlayers(db, team.id),
  }));

  res.render('admin/teams', { league, teams, playerLine });
});

router.post('/league/:id/teams/:teamId', (req, res) => {
  const name = String(req.body.name ?? '').trim();
  const kit = String(req.body.kit_colour ?? '').trim();
  if (!name || name.length > 60) return fail(res, 'Team name is required (max 60 characters).');
  if (kit.length > 30) return fail(res, 'Kit colour is too long (max 30 characters).');

  // The whole roster can be saved in one go: one name per line (a pasted list works).
  let players = null;
  if (req.body.players !== undefined) {
    const parsed = parsePlayerList(req.body.players);
    if (parsed.errors.length) return fail(res, `${name}: ${parsed.errors.join(' ')} Nothing was saved.`);
    players = parsed.names;
  }

  const teamId = Number(req.params.teamId);
  const leagueId = Number(req.params.id);
  if (!teamInLeague(teamId, leagueId)) return res.status(404).render('404');

  db.prepare('UPDATE teams SET name = ?, kit_colour = ? WHERE id = ? AND league_id = ?').run(
    name,
    kit || null,
    teamId,
    leagueId
  );
  if (players) replaceRoster(db, teamId, players);
  res.redirect(`/admin/league/${req.params.id}/teams`);
});

// ---------- Paste every team at once (with a preview before anything changes) ----------

function readRosterPaste(body) {
  const format = body.format === 'blocks' ? 'blocks' : 'csv';
  const text = String(body.text ?? '');
  const replace = body.replace === 'on';
  if (format === 'csv' && looksLikeFixtureCsv(text)) {
    return {
      form: { text, format, replace },
      teams: [],
      errors: ['This looks like a fixture list (dates, times, home and away), not a list of players. Load it from the league\'s Schedule page with "Import fixtures from a file".'],
    };
  }
  const parsed = format === 'blocks' ? parseBlocks(text) : parseRosterCsv(text, { checkTeamCount: false });
  const errors = [...parsed.errors];
  if (errors.length === 0 && parsed.teams.length === 0) errors.push('Nothing to import - paste at least one team.');
  return { form: { text, format, replace }, teams: parsed.teams, errors };
}

router.get('/league/:id/roster-import', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  res.render('admin/roster-import', { league, form: { text: '', format: 'csv', replace: false }, errors: [], plan: null });
});

router.post('/league/:id/roster-import/preview', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const paste = readRosterPaste(req.body);
  const plan = paste.errors.length ? null : planRosterImport(db, league.id, paste.teams, { replace: paste.form.replace });
  const errors = [...paste.errors, ...(plan ? plan.errors : [])];
  res.render('admin/roster-import', { league, form: paste.form, errors, plan: errors.length ? null : plan });
});

router.post('/league/:id/roster-import/confirm', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  // The plan is worked out again here from the pasted text - the browser's idea of it is never trusted.
  const paste = readRosterPaste(req.body);
  const plan = paste.errors.length ? null : planRosterImport(db, league.id, paste.teams, { replace: paste.form.replace });
  const errors = [...paste.errors, ...(plan ? plan.errors : [])];
  if (errors.length) return res.render('admin/roster-import', { league, form: paste.form, errors, plan: null });
  if (!safetyBackup(res, 'roster-import')) return;
  applyRosterImport(db, plan);
  res.redirect(`/admin/league/${league.id}/teams`);
});

router.post('/league/:id/teams/:teamId/players', (req, res) => {
  const name = String(req.body.name ?? '').trim();
  if (name.length > 60) return fail(res, 'Player name is too long (max 60 characters).');
  if (name && teamInLeague(Number(req.params.teamId), Number(req.params.id))) {
    const { name: base, captain } = splitCaptain(name);
    db.prepare('INSERT INTO players (team_id, name, is_captain) VALUES (?, ?, ?)').run(
      Number(req.params.teamId),
      base,
      captain ? 1 : 0
    );
  }
  res.redirect(`/admin/league/${req.params.id}/teams`);
});

router.post('/league/:id/teams/:teamId/players/:playerId', (req, res) => {
  const name = String(req.body.name ?? '').trim();
  if (!name) return fail(res, 'A player needs a name (use remove to delete them).');
  if (name.length > 60) return fail(res, 'Player name is too long (max 60 characters).');
  if (teamInLeague(Number(req.params.teamId), Number(req.params.id))) {
    const { name: base, captain } = splitCaptain(name);
    db.prepare('UPDATE players SET name = ?, is_captain = ? WHERE id = ? AND team_id = ?').run(
      base,
      captain ? 1 : 0,
      Number(req.params.playerId),
      Number(req.params.teamId)
    );
  }
  res.redirect(`/admin/league/${req.params.id}/teams`);
});

router.post('/league/:id/teams/:teamId/players/:playerId/delete', (req, res) => {
  if (teamInLeague(Number(req.params.teamId), Number(req.params.id))) {
    db.prepare('DELETE FROM players WHERE id = ? AND team_id = ?').run(
      Number(req.params.playerId),
      Number(req.params.teamId)
    );
  }
  res.redirect(`/admin/league/${req.params.id}/teams`);
});

// ---------- Schedule generation ----------

router.get('/league/:id/schedule', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');

  const groupRounds = getRoundsWithMatches(db, league.id, 'group');
  const pitches = getPitches(db);
  // Match nights that still have rounds to play (they can be moved to another date).
  const movableNights = groupRounds
    .filter((r) => r.matches.some((m) => m.status !== 'played'))
    .reduce((nights, r) => {
      let night = nights.find((n) => n.week === r.week_number);
      if (!night) nights.push((night = { week: r.week_number, date: r.date, rounds: [] }));
      night.rounds.push(r.round_number);
      return nights;
    }, []);

  res.render('admin/schedule', { league, groupRounds, pitches, stats: scheduleStats(league.id), movableNights, saved: req.query.saved || '' });
});

// Postpone / move a match night: every round of that week that still has games to play goes to a new date
// (and, optionally, a new first kickoff time). Played rounds stay where they are.
router.post('/league/:id/schedule/move-night', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const week = Number.parseInt(req.body.week, 10);
  const date = String(req.body.date ?? '').trim();
  const time = String(req.body.time ?? '').trim();
  if (!isValidDate(date)) return fail(res, 'Choose the new date for that night.');
  if (time && !isValidTime(time)) return fail(res, 'The kickoff time must be a valid time (or leave it blank to keep the times).');

  const rounds = db
    .prepare(
      `SELECT r.* FROM rounds r
       WHERE r.league_id = ? AND r.stage = 'group' AND r.week_number = ?
         AND EXISTS (SELECT 1 FROM matches m WHERE m.round_id = r.id AND m.status != 'played')
       ORDER BY r.round_number`
    )
    .all(league.id, week);
  if (rounds.length === 0) return fail(res, 'That week has no rounds left to play, so there is nothing to move.');
  if (!safetyBackup(res, 'move-night')) return;

  const update = db.prepare(
    `UPDATE rounds SET date = ?, kickoff_time = ?,
       postponed_from = CASE WHEN date != ? THEN COALESCE(postponed_from, date) ELSE postponed_from END WHERE id = ?`
  );
  db.transaction(() => {
    rounds.forEach((r, i) => {
      const kickoff = time ? addMinutes(time, i * (league.slot_minutes || 15)) : r.kickoff_time;
      update.run(date, kickoff, date, r.id);
    });
  })();
  res.redirect(`/admin/league/${league.id}/schedule?saved=moved`);
});

// The newest extra round, if it can still be taken back (no results in it): so it can be drawn again later.
function removableExtraRound(leagueId) {
  const last = db.prepare("SELECT * FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number DESC LIMIT 1").get(leagueId);
  if (!last) return null;
  const ms = db.prepare('SELECT status, bracket_slot FROM matches WHERE round_id = ?').all(last.id);
  return ms.length > 0 && ms.every((m) => m.bracket_slot === 'extra' && m.status !== 'played') ? last : null;
}

router.post('/league/:id/remove-extra-round', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const round = removableExtraRound(league.id);
  if (!round) return fail(res, 'There is no extra round that can be removed: it has to be the newest round, added with "Add an extra league round", with no results in it.');
  if (scheduleStats(league.id).knockoutRounds > 0) return fail(res, 'The finals have been drawn, so the league rounds are locked.');
  if (!safetyBackup(res, 'remove-extra-round')) return;
  db.transaction(() => {
    db.prepare('DELETE FROM matches WHERE round_id = ?').run(round.id);
    db.prepare('DELETE FROM rounds WHERE id = ?').run(round.id);
  })();
  res.redirect(`/admin/league/${league.id}/results`);
});

// An extra league round (counts in the table), paired from the top of the table: 1v2, 3v4 ...
router.post('/league/:id/add-league-round', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const back = `/admin/league/${league.id}/results`;
  if (scheduleStats(league.id).knockoutRounds > 0) return fail(res, 'The finals have already been drawn, so no more league rounds can be added. Reset them first if you need to.');
  const date = String(req.body.date ?? '').trim();
  const time = String(req.body.time ?? '').trim();
  if (!isValidDate(date)) return fail(res, 'Choose the date for the extra round.');
  if (time && !isValidTime(time)) return fail(res, 'The kickoff time must be a valid time (or leave it blank).');

  const standings = computeStandings(db, league.id);
  const pitchIds = getPitches(db).slice(0, league.num_pitches).map((p) => p.id);
  if (standings.length < 2 || standings.length % 2 !== 0) return fail(res, 'An extra round needs an even number of teams.');
  if (pitchIds.length < standings.length / 2) return fail(res, `An extra round for ${standings.length} teams needs ${standings.length / 2} pitches.`);

  const last = db
    .prepare("SELECT round_number, week_number, date, kickoff_time FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number DESC LIMIT 1")
    .get(league.id);
  const sameNight = db.prepare("SELECT week_number FROM rounds WHERE league_id = ? AND stage = 'group' AND date = ? LIMIT 1").get(league.id, date);
  const kickoffTime = time || (date === last.date ? addMinutes(last.kickoff_time || '17:00', league.slot_minutes || 15) : league.kickoff_start_time || '17:00');
  const roundNumber = last.round_number + 1;
  const weekNumber = sameNight ? sameNight.week_number : last.week_number + 1;
  let rounds;
  const repeatNo = Number.parseInt(req.body.repeat, 10);
  if (Number.isInteger(repeatNo) && repeatNo > 0) {
    // Repeat an earlier round: the same matches (same home and away), moved to the new night.
    const source = db.prepare("SELECT id FROM rounds WHERE league_id = ? AND stage = 'group' AND round_number = ?").get(league.id, repeatNo);
    if (!source) return fail(res, `Round ${repeatNo} isn't one of this league's rounds.`);
    const original = db
      .prepare('SELECT home_team_id, away_team_id, pitch_id FROM matches WHERE round_id = ? ORDER BY pitch_id, id')
      .all(source.id);
    // the round just before this one on the same night, so no team is left on the same pitch twice running
    const before = db
      .prepare("SELECT id FROM rounds WHERE league_id = ? AND stage = 'group' AND date = ? ORDER BY round_number DESC LIMIT 1")
      .get(league.id, date);
    const previousPitch = new Map();
    if (before) {
      for (const m of db.prepare('SELECT home_team_id, away_team_id, pitch_id FROM matches WHERE round_id = ?').all(before.id)) {
        previousPitch.set(m.home_team_id, m.pitch_id);
        previousPitch.set(m.away_team_id, m.pitch_id);
      }
    }
    const pitches = chooseRepeatPitches(original.map((m) => [m.home_team_id, m.away_team_id]), original.map((m) => m.pitch_id), pitchIds, previousPitch);
    rounds = [{
      roundNumber,
      weekNumber,
      stage: 'group',
      date,
      kickoffTime,
      matches: original.map((m, i) => ({ homeTeamId: m.home_team_id, awayTeamId: m.away_team_id, pitchId: pitches[i], bracketSlot: 'extra' })),
    }];
  } else {
    rounds = generateTableRound({
      rankedTeamIds: standings.map((s) => s.teamId),
      pitchIds,
      roundNumber,
      weekNumber,
      date,
      kickoffTime,
    });
  }
  if (!safetyBackup(res, 'extra-round')) return;
  insertFinalsRounds(db, league.id, rounds);
  res.redirect(back);
});

router.post('/league/:id/schedule/generate', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');

  const { errors, value } = parseScheduleInput(req.body);
  if (errors.length) return fail(res, errors.join(' '));

  const teams = getTeams(db, league.id);
  const pitches = getPitches(db).slice(0, league.num_pitches);
  if (teams.length < 2 || teams.length % 2 !== 0) {
    return fail(res, 'A schedule needs an even number of teams (at least 2).');
  }
  if (pitches.length === 0) return fail(res, 'No pitches are set up.');
  const shortfall = pitchShortfallMessage(teams.length, pitches.length);
  if (shortfall) return fail(res, shortfall);

  // Regenerating wipes every match, result and bracket: needs the league name typed as confirmation.
  const existing = scheduleStats(league.id);
  if (existing.played > 0 || existing.knockoutRounds > 0) {
    if (String(req.body.confirm_name ?? '').trim() !== league.name) {
      return fail(
        res,
        `Regenerating would delete ${existing.played} result${existing.played === 1 ? '' : 's'}` +
          `${existing.knockoutRounds ? ' and the finals brackets' : ''}. ` +
          'Nothing was changed. To go ahead, type the league name exactly in the confirmation box.'
      );
    }
  }
  if (existing.rounds > 0 && !safetyBackup(res, 'regenerate')) return;

  const schedule = generateGroupStageSchedule({
    teamIds: teams.map((t) => t.id),
    pitchIds: pitches.map((p) => p.id),
    roundsPerWeek: league.rounds_per_week,
    startDate: value.startDate,
    kickoffStartTime: value.kickoffStartTime,
    slotMinutes: value.slotMinutes,
  });

  const insertRound = db.prepare(
    `INSERT INTO rounds (league_id, round_number, week_number, stage, date, kickoff_time)
     VALUES (?, ?, ?, 'group', ?, ?)`
  );
  const insertMatch = db.prepare(
    `INSERT INTO matches (round_id, pitch_id, home_team_id, away_team_id)
     VALUES (?, ?, ?, ?)`
  );

  const persist = db.transaction(() => {
    // Clear any previously generated schedule (e.g. re-generating), knockouts included.
    db.prepare(
      `DELETE FROM matches WHERE round_id IN (SELECT id FROM rounds WHERE league_id = ?)`
    ).run(league.id);
    db.prepare('DELETE FROM rounds WHERE league_id = ?').run(league.id);
    db.prepare('DELETE FROM tie_breaks WHERE league_id = ?').run(league.id);
    db.prepare('DELETE FROM result_log WHERE league_id = ?').run(league.id);

    for (const round of schedule) {
      const roundInfo = insertRound.run(
        league.id,
        round.roundNumber,
        round.weekNumber,
        round.date,
        round.kickoffTime
      );
      for (const match of round.matches) {
        insertMatch.run(roundInfo.lastInsertRowid, match.pitchId, match.homeTeamId, match.awayTeamId);
      }
    }

    db.prepare(
      `UPDATE leagues SET status = 'in_progress', start_date = ?, kickoff_start_time = ?, slot_minutes = ?
       WHERE id = ?`
    ).run(value.startDate, value.kickoffStartTime, value.slotMinutes, league.id);
  });
  persist();

  res.redirect(`/admin/league/${league.id}/schedule`);
});

// ---------- Load a ready-made draw (fixture list) ----------

function readFixturePaste(body, league) {
  const text = String(body.text ?? '');
  const parsed = parseFixtureCsv(text);
  const plan = parsed.errors.length ? null : planFixtureImport(db, league, parsed.rows);
  const errors = [...parsed.errors, ...(plan ? plan.errors : [])];
  return { form: { text }, errors, plan: errors.length ? null : plan };
}

router.get('/league/:id/fixture-import', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  res.render('admin/fixture-import', { league, form: { text: '' }, errors: [], plan: null, stats: scheduleStats(league.id) });
});

router.post('/league/:id/fixture-import/preview', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const result = readFixturePaste(req.body, league);
  res.render('admin/fixture-import', { league, ...result, stats: scheduleStats(league.id) });
});

router.post('/league/:id/fixture-import/confirm', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  // Worked out again from the pasted text - the browser's idea of the plan is never trusted.
  const result = readFixturePaste(req.body, league);
  const stats = scheduleStats(league.id);
  if (result.errors.length) return res.render('admin/fixture-import', { league, ...result, stats });
  if (stats.played > 0 || stats.knockoutRounds > 0) {
    if (String(req.body.confirm_name ?? '').trim() !== league.name) {
      return fail(
        res,
        `Importing would delete ${stats.played} result${stats.played === 1 ? '' : 's'}` +
          `${stats.knockoutRounds ? ' and the finals brackets' : ''}. ` +
          'Nothing was changed. To go ahead, type the league name exactly in the confirmation box.'
      );
    }
  }
  if (stats.rounds > 0 && !safetyBackup(res, 'fixture-import')) return;
  applyFixtureImport(db, league, result.plan);
  res.redirect(`/admin/league/${league.id}/schedule`);
});

// ---------- Results entry ----------

router.get('/league/:id/results', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');

  const weekNumbers = getWeekNumbers(db, league.id);
  // Tabs: the group weeks, plus a "Finals" tab for a night that has only finals on it (as on the public Matches page).
  const tabs = getFixtureWeeks(db, league.id, league.finals_format);
  const wanted = tabs.find((t) => t.key === String(req.query.week)) || getDefaultFixtureTab(tabs);
  const finalsTab = wanted && wanted.finalsOnly ? wanted : null;
  const selectedWeek = finalsTab ? null : pickWeek(wanted ? String(wanted.week) : req.query.week, weekNumbers, getDefaultWeek(db, league.id));
  const rounds = selectedWeek ? getRoundsForWeek(db, league.id, selectedWeek) : [];
  // finals matches on the night being shown (a finals-only night, or finals played after the last league round)
  const nightWeek = finalsTab ? (finalsTab.placeholder ? null : finalsTab.week) : selectedWeek;
  const nightFinals = nightWeek ? getRoundsForFixtureWeek(db, league.id, nightWeek).filter((r) => r.stage !== 'group') : [];
  const standings = computeStandings(db, league.id);
  const stageComplete = groupStageComplete(db, league.id);
  const teams = getTeams(db, league.id);

  const cupRounds = getRoundsWithMatches(db, league.id, 'cup');
  const plateRounds = getRoundsWithMatches(db, league.id, 'plate');
  const bowlRounds = getRoundsWithMatches(db, league.id, 'bowl');
  const finalsGroups = isRoundRobinFirst(league) ? getFinalsGroups(db, league.id) : [];
  const removableExtra = removableExtraRound(league.id);
  const repeatChoices = db
    .prepare(
      `SELECT r.round_number, r.date FROM rounds r
       WHERE r.league_id = ? AND r.stage = 'group'
         AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.round_id = r.id AND m.bracket_slot = 'extra')
       ORDER BY r.round_number`
    )
    .all(league.id);
  const finalsState = isRoundRobinFirst(league) ? getFinalsState(db, league.id, finalsGroups) : null;

  res.render('admin/results', {
    league,
    weekNumbers,
    tabs,
    finalsTab,
    nightFinals,
    selectedWeek,
    rounds,
    standings,
    stageComplete,
    teams,
    cupRounds,
    plateRounds,
    bowlRounds,
    finalsGroups,
    finalsState,
    removableExtra,
    repeatChoices,
    tieBlocks: getOpenTieBlocks(db, league.id, standings),
    missed: missedResults(league.id),
    groupLocked: cupRounds.length > 0 || plateRounds.length > 0 || bowlRounds.length > 0,
  });
});

router.post('/league/:id/results/match/:matchId', (req, res) => {
  const match = getMatchForLeague(Number(req.params.matchId), Number(req.params.id));
  if (!match || match.stage !== 'group') return res.status(404).render('404');
  if (groupResultsLocked(Number(req.params.id))) return fail(res, GROUP_LOCKED_MESSAGE);

  const homeScore = parseScore(req.body.home_score);
  const awayScore = parseScore(req.body.away_score);
  if (homeScore === null || awayScore === null) {
    return fail(res, 'Scores must be whole numbers between 0 and 99.');
  }

  saveScore(db, match.id, homeScore, awayScore, null, actor(req));
  res.redirect(`/admin/league/${req.params.id}/results?week=${match.week_number}#round-${match.round_id}`);
});

// ---------- Postponed (rained-off) night ----------

function renderPostpone(res, league, { night, perNight, plan = null, errors = [], done = null } = {}) {
  const nights = postponableNights(db, league.id);
  res.render('admin/postpone', {
    league,
    nights,
    night: night || nights[0] || '',
    perNight: perNight || league.rounds_per_week + 1,
    plan,
    errors,
    done,
    undo: getUndo(db, league.id),
  });
}

router.get('/league/:id/postpone', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (!req.query.night) return renderPostpone(res, league, { done: req.query.done || null });
  const perNight = Number.parseInt(req.query.per_night, 10);
  const plan = planPostpone(db, league, String(req.query.night), perNight);
  if (plan.error) return renderPostpone(res, league, { night: req.query.night, perNight, errors: [plan.error] });
  renderPostpone(res, league, { night: plan.night, perNight, plan });
});

router.post('/league/:id/postpone', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const perNight = Number.parseInt(req.body.per_night, 10);
  const plan = planPostpone(db, league, String(req.body.night ?? ''), perNight);
  if (plan.error) return renderPostpone(res, league, { night: req.body.night, perNight, errors: [plan.error] });
  if (!safetyBackup(res, 'postpone')) return;
  applyPostpone(db, league, plan);
  res.redirect(`/admin/league/${league.id}/postpone?done=moved`);
});

router.post('/league/:id/postpone/undo', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (!getUndo(db, league.id)) return res.redirect(`/admin/league/${league.id}/postpone`);
  if (!safetyBackup(res, 'postpone-undo')) return;
  const result = undoPostpone(db, league);
  if (result.error) return renderPostpone(res, league, { errors: [result.error] });
  res.redirect(`/admin/league/${league.id}/postpone?done=undone`);
});

// One form per round: all of a round's scores in a single Save (and a per-match Clear).
router.post('/league/:id/results/round/:roundId', (req, res) => {
  const leagueId = Number(req.params.id);
  const round = db
    .prepare('SELECT * FROM rounds WHERE id = ? AND league_id = ?')
    .get(Number(req.params.roundId), leagueId);
  if (!round || round.stage !== 'group') return res.status(404).render('404');
  if (groupResultsLocked(leagueId)) return fail(res, GROUP_LOCKED_MESSAGE);

  const matches = db
    .prepare(
      `SELECT m.*, ht.name AS home_name, at.name AS away_name
       FROM matches m
       LEFT JOIN teams ht ON ht.id = m.home_team_id
       LEFT JOIN teams at ON at.id = m.away_team_id
       WHERE m.round_id = ? ORDER BY m.pitch_id, m.id`
    )
    .all(round.id);
  const back = `/admin/league/${leagueId}/results?week=${round.week_number}#round-${round.id}`;

  // "Clear" on one match
  if (req.body.clear !== undefined && req.body.clear !== '') {
    const target = matches.find((m) => String(m.id) === String(req.body.clear));
    if (!target) return res.status(404).render('404');
    clearScore(db, target.id, actor(req));
    return res.redirect(back);
  }

  // Validate the whole round before writing anything: both scores or neither, for every match.
  const toSave = [];
  const problems = [];
  for (const m of matches) {
    const rawHome = String(req.body[`home_${m.id}`] ?? '').trim();
    const rawAway = String(req.body[`away_${m.id}`] ?? '').trim();
    const label = `${m.home_name} v ${m.away_name}`;
    if (rawHome === '' && rawAway === '') continue; // nothing entered for this match
    if (rawHome === '' || rawAway === '') {
      problems.push(`${label}: enter both scores, or leave both blank.`);
      continue;
    }
    const homeScore = parseScore(rawHome);
    const awayScore = parseScore(rawAway);
    if (homeScore === null || awayScore === null) {
      problems.push(`${label}: scores must be whole numbers between 0 and 99.`);
      continue;
    }
    toSave.push({ id: m.id, homeScore, awayScore });
  }
  if (problems.length) return fail(res, `${problems.join(' ')} Nothing in this round was saved.`);

  db.transaction(() => {
    for (const s of toSave) saveScore(db, s.id, s.homeScore, s.awayScore, null, actor(req));
  })();
  res.redirect(back);
});

router.post('/league/:id/tie-break', (req, res) => {
  const stage = ['cup', 'plate', 'bowl'].includes(req.body.stage) ? req.body.stage : 'group';
  if (stage === 'group' && groupResultsLocked(Number(req.params.id))) return fail(res, GROUP_LOCKED_MESSAGE);
  if (stage !== 'group' && finalsKnockoutsDrawn(Number(req.params.id))) {
    return fail(res, 'The knockouts have been drawn from this table, so its order is locked. Use "Reset the knockouts" first.');
  }
  const leagueId = Number(req.params.id);
  const a = Number(req.body.team_a_id);
  const b = Number(req.body.team_b_id);
  const winner = Number(req.body.winner_team_id);

  if (!teamInLeague(a, leagueId) || !teamInLeague(b, leagueId) || a === b) {
    return fail(res, 'Pick two different teams from this league.');
  }
  if (winner !== a && winner !== b) {
    return fail(res, 'The shootout winner must be one of the two teams.');
  }

  db.prepare(
    `DELETE FROM tie_breaks WHERE league_id = ? AND stage = ?
       AND ((team_a_id = ? AND team_b_id = ?) OR (team_a_id = ? AND team_b_id = ?))`
  ).run(leagueId, stage, a, b, b, a);
  db.prepare(
    'INSERT INTO tie_breaks (league_id, team_a_id, team_b_id, winner_team_id, stage) VALUES (?, ?, ?, ?, ?)'
  ).run(leagueId, a, b, winner, stage);
  res.redirect(`/admin/league/${leagueId}/results`);
});

// ---------- Knockouts ----------

router.post('/league/:id/generate-knockouts', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (isRoundRobinFirst(league) || isPlacementFinal(league) || isKnockout8(league)) return res.redirect(`/admin/league/${league.id}/results`);

  const alreadyGenerated = db
    .prepare("SELECT COUNT(*) AS c FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')")
    .get(league.id).c;
  if (alreadyGenerated > 0 || !groupStageComplete(db, league.id)) {
    return res.redirect(`/admin/league/${league.id}/results`);
  }

  const standings = computeStandings(db, league.id);
  // 4 teams in each bracket (8 to 11 teams in the league), or 6 in each from 12 teams up.
  const threeGroups = isThreeGroupFinals(league);
  const size = bracketSize(standings.length);
  if (threeGroups && standings.length !== 12) {
    return fail(res, 'Cup / Plate / Bowl finals need exactly 12 teams in the league (three groups of 4).');
  }
  if (!threeGroups && standings.length < 2 * size) {
    return fail(res, 'Cup/Plate knockouts need at least 8 teams in the league.');
  }

  // Any open tie changes who is seeded where (not just the Cup/Plate split), so settle them all first.
  const openTies = standings.filter((s) => s.tied && !s.tieResolved);
  if (openTies.length > 0) {
    return fail(
      res,
      `${openTies.length} teams are still tied on points and goal difference (${openTies.map((t) => t.name).join(', ')}). ` +
        'Record the shootout results on the Results page first, then draw the brackets.'
    );
  }

  const cupTeams = standings.slice(0, size).map((s) => s.teamId);
  const plateTeams = standings.slice(size, size * 2).map((s) => s.teamId);
  const groupsOfFour = [0, 4, 8].map((from) => standings.slice(from, from + 4).map((s) => s.teamId));
  const pitchIds = getPitches(db)
    .slice(0, league.num_pitches)
    .map((p) => p.id);
  if (pitchIds.length < 2) return fail(res, 'Cup/Plate knockouts need at least 2 pitches.');

  const lastGroupRound = db
    .prepare("SELECT MAX(round_number) AS n FROM rounds WHERE league_id = ? AND stage = 'group'")
    .get(league.id).n;
  const lastGroupWeek = db
    .prepare("SELECT MAX(week_number) AS n FROM rounds WHERE league_id = ? AND stage = 'group'")
    .get(league.id).n;
  // The night after the last group night (follows the real round dates, not just start_date + weeks).
  const lastGroupDate = db
    .prepare("SELECT MAX(date) AS d FROM rounds WHERE league_id = ? AND stage = 'group'")
    .get(league.id).d;
  const knockoutDate = addDays(lastGroupDate || league.start_date, 7);
  const kickoffTime = league.kickoff_start_time || '17:00';
  const slotMinutes = league.slot_minutes || 45;

  const when = {
    roundNumberStart: lastGroupRound + 1,
    weekNumber: lastGroupWeek + 1,
    date: knockoutDate,
    kickoffStartTime: kickoffTime,
    slotMinutes,
  };
  const knockoutRounds = threeGroups
    ? generateCupPlateBowl({ groups: groupsOfFour, pitchIds, ...when })
    : generateCupAndPlate({ cupTeamIds: cupTeams, plateTeamIds: plateTeams, pitchIds, ...when });

  if (!safetyBackup(res, 'knockouts')) return;

  const insertRound = db.prepare(
    `INSERT INTO rounds (league_id, round_number, week_number, stage, date, kickoff_time)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const insertMatch = db.prepare(
    `INSERT INTO matches (round_id, pitch_id, home_team_id, away_team_id, bracket_slot)
     VALUES (?, ?, ?, ?, ?)`
  );

  const persist = db.transaction(() => {
    for (const round of knockoutRounds) {
      const roundInfo = insertRound.run(
        league.id,
        round.roundNumber,
        round.weekNumber,
        round.stage,
        round.date,
        round.kickoffTime
      );
      for (const match of round.matches) {
        insertMatch.run(
          roundInfo.lastInsertRowid,
          match.pitchId,
          match.homeTeamId,
          match.awayTeamId,
          match.bracketSlot
        );
      }
    }
    db.prepare("UPDATE leagues SET status = 'in_progress' WHERE id = ?").run(league.id);
  });
  persist();

  res.redirect(`/admin/league/${league.id}/results`);
});

// "Everyone keeps playing": quarter-finals 1v8, 2v7, 3v6, 4v5 on the same night straight after the last league round, then
// semi-finals and finals a week later (those start with no teams and fill in as results go in).
router.post('/league/:id/generate-knockout8', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const back = `/admin/league/${league.id}/results`;
  if (!isKnockout8(league)) return res.redirect(back);
  const already = db.prepare("SELECT COUNT(*) AS c FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')").get(league.id).c;
  if (already > 0 || !groupStageComplete(db, league.id)) return res.redirect(back);

  const standings = computeStandings(db, league.id);
  if (standings.length !== 8) return fail(res, 'This finals format needs exactly 8 teams in the league.');
  const openTies = standings.filter((s) => s.tied && !s.tieResolved);
  if (openTies.length > 0) {
    return fail(res, `${openTies.length} teams are still tied on points and goal difference (${openTies.map((t) => t.name).join(', ')}). Record the shootout results on the Results page first, because the order decides who plays who.`);
  }
  const pitchIds = getPitches(db).slice(0, league.num_pitches).map((p) => p.id);
  if (pitchIds.length < 4) return fail(res, 'This finals format needs 4 pitches.');

  const last = db
    .prepare("SELECT round_number, week_number, date, kickoff_time FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number DESC LIMIT 1")
    .get(league.id);
  const slotMinutes = league.slot_minutes || 15;
  const rounds = generateKnockout8({
    rankedTeamIds: standings.map((s) => s.teamId),
    pitchIds,
    roundNumberStart: last.round_number + 1,
    weekNumber: last.week_number,
    qfDate: last.date,
    qfTime: addMinutes(last.kickoff_time || league.kickoff_start_time || '17:00', slotMinutes),
    nextDate: addDays(last.date, 7),
    nextTime: league.kickoff_start_time || '17:00',
    slotMinutes,
    addMinutes,
  });
  if (!safetyBackup(res, 'knockout8')) return;
  insertFinalsRounds(db, league.id, rounds);
  res.redirect(back);
});

// Final round: pair the finished group table off from the top (1v2, 3v4 ...) in one more round, straight after the
// last group round on the same night.
router.post('/league/:id/generate-final-round', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const back = `/admin/league/${league.id}/results`;
  if (!isPlacementFinal(league)) return res.redirect(back);
  const already = db.prepare("SELECT COUNT(*) AS c FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')").get(league.id).c;
  if (already > 0 || !groupStageComplete(db, league.id)) return res.redirect(back);

  const standings = computeStandings(db, league.id);
  const openTies = standings.filter((s) => s.tied && !s.tieResolved);
  if (openTies.length > 0) {
    return fail(res, `${openTies.length} teams are still tied on points and goal difference (${openTies.map((t) => t.name).join(', ')}). Record the shootout results on the Results page first, then draw the final round.`);
  }
  const pitchIds = getPitches(db).slice(0, league.num_pitches).map((p) => p.id);
  if (pitchIds.length < standings.length / 2) return fail(res, `The final round for ${standings.length} teams needs ${standings.length / 2} pitches.`);

  const last = db
    .prepare("SELECT round_number, week_number, date, kickoff_time FROM rounds WHERE league_id = ? AND stage = 'group' ORDER BY round_number DESC LIMIT 1")
    .get(league.id);
  const rounds = generatePlacementRound({
    rankedTeamIds: standings.map((s) => s.teamId),
    pitchIds,
    roundNumber: last.round_number + 1,
    weekNumber: last.week_number,
    date: last.date,
    kickoffTime: addMinutes(last.kickoff_time || league.kickoff_start_time || '17:00', league.slot_minutes || 15),
  });
  if (!safetyBackup(res, 'final-round')) return;
  insertFinalsRounds(db, league.id, rounds);
  res.redirect(back);
});

// Round-robin-first finals, step 1: draw the three groups of 4 from the final group-stage table.
router.post('/league/:id/generate-finals-groups', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const back = `/admin/league/${league.id}/results`;
  if (!isRoundRobinFirst(league)) return res.redirect(back);
  const already = db.prepare("SELECT COUNT(*) AS c FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')").get(league.id).c;
  if (already > 0 || !groupStageComplete(db, league.id)) return res.redirect(back);

  const plan = planFinalsGroups(db, league);
  if (plan.error) return fail(res, plan.error);
  if (!safetyBackup(res, 'finals-groups')) return;
  insertFinalsRounds(db, league.id, plan.rounds);
  res.redirect(back);
});

// Round-robin-first finals, step 2: the knockouts (1v4, 2v3, then the Grand Final) from the three mini tables.
router.post('/league/:id/generate-finals-knockouts', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const back = `/admin/league/${league.id}/results`;
  if (!isRoundRobinFirst(league)) return res.redirect(back);
  const state = getFinalsState(db, league.id);
  if (state.knockoutsDrawn || !state.roundRobinsComplete) return res.redirect(back);

  const plan = planFinalsKnockouts(db, league);
  if (plan.error) return fail(res, plan.error);
  if (!safetyBackup(res, 'finals-knockouts')) return;
  insertFinalsRounds(db, league.id, plan.rounds);
  res.redirect(back);
});

/** True once the knockouts (semi-finals / final) of a round-robin-first league have been drawn. */
function finalsKnockoutsDrawn(leagueId) {
  return !!db
    .prepare(
      `SELECT 1 FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE r.league_id = ? AND r.stage IN ('cup', 'plate', 'bowl') AND m.bracket_slot IN ('semi_1', 'semi_2', 'final')`
    )
    .get(leagueId);
}

// Throw only the knockouts away (a round-robin score was wrong), keeping the round-robin results.
router.post('/league/:id/finals-knockouts/reset', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (String(req.body.confirm_name ?? '').trim() !== league.name) {
    return fail(res, 'The name you typed did not match, so the knockouts were not reset.');
  }
  if (!finalsKnockoutsDrawn(league.id)) return res.redirect(`/admin/league/${league.id}/results`);
  if (!safetyBackup(res, 'reset-finals-knockouts')) return;
  db.transaction(() => {
    db.prepare(
      `DELETE FROM matches WHERE bracket_slot IN ('semi_1', 'semi_2', 'final')
         AND round_id IN (SELECT id FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl'))`
    ).run(league.id);
    db.prepare(
      `DELETE FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')
         AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.round_id = rounds.id)`
    ).run(league.id);
    db.prepare("UPDATE leagues SET status = 'in_progress' WHERE id = ?").run(league.id);
  })();
  res.redirect(`/admin/league/${league.id}/results`);
});

router.post('/league/:id/knockout-results/match/:matchId', (req, res) => {
  const leagueId = Number(req.params.id);
  const match = getMatchForLeague(Number(req.params.matchId), leagueId);
  if (!match || match.stage === 'group') return res.status(404).render('404');
  if (!match.home_team_id || !match.away_team_id) {
    return fail(res, 'This match is not set yet - enter the results of the round before it first.');
  }

  const isRoundRobinMatch = match.bracket_slot === 'rr';
  if (isRoundRobinMatch && finalsKnockoutsDrawn(leagueId)) {
    return fail(res, 'The knockouts have been drawn from the round-robin results, so they are locked. Use "Reset the knockouts" on the Results page first.');
  }
  const laterPlayed = playedMatchFedBy(leagueId, match);
  if (laterPlayed) return fail(res, `Clear the ${slotName(laterPlayed.bracket_slot)} first.`);
  const ko8Played = isKo8Slot(match.bracket_slot) ? ko8Dependents(db, leagueId, match).find((d) => d.match.status === 'played') : null;
  if (ko8Played) return fail(res, `Clear the ${ko8Tag(ko8Played.match.bracket_slot)} first.`);

  const homeScore = parseScore(req.body.home_score);
  const awayScore = parseScore(req.body.away_score);
  if (homeScore === null || awayScore === null) {
    return fail(res, 'Scores must be whole numbers between 0 and 99.');
  }

  let penaltyWinnerId = null;
  if (homeScore === awayScore && isPlacementSlot(match.bracket_slot)) {
    // A drawn final-round match is allowed; a shootout winner can be recorded but is not required.
    const picked = Number(req.body.penalty_winner_id);
    if (picked === match.home_team_id || picked === match.away_team_id) penaltyWinnerId = picked;
  } else if (homeScore === awayScore && !isRoundRobinMatch) {
    const picked = Number(req.body.penalty_winner_id);
    if (picked !== match.home_team_id && picked !== match.away_team_id) {
      return fail(res, 'A drawn knockout match needs a shootout winner - pick one and save again.');
    }
    penaltyWinnerId = picked;
  }

  saveScore(db, match.id, homeScore, awayScore, penaltyWinnerId, actor(req));

  tryFillFinal(db, leagueId, match.stage);
  if (isKo8Slot(match.bracket_slot)) fillKnockout8(db, leagueId);
  if (allBracketsComplete(leagueId) || placementComplete(leagueId)) {
    db.prepare("UPDATE leagues SET status = 'complete' WHERE id = ?").run(leagueId);
  }

  res.redirect(`/admin/league/${leagueId}/results#round-${match.round_id}`);
});

// Read-only history of score changes (latest 100).
router.get('/league/:id/log', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const entries = db
    .prepare(
      `SELECT l.*, r.round_number, r.stage, m.bracket_slot, ht.name AS home_name, at.name AS away_name
       FROM result_log l
       JOIN matches m ON m.id = l.match_id
       JOIN rounds r ON r.id = m.round_id
       LEFT JOIN teams ht ON ht.id = m.home_team_id
       LEFT JOIN teams at ON at.id = m.away_team_id
       WHERE l.league_id = ?
       ORDER BY l.id DESC LIMIT 100`
    )
    .all(league.id)
    .map((e) => ({
      ...e,
      when: formatNzDateTime(e.at),
      where:
        e.stage === 'group'
          ? `Round ${e.round_number}`
          : matchLabel(e.stage, e.bracket_slot),
      oldText: e.old_status === 'played' ? `${e.old_home}-${e.old_away}` : 'no result',
      newText: e.new_status === 'played' ? `${e.new_home}-${e.new_away}` : 'cleared',
    }));
  res.render('admin/log', { league, entries });
});

// Throw the finals brackets away (e.g. a group score turns out to be wrong) so they can be drawn again.
router.post('/league/:id/knockouts/reset', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (String(req.body.confirm_name ?? '').trim() !== league.name) {
    return fail(res, 'The name you typed did not match, so the brackets were not reset.');
  }
  if (!groupResultsLocked(league.id)) return res.redirect(`/admin/league/${league.id}/results`);
  if (!safetyBackup(res, 'reset-knockouts')) return;

  db.transaction(() => {
    db.prepare(
      "DELETE FROM matches WHERE round_id IN (SELECT id FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl'))"
    ).run(league.id);
    db.prepare("DELETE FROM rounds WHERE league_id = ? AND stage IN ('cup', 'plate', 'bowl')").run(league.id);
    db.prepare("DELETE FROM tie_breaks WHERE league_id = ? AND stage != 'group'").run(league.id);
    db.prepare("UPDATE leagues SET status = 'in_progress' WHERE id = ?").run(league.id);
  })();
  res.redirect(`/admin/league/${league.id}/results`);
});

/** The knockout match that a match feeds its winner into (quarter -> semi, semi -> final), if any. */
function matchFedBy(leagueId, match) {
  const feed = feedOf(match.bracket_slot);
  if (!feed) return null;
  return db
    .prepare(
      `SELECT m.* FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE r.league_id = ? AND r.stage = ? AND m.bracket_slot = ?`
    )
    .get(leagueId, match.stage, feed.slot) || null;
}

function playedMatchFedBy(leagueId, match) {
  const later = matchFedBy(leagueId, match);
  return later && later.status === 'played' ? later : null;
}

// Clear a knockout result. Clearing a quarter or semi also un-sets the (unplayed) match it fed.
router.post('/league/:id/knockout-results/match/:matchId/clear', (req, res) => {
  const leagueId = Number(req.params.id);
  const match = getMatchForLeague(Number(req.params.matchId), leagueId);
  if (!match || match.stage === 'group') return res.status(404).render('404');

  if (match.bracket_slot === 'rr' && finalsKnockoutsDrawn(leagueId)) {
    return fail(res, 'The knockouts have been drawn from the round-robin results, so they are locked. Use "Reset the knockouts" on the Results page first.');
  }
  const later = matchFedBy(leagueId, match);
  if (later && later.status === 'played') {
    return fail(res, `Clear the ${slotName(later.bracket_slot)} first.`);
  }
  const ko8Deps = isKo8Slot(match.bracket_slot) ? ko8Dependents(db, leagueId, match) : [];
  const ko8Played = ko8Deps.find((d) => d.match.status === 'played');
  if (ko8Played) return fail(res, `Clear the ${ko8Tag(ko8Played.match.bracket_slot)} first.`);

  db.transaction(() => {
    clearScore(db, match.id, actor(req));
    // an "everyone plays" match feeds the winner AND the loser onward: take both back out
    for (const d of ko8Deps) db.prepare(`UPDATE matches SET ${d.side} = NULL WHERE id = ?`).run(d.match.id);
    if (later) {
      // A quarter-final feeds one side of its semi; a semi-final feeds both sides of the final.
      const feed = feedOf(match.bracket_slot);
      const clearColumns = later.bracket_slot === 'final' ? 'home_team_id = NULL, away_team_id = NULL' : `${feed.side} = NULL`;
      db.prepare(`UPDATE matches SET ${clearColumns} WHERE id = ?`).run(later.id);
    }
    db.prepare("UPDATE leagues SET status = 'in_progress' WHERE id = ? AND status = 'complete'").run(leagueId);
  })();
  res.redirect(`/admin/league/${leagueId}/results#round-${match.round_id}`);
});

/** A final-round league is finished once every one of its final-round matches has a result. */
function placementComplete(leagueId) {
  const league = getLeague(db, leagueId);
  if (!isPlacementFinal(league) && !isKnockout8(league)) return false;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN m.status = 'played' THEN 1 ELSE 0 END) AS played
       FROM matches m JOIN rounds r ON r.id = m.round_id WHERE r.league_id = ? AND r.stage = 'cup'`
    )
    .get(leagueId);
  return row.total > 0 && row.played === row.total;
}

/** True once there are finals brackets and every match in every one of them (Cup, Plate, Bowl) has been played. */
function allBracketsComplete(leagueId) {
  const rows = db
    .prepare(
      `SELECT r.stage, SUM(CASE WHEN m.status = 'played' THEN 1 ELSE 0 END) AS played, COUNT(*) AS total,
              SUM(CASE WHEN m.bracket_slot = 'final' THEN 1 ELSE 0 END) AS finals
       FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE r.league_id = ? AND r.stage IN ('cup', 'plate', 'bowl')
       GROUP BY r.stage`
    )
    .all(leagueId);
  // (a round-robin-first league has not finished until its knockouts are drawn and played too)
  return rows.length > 0 && rows.every((row) => row.total > 0 && row.played === row.total && row.finals > 0);
}

// ---------- Public menu (which tabs show, their names and order) ----------

router.get('/league/:id/navigation', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  res.render('admin/navigation', { league, tabs: getNavSettings(league), saved: req.query.saved === '1' });
});

router.post('/league/:id/navigation', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const { errors, value } = parseNavInput(req.body);
  if (errors.length) return fail(res, errors.join(' '));
  db.prepare('UPDATE leagues SET nav_tabs = ? WHERE id = ?').run(value, league.id);
  res.redirect(`/admin/league/${league.id}/navigation?saved=1`);
});

// ---------- Finals format (Cup & Plate, or Cup / Plate / Bowl) ----------

function renderFinalsForm(res, league, { saved = false, errors = [] } = {}) {
  const numTeams = db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(league.id).n;
  res.render('admin/finals-format', {
    league,
    numTeams,
    saved,
    errors,
    drawn: scheduleStats(league.id).knockoutRounds > 0,
    blurbText: getFinalsBlurb(league),
    blurbMax: BLURB_MAX,
    blurbIsDefault: !league.finals_blurb,
    defaultBlurb: DEFAULT_BLURB,
  });
}

router.get('/league/:id/finals-format', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  renderFinalsForm(res, league, { saved: req.query.saved === '1' });
});

router.post('/league/:id/finals-format', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const wanted = ['three', 'three_rr', 'placement', 'knockout8'].includes(req.body.format) ? req.body.format : 'standard';
  const numTeams = db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(league.id).n;
  if (scheduleStats(league.id).knockoutRounds > 0) {
    return renderFinalsForm(res, league, { errors: ['The finals have already been drawn, so the format is locked. Reset the brackets on the Results page first if you need to change it.'] });
  }
  if (wanted === 'placement' && (numTeams < 4 || numTeams % 2 !== 0 || league.num_pitches < numTeams / 2)) {
    return renderFinalsForm(res, league, { errors: [`The final round needs an even number of teams (4 or more) and a pitch for every pair. This league has ${numTeams} teams and ${league.num_pitches} pitches.`] });
  }
  if (wanted === 'knockout8' && (numTeams !== 8 || league.num_pitches < 4)) {
    return renderFinalsForm(res, league, { errors: [`This format needs exactly 8 teams and 4 pitches. This league has ${numTeams} teams and ${league.num_pitches} pitches.`] });
  }
  if ((wanted === 'three' || wanted === 'three_rr') && numTeams !== 12) {
    return renderFinalsForm(res, league, { errors: [`Cup / Plate / Bowl needs exactly 12 teams (three groups of 4). This league has ${numTeams}.`] });
  }
  db.prepare('UPDATE leagues SET finals_format = ? WHERE id = ?').run(wanted === 'standard' ? null : wanted, league.id);
  res.redirect(`/admin/league/${league.id}/finals-format?saved=1`);
});

router.post('/league/:id/finals-blurb', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const { errors, value } = parseBlurbInput(req.body, league);
  if (errors.length) return fail(res, errors.join(' '));
  db.prepare('UPDATE leagues SET finals_blurb = ? WHERE id = ?').run(value, league.id);
  res.redirect(`/admin/league/${league.id}/finals-format?saved=1`);
});

// ---------- Standings display (the top / bottom split marker) ----------

function renderSplitForm(res, league, saved, status = 200) {
  const numTeams = db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(league.id).n;
  res.status(status).render('admin/standings-display', {
    league,
    numTeams,
    settings: getSplitSettings(league),
    preview: resolveSplit(league, numTeams, { mode: 'labels', three: false, after: null }),
    previewThirds: resolveSplit(league, numTeams, { mode: 'labels', three: true, after: null, after2: null }),
    saved,
  });
}

router.get('/league/:id/standings-display', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  renderSplitForm(res, league, req.query.saved === '1');
});

router.post('/league/:id/standings-display', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const numTeams = db.prepare('SELECT COUNT(*) AS n FROM teams WHERE league_id = ?').get(league.id).n;
  const { errors, value } = parseSplitInput(req.body, numTeams);
  if (errors.length) return fail(res, errors.join(' '));
  db.prepare('UPDATE leagues SET standings_split = ? WHERE id = ?').run(value, league.id);
  res.redirect(`/admin/league/${league.id}/standings-display?saved=1`);
});

// ---------- Info pages (rules, referee guide, parents...) ----------

router.get('/league/:id/pages', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  res.render('admin/pages', { league, pages: getPages(db, league.id) });
});

router.post('/league/:id/pages/seed', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  if (getPages(db, league.id).length === 0) seedStarterPages(db, league.id);
  res.redirect(`/admin/league/${league.id}/pages`);
});

router.post('/league/:id/pages', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');

  const { errors, value } = parsePageInput({ title: req.body.title });
  if (errors.length) return fail(res, errors.join(' '));

  const last = getPages(db, league.id).reduce((max, p) => Math.max(max, p.sort_order), 0);
  const pageId = createPage(db, league.id, { title: value.title, sortOrder: Math.min(last + 10, 999) });
  res.redirect(`/admin/league/${league.id}/pages/${pageId}/edit`);
});

router.get('/league/:id/pages/:pageId/edit', (req, res) => {
  const league = getLeague(db, req.params.id);
  const page = league && getPageById(db, league.id, Number(req.params.pageId));
  if (!page) return res.status(404).render('404');
  res.render('admin/page-edit', { league, page, saved: req.query.saved === '1' });
});

router.get('/league/:id/pages/:pageId/preview', (req, res) => {
  const league = getLeague(db, req.params.id);
  const page = league && getPageById(db, league.id, Number(req.params.pageId));
  if (!page) return res.status(404).render('404');
  res.locals.navCounts = { ...getNavCounts(db, league.id), info: 1 }; // so the Info tab shows while previewing a draft
  res.render('public/page', { league, page, html: renderMarkup(page.body), preview: true });
});

router.post('/league/:id/pages/:pageId', (req, res) => {
  const league = getLeague(db, req.params.id);
  const page = league && getPageById(db, league.id, Number(req.params.pageId));
  if (!page) return res.status(404).render('404');

  const { errors, value } = parsePageInput(req.body);
  if (errors.length) return fail(res, errors.join(' '));

  // The slug is left alone so a published page's link never changes.
  db.prepare(
    'UPDATE pages SET title = ?, body = ?, sort_order = ?, published = ? WHERE id = ? AND league_id = ?'
  ).run(value.title, value.body, value.sortOrder, value.published ? 1 : 0, page.id, league.id);
  res.redirect(`/admin/league/${league.id}/pages/${page.id}/edit?saved=1`);
});

router.post('/league/:id/pages/:pageId/delete', (req, res) => {
  db.prepare('DELETE FROM pages WHERE id = ? AND league_id = ?').run(
    Number(req.params.pageId),
    Number(req.params.id)
  );
  res.redirect(`/admin/league/${req.params.id}/pages`);
});

// ---------- Print views ----------

router.get('/league/:id/print/week/:n', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const weekNumber = Number.parseInt(req.params.n, 10) || 1;
  const rounds = getRoundsForWeek(db, league.id, weekNumber);
  res.render('admin/print-fixtures', { league, rounds, weekNumber });
});

router.get('/league/:id/print/standings', (req, res) => {
  const league = getLeague(db, req.params.id);
  if (!league) return res.status(404).render('404');
  const standings = computeStandings(db, league.id);
  res.render('admin/print-standings', { league, standings });
});

module.exports = router;
