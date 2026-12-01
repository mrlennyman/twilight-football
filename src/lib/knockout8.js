/**
 * "Everyone keeps playing": an 8-team finals where no team is ever knocked out of the games.
 *
 *   Quarter-finals (seeded from the final league table): 1v8, 2v7, 3v6, 4v5
 *   Semi-finals:  the four winners play two semi-finals, and the four losers play two semi-finals
 *   Finals:       winners' final = 1st & 2nd, winners' other game = 3rd & 4th,
 *                 losers' final  = 5th & 6th, losers' other game  = 7th & 8th
 * Every team plays in every round and ends with a final place from 1st to 8th.
 *
 * The matches are stored as stage 'cup' with the bracket slots below, so no database change is needed.
 */
const { matchWinner } = require('./knockoutResult');

const QF = ['k_qf_1', 'k_qf_2', 'k_qf_3', 'k_qf_4'];
const SEMIS = ['k_sw_1', 'k_sw_2', 'k_sl_1', 'k_sl_2']; // winners' semis, then losers' semis
const FINALS = ['k_f_1', 'k_f_3', 'k_f_5', 'k_f_7']; // named for the best place they decide

const isKo8Slot = (slot) => typeof slot === 'string' && slot.startsWith('k_');

/** Where a match's winner and loser go: slot -> [{ slot, side, take }] */
const DEPENDENTS = {
  k_qf_1: [{ slot: 'k_sw_1', side: 'home_team_id', take: 'winner' }, { slot: 'k_sl_1', side: 'home_team_id', take: 'loser' }],
  k_qf_4: [{ slot: 'k_sw_1', side: 'away_team_id', take: 'winner' }, { slot: 'k_sl_1', side: 'away_team_id', take: 'loser' }],
  k_qf_2: [{ slot: 'k_sw_2', side: 'home_team_id', take: 'winner' }, { slot: 'k_sl_2', side: 'home_team_id', take: 'loser' }],
  k_qf_3: [{ slot: 'k_sw_2', side: 'away_team_id', take: 'winner' }, { slot: 'k_sl_2', side: 'away_team_id', take: 'loser' }],
  k_sw_1: [{ slot: 'k_f_1', side: 'home_team_id', take: 'winner' }, { slot: 'k_f_3', side: 'home_team_id', take: 'loser' }],
  k_sw_2: [{ slot: 'k_f_1', side: 'away_team_id', take: 'winner' }, { slot: 'k_f_3', side: 'away_team_id', take: 'loser' }],
  k_sl_1: [{ slot: 'k_f_5', side: 'home_team_id', take: 'winner' }, { slot: 'k_f_7', side: 'home_team_id', take: 'loser' }],
  k_sl_2: [{ slot: 'k_f_5', side: 'away_team_id', take: 'winner' }, { slot: 'k_f_7', side: 'away_team_id', take: 'loser' }],
};

const QF_TAGS = { k_qf_1: '1st v 8th', k_qf_2: '2nd v 7th', k_qf_3: '3rd v 6th', k_qf_4: '4th v 5th' };
const FINAL_TAGS = { k_f_1: 'The final: 1st & 2nd place', k_f_3: '3rd & 4th place', k_f_5: '5th & 6th place', k_f_7: '7th & 8th place' };

/** A short description of what a match is: "Quarter-final: 1st v 8th", "Winners' semi-final", "5th & 6th place" ... */
function ko8Tag(slot) {
  if (QF_TAGS[slot]) return `Quarter-final: ${QF_TAGS[slot]}`;
  if (slot && slot.startsWith('k_sw')) return "Winners' semi-final";
  if (slot && slot.startsWith('k_sl')) return "Losers' semi-final";
  return FINAL_TAGS[slot] || '';
}

/** Heading for a round, from the slot of its first match. */
function ko8RoundName(slot) {
  if (slot && slot.startsWith('k_qf')) return 'Quarter-finals';
  if (slot && slot.startsWith('k_s')) return 'Semi-finals';
  return 'Finals';
}

/**
 * The three rounds: quarter-finals, semi-finals, finals. Only the quarter-finals have teams at first.
 * rankedTeamIds = the final league table, best first (8 teams). Pitch k for the k-th match of each round.
 */
function generateKnockout8({ rankedTeamIds, pitchIds, roundNumberStart, weekNumber, qfDate, qfTime, nextDate, nextTime, slotMinutes, addMinutes }) {
  if (rankedTeamIds.length !== 8) throw new Error('This finals format needs exactly 8 teams');
  if (pitchIds.length < 4) throw new Error('This finals format needs 4 pitches');
  const seed = (i) => rankedTeamIds[i];
  const match = (slot, home, away, k) => ({ homeTeamId: home ?? null, awayTeamId: away ?? null, pitchId: pitchIds[k], bracketSlot: slot });
  return [
    {
      roundNumber: roundNumberStart,
      weekNumber,
      stage: 'cup',
      date: qfDate,
      kickoffTime: qfTime,
      matches: [match('k_qf_1', seed(0), seed(7), 0), match('k_qf_2', seed(1), seed(6), 1), match('k_qf_3', seed(2), seed(5), 2), match('k_qf_4', seed(3), seed(4), 3)],
    },
    {
      roundNumber: roundNumberStart + 1,
      weekNumber: weekNumber + 1,
      stage: 'cup',
      date: nextDate,
      kickoffTime: nextTime,
      matches: SEMIS.map((slot, k) => match(slot, null, null, k)),
    },
    {
      roundNumber: roundNumberStart + 2,
      weekNumber: weekNumber + 1,
      stage: 'cup',
      date: nextDate,
      kickoffTime: addMinutes(nextTime, slotMinutes),
      matches: FINALS.map((slot, k) => match(slot, null, null, k)),
    },
  ];
}

function ko8Matches(db, leagueId) {
  return db
    .prepare(
      `SELECT m.* FROM matches m JOIN rounds r ON r.id = m.round_id
       WHERE r.league_id = ? AND r.stage = 'cup' AND m.bracket_slot LIKE 'k\\_%' ESCAPE '\\'`
    )
    .all(leagueId);
}

/** The matches a given match feeds, as [{ match, side, take }] (empty for a final). */
function ko8Dependents(db, leagueId, match) {
  const rules = DEPENDENTS[match.bracket_slot] || [];
  if (rules.length === 0) return [];
  const bySlot = new Map(ko8Matches(db, leagueId).map((m) => [m.bracket_slot, m]));
  return rules.map((rule) => ({ ...rule, match: bySlot.get(rule.slot) })).filter((d) => d.match);
}

/**
 * Puts each decided match's winner / loser into the next matches. Re-run after every save so a corrected score flows
 * through. A match that has been played is never rewritten.
 */
function fillKnockout8(db, leagueId) {
  const matches = ko8Matches(db, leagueId);
  const bySlot = new Map(matches.map((m) => [m.bracket_slot, m]));
  for (const slot of [...QF, ...SEMIS]) {
    const from = bySlot.get(slot);
    if (!from) continue;
    const winner = matchWinner(from);
    if (!winner) continue;
    const loser = winner === from.home_team_id ? from.away_team_id : from.home_team_id;
    for (const rule of DEPENDENTS[slot]) {
      const to = bySlot.get(rule.slot);
      if (!to || to.status === 'played') continue;
      const team = rule.take === 'winner' ? winner : loser;
      db.prepare(`UPDATE matches SET ${rule.side} = ? WHERE id = ?`).run(team, to.id);
      to[rule.side] = team;
    }
  }
}

/** Final places 1-8 from the four finals, or null until all four are played. */
function placings8(matches) {
  const finals = FINALS.map((slot) => matches.find((m) => m.bracket_slot === slot));
  if (finals.some((m) => !m || m.status !== 'played')) return null;
  const out = [];
  finals.forEach((m, k) => {
    const winner = matchWinner(m) || m.home_team_id;
    const homeWon = winner === m.home_team_id;
    out.push({ place: 2 * k + 1, teamId: winner, name: homeWon ? m.home_team_name : m.away_team_name });
    out.push({ place: 2 * k + 2, teamId: homeWon ? m.away_team_id : m.home_team_id, name: homeWon ? m.away_team_name : m.home_team_name });
  });
  return out;
}

module.exports = { QF, SEMIS, FINALS, DEPENDENTS, isKo8Slot, ko8Tag, ko8RoundName, generateKnockout8, ko8Matches, ko8Dependents, fillKnockout8, placings8 };
