export const LEAGUE_ID = '689c7b852c807e5273a17c3a';
export const TEAM_ID = 1243;
export const SEASON_ID = 28;
export const ROUND_COUNT = 30;
export const SOURCE_URL = 'https://vole.one.co.il/league/1248';

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isScore(value) {
  return Number.isInteger(value) && value >= 0;
}

export function normalizeTeam(team) {
  requireValue(Number.isInteger(team?.provider?.id) && team.provider.id > 0,
    'Missing team identifier');
  requireValue(typeof team.provider.name === 'string' && team.provider.name.trim(),
    'Missing team name');
  return { id: team.provider.id, name: team.provider.name.trim() };
}

export class PartialRoundError extends Error {}

export function normalizeRound(payload, roundNumber, { allowPartial = false } = {}) {
  requireValue(payload?.league?.id === LEAGUE_ID, 'Unexpected league');
  requireValue(payload.league.round?.number === roundNumber, 'Unexpected round');
  const expectedIds = payload.league.round.games;
  const isPartial = Array.isArray(expectedIds) && expectedIds.length > 0 && expectedIds.length < 12
    && new Set(expectedIds).size === expectedIds.length && Array.isArray(payload.games)
    && payload.games.length === expectedIds.length
    && expectedIds.every(id => typeof id === 'string' && payload.games.some(game =>
      game?._id === id && game.season_id === SEASON_ID && game.league_id?.includes(LEAGUE_ID)
      && game.round?.number === roundNumber - 1 && game.round.type === 'regular'));
  if (isPartial && !allowPartial) {
    throw new PartialRoundError(`Incomplete round manifest: round ${roundNumber} contains ${expectedIds.length}/12 games`);
  }
  requireValue(Array.isArray(expectedIds) && (expectedIds.length === 12 || (allowPartial && isPartial))
    && new Set(expectedIds).size === expectedIds.length, 'Incomplete round manifest');
  requireValue(Array.isArray(payload.games) && payload.games.length === expectedIds.length,
    'Incomplete round games');
  const gameIds = new Set();
  const teamIds = new Set();
  const games = payload.games.map(game => {
    requireValue(expectedIds.includes(game._id) && !gameIds.has(game._id), 'Unexpected or duplicate game');
    gameIds.add(game._id);
    requireValue(game.season_id === SEASON_ID && game.league_id?.includes(LEAGUE_ID),
      'Unexpected season or league');
    requireValue(game.round?.number === roundNumber - 1 && game.round.type === 'regular',
      'Unexpected game round');
    requireValue(typeof game.date === 'string' && Number.isFinite(Date.parse(game.date)), 'Invalid game date');
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(game.date));
    const sourceKickoffAt = /\d{2}:\d{2}/.test(game.date) ? new Date(game.date).toISOString() : null;
    const sourceTime = sourceKickoffAt ? new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(sourceKickoffAt)) : null;
    const hasKickoffTime = sourceTime !== null && sourceTime !== '00:00';
    const time = hasKickoffTime ? sourceTime : null;
    const kickoffAt = hasKickoffTime ? sourceKickoffAt : null;
    requireValue(date >= '2026-07-01' && date < '2027-08-01', 'Game outside configured season');
    const home = normalizeTeam(game.home?.team);
    const away = normalizeTeam(game.away?.team);
    requireValue(home.id !== away.id && !teamIds.has(home.id) && !teamIds.has(away.id),
      'Duplicate team in round');
    teamIds.add(home.id);
    teamIds.add(away.id);
    requireValue(typeof game.is_finished === 'boolean', 'Missing final status');
    if (game.is_finished) requireValue(isScore(game.home.goals) && isScore(game.away.goals),
      'Invalid final score');
    return {
      id: game._id, round: roundNumber, date, time, kickoffAt, home, away, finished: game.is_finished,
      homeGoals: game.is_finished ? game.home.goals : null,
      awayGoals: game.is_finished ? game.away.goals : null
    };
  });
  if (!isPartial) requireValue(teamIds.has(TEAM_ID), 'Our team is missing');
  return games;
}

export function mergePartialRound(games, previousGames, roundNumber) {
  if (games.length === 12) return games;

  const previous = previousGames.filter(game => game.round === roundNumber);
  const previousById = new Map(previous.map(game => [game.id, game]));
  const currentById = new Map(games.map(game => [game.id, game]));
  if (previous.length !== 12 || previousById.size !== 12
    || games.some(game => !previousById.has(game.id))) {
    throw new PartialRoundError(`Cannot safely complete partial round ${roundNumber} from the previous snapshot`);
  }

  for (const game of games) {
    const oldGame = previousById.get(game.id);
    if (game.home.id !== oldGame.home.id || game.away.id !== oldGame.away.id) {
      throw new PartialRoundError(`Teams changed for game ${game.id} in partial round ${roundNumber}`);
    }
  }

  const missing = previous.filter(game => !currentById.has(game.id));
  if (missing.some(game => game.finished)) {
    throw new PartialRoundError(`A final game disappeared from partial round ${roundNumber}`);
  }
  return previous.map(game => currentById.get(game.id) ?? game);
}

export function normalizeStandings(rows, teams) {
  requireValue(rows.length === 24 && teams.length === 24, 'Incomplete league table');
  const seen = new Set();
  return rows.map((cells, index) => {
    requireValue(cells.length === 10 && Number(cells[1]) === index + 1, 'Unexpected table columns or rank');
    const matching = teams.filter(team => team.provider.name.trim() === cells[2].trim());
    requireValue(matching.length === 1, 'Table team cannot be identified');
    const team = normalizeTeam(matching[0]);
    requireValue(!seen.has(team.id), 'Duplicate table team');
    seen.add(team.id);
    const numbers = [...cells.slice(3, 7), ...cells.slice(8)].map(value => {
      requireValue(/^[+-]?\d+$/.test(value.trim()), 'Invalid table number');
      return Number(value);
    });
    const [played, wins, draws, losses, difference, points] = numbers;
    requireValue([played, wins, draws, losses].every(isScore) && played === wins + draws + losses,
      'Invalid table totals');
    const stats = matching[0].stats;
    const goals = /^(\d+)\s*-\s*(\d+)$/.exec(cells[7].trim());
    requireValue(goals && Number(goals[1]) === stats?.goals?.for
      && Number(goals[2]) === stats?.goals?.against, 'Invalid goals column');
    requireValue(stats && played === stats.games && wins === stats.wins && draws === stats.draws
      && losses === stats.losses && difference === stats.goals?.difference && points === stats.points,
    'Table changed during collection');
    return { rank: index + 1, ...team, played, wins, draws, losses,
      goalsFor: Number(goals[1]), goalsAgainst: Number(goals[2]), difference, points };
  });
}

export function validateSnapshot(standings, games) {
  requireValue(standings.length === 24 && games.length === ROUND_COUNT * 12, 'Incomplete season');
  requireValue(new Set(games.map(game => game.id)).size === games.length, 'Duplicate season game');
  const records = new Map(standings.map(team => [team.id, { played: 0, wins: 0, draws: 0, losses: 0, difference: 0 }]));
  for (const game of games) {
    requireValue(records.has(game.home.id) && records.has(game.away.id), 'Unknown team in games');
    if (!game.finished) continue;
    for (const [team, scored, conceded] of [[game.home, game.homeGoals, game.awayGoals], [game.away, game.awayGoals, game.homeGoals]]) {
      const record = records.get(team.id);
      record.played += 1;
      record.difference += scored - conceded;
      record[scored === conceded ? 'draws' : scored > conceded ? 'wins' : 'losses'] += 1;
    }
  }
  for (const team of standings) {
    const record = records.get(team.id);
    requireValue(Object.keys(record).every(key => record[key] === team[key]),
      `Standings and final results disagree for ${team.name}`);
  }
}

function normalizedName(name) {
  return String(name).normalize('NFKC').replace(/[\s."'\u05f3\u05f4\u2018-\u201f]/g, '');
}

function localRound(match) {
  const identifier = /^league-r(\d+)-/.exec(match.id || '');
  const note = /\u05de\u05d7\u05d6\u05d5\u05e8\s+(\d+)/.exec(match.notes || '');
  return Number(identifier?.[1] || note?.[1]);
}

function hasScore(value) {
  return value !== '' && value !== null && value !== undefined;
}

export function mergeResults(matches, games) {
  const updated = structuredClone(matches);
  const warnings = [];
  let changed = 0;
  let datesChanged = 0;
  let timesChanged = 0;
  for (const game of games.filter(game => [game.home.id, game.away.id].includes(TEAM_ID))) {
    const homeAway = game.home.id === TEAM_ID ? 'home' : 'away';
    const opponent = homeAway === 'home' ? game.away : game.home;
    const candidates = updated.filter(match => match.matchType === 'league'
      && localRound(match) === game.round && match.homeAway === homeAway
      && normalizedName(match.opponent) === normalizedName(opponent.name));
    if (candidates.length !== 1) {
      if (game.finished) warnings.push(`Round ${game.round}: no unique local match for ${opponent.name}`);
      continue;
    }
    const match = candidates[0];
    if (match.date !== game.date) {
      match.date = game.date;
      datesChanged += 1;
    }
    if (game.time && match.time !== game.time) {
      match.time = game.time;
      timesChanged += 1;
    }
    if (!game.finished) continue;
    const existing = [match.homeGoals, match.awayGoals];
    const incoming = [game.homeGoals, game.awayGoals];
    if (existing.every((value, index) => hasScore(value) && Number(value) === incoming[index])) continue;
    const lastImported = match.voleResult;
    const unchangedImport = lastImported?.gameId === game.id
      && existing.every((value, index) => hasScore(value) && Number(value) === lastImported.score[index]);
    if (existing.some(hasScore) && !unchangedImport) {
      warnings.push(`Round ${game.round}: preserving manually entered score`);
      continue;
    }
    match.homeGoals = String(game.homeGoals);
    match.awayGoals = String(game.awayGoals);
    match.voleResult = { gameId: game.id, score: incoming };
    changed += 1;
  }
  return { matches: updated, changed, datesChanged, timesChanged, warnings };
}