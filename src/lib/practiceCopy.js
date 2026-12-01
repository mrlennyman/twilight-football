/**
 * A practice copy of a league: the same teams, players, fixtures, scores and settings, as a separate HIDDEN league.
 * Anything entered in the copy (scores, extra rounds, drawing the finals ...) never touches the original, so the
 * admin can rehearse the rest of a season. The public never sees it; delete it from the dashboard when finished.
 */

const PREFIX = 'Practice: ';

function uniqueName(db, baseName) {
  let name = `${PREFIX}${baseName}`;
  for (let n = 2; db.prepare('SELECT 1 FROM leagues WHERE name = ?').get(name); n++) name = `${PREFIX}${baseName} (${n})`;
  return name;
}

/** Copies league `sourceId`; returns the new league's id. */
function copyLeagueForPractice(db, sourceId) {
  const source = db.prepare('SELECT * FROM leagues WHERE id = ?').get(sourceId);
  if (!source) throw new Error('That league does not exist.');

  const copy = db.transaction(() => {
    // league row: every column except the id and created_at, hidden from the public, with a "Practice:" name
    const columns = Object.keys(source).filter((c) => c !== 'id' && c !== 'created_at');
    const values = columns.map((c) => (c === 'name' ? uniqueName(db, source.name) : c === 'hidden' ? 1 : source[c]));
    const leagueId = Number(
      db.prepare(`INSERT INTO leagues (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values).lastInsertRowid
    );

    // teams and players
    const teamMap = new Map();
    const insertTeam = db.prepare('INSERT INTO teams (league_id, name, kit_colour) VALUES (?, ?, ?)');
    const insertPlayer = db.prepare('INSERT INTO players (team_id, name, is_captain) VALUES (?, ?, ?)');
    for (const t of db.prepare('SELECT * FROM teams WHERE league_id = ? ORDER BY id').all(sourceId)) {
      const newId = Number(insertTeam.run(leagueId, t.name, t.kit_colour).lastInsertRowid);
      teamMap.set(t.id, newId);
      for (const p of db.prepare('SELECT * FROM players WHERE team_id = ? ORDER BY id').all(t.id)) insertPlayer.run(newId, p.name, p.is_captain);
    }
    const mapTeam = (id) => (id === null || id === undefined ? null : teamMap.get(id) ?? null);

    // rounds and matches, with their scores, shootout winners and bracket slots
    const insertRound = db.prepare(
      'INSERT INTO rounds (league_id, round_number, week_number, stage, date, kickoff_time, postponed_from) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertMatch = db.prepare(
      `INSERT INTO matches (round_id, pitch_id, home_team_id, away_team_id, home_score, away_score, status, penalty_winner_id, bracket_slot, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of db.prepare('SELECT * FROM rounds WHERE league_id = ? ORDER BY round_number, id').all(sourceId)) {
      const newRound = Number(insertRound.run(leagueId, r.round_number, r.week_number, r.stage, r.date, r.kickoff_time, r.postponed_from ?? null).lastInsertRowid);
      for (const m of db.prepare('SELECT * FROM matches WHERE round_id = ? ORDER BY id').all(r.id)) {
        insertMatch.run(newRound, m.pitch_id, mapTeam(m.home_team_id), mapTeam(m.away_team_id), m.home_score, m.away_score, m.status, mapTeam(m.penalty_winner_id), m.bracket_slot, m.updated_at);
      }
    }

    // recorded shootout tie-breaks
    const insertTie = db.prepare('INSERT INTO tie_breaks (league_id, team_a_id, team_b_id, winner_team_id, stage) VALUES (?, ?, ?, ?, ?)');
    for (const tb of db.prepare('SELECT * FROM tie_breaks WHERE league_id = ?').all(sourceId)) {
      insertTie.run(leagueId, mapTeam(tb.team_a_id), mapTeam(tb.team_b_id), mapTeam(tb.winner_team_id), tb.stage);
    }

    // info pages
    const insertPage = db.prepare('INSERT INTO pages (league_id, slug, title, body, sort_order, published) VALUES (?, ?, ?, ?, ?, ?)');
    for (const p of db.prepare('SELECT * FROM pages WHERE league_id = ?').all(sourceId)) {
      insertPage.run(leagueId, p.slug, p.title, p.body, p.sort_order, p.published);
    }
    return leagueId;
  });
  return copy();
}

module.exports = { copyLeagueForPractice, PREFIX };
