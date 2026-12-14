import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import { LEAGUE_ID, SOURCE_URL, TEAM_ID, SEASON_ID, ROUND_COUNT, normalizeRound, normalizeStandings,
  validateSnapshot, mergeResults, mergePartialRound, PartialRoundError } from './vole.mjs';

async function readJson(path, optional = false) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}

async function collect(previous) {
  // Chromium ignores HTTP(S)_PROXY env vars; pass them explicitly so the sync
  // works behind corporate proxies. Unset in CI, where no proxy is needed.
  const proxyServer = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  const browser = await chromium.launch({
    headless: true,
    proxy: proxyServer ? { server: proxyServer } : undefined
  });
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => {
      const request = route.request();
      if (new URL(request.url()).hostname !== 'vole.one.co.il'
        || ['image', 'font', 'media'].includes(request.resourceType())) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const response = await page.goto(SOURCE_URL, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error(`League page failed: ${response?.status()}`);
    await page.getByRole('table').waitFor();
    const initial = await page.evaluate(leagueId => {
      let found;
      function visit(value) {
        if (!value || typeof value !== 'object') return;
        if (value.realLeague?._id === leagueId && Array.isArray(value.games)) found = value;
        for (const child of Object.values(value)) visit(child);
      }
      // Read the streamed flight data from the inline <script> tags: newer
      // Next.js runtimes consume and empty window.__next_f during hydration.
      const chunks = [];
      for (const script of document.querySelectorAll('script')) {
        const match = /^\s*(?:self|window)\.__next_f\.push\((\[[\s\S]*\])\)\s*;?\s*$/.exec(script.textContent);
        if (!match) continue;
        try {
          const entry = JSON.parse(match[1]);
          if (entry[0] === 1 && typeof entry[1] === 'string') chunks.push(entry[1]);
        } catch { continue; }
      }
      for (const entry of window.__next_f || []) {
        if (Array.isArray(entry) && entry[0] === 1 && typeof entry[1] === 'string') chunks.push(entry[1]);
      }
      const records = chunks.join('').split('\n');
      for (const record of records) {
        let parsed;
        try { parsed = JSON.parse(record.slice(record.indexOf(':') + 1)); }
        catch { continue; }
        visit(parsed);
      }
      return found;
    }, LEAGUE_ID);
    if (initial?.realLeague?.one?.id !== 1248 || initial.realLeague.round.min !== 0
      || initial.realLeague.round.max !== ROUND_COUNT - 1 || initial.realLeague.round.type !== 'regular') {
      throw new Error('League structure changed; review before syncing');
    }
    const currentRound = initial.league.round.number;
    const previousGames = previous?.seasonId === SEASON_ID && previous.teamId === TEAM_ID
      ? previous.results : [];
    const partialRounds = [];
    const currentRoundGames = normalizeRound(initial, currentRound, { allowPartial: true });
    if (currentRoundGames.length < 12) partialRounds.push(currentRound);
    const currentGames = mergePartialRound(currentRoundGames, previousGames, currentRound);
    const rows = await page.getByRole('table').locator('tbody tr').evaluateAll(elements =>
      elements.map(row => Array.from(row.querySelectorAll('td')).map(cell => cell.textContent.trim())));
    let teams = initial.games.length === 12
      ? initial.games.flatMap(game => [game.home.team, game.away.team]) : null;
    const games = [];
    for (let round = 1; round <= ROUND_COUNT; round += 1) {
      if (round === currentRound) { games.push(...currentGames); continue; }
      const payload = await page.evaluate(async roundIndex => {
        const response = await fetch(`/api/leagues/rounds?league_id=1248&round=${roundIndex}`, {
          signal: AbortSignal.timeout(30000), redirect: 'error'
        });
        if (!response.ok) throw new Error(`Round ${roundIndex + 1}: HTTP ${response.status}`);
        return response.json();
      }, round - 1);
      const roundGames = normalizeRound(payload, round, { allowPartial: true });
      if (roundGames.length < 12) partialRounds.push(round);
      if (!teams && roundGames.length === 12) {
        teams = payload.games.flatMap(game => [game.home.team, game.away.team]);
      }
      games.push(...mergePartialRound(roundGames, previousGames, round));
    }
    if (!teams) throw new PartialRoundError('No complete round available to identify league teams');
    const standings = normalizeStandings(rows, teams);
    try {
      validateSnapshot(standings, games);
    } catch (error) {
      if (!partialRounds.length) throw error;
      throw new PartialRoundError(`Partial source rounds could not be reconciled: ${error.message}`);
    }
    return {
      source: SOURCE_URL, season: '2026/27', seasonId: SEASON_ID, teamId: TEAM_ID,
      leagueName: initial.league.name, updatedAt: new Date().toISOString(),
      standings, results: games, partialRounds
    };
  } finally { await browser.close(); }
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const matchesPath = new URL('../data/matches.json', import.meta.url);
  const snapshotPath = new URL('../data/league.json', import.meta.url);
  const originalText = await readFile(matchesPath, 'utf8');
  const previous = await readJson(snapshotPath, true);
  let snapshot;
  try {
    snapshot = await collect(previous);
  } catch (error) {
    if (!(error instanceof PartialRoundError) || previous?.seasonId !== SEASON_ID
      || previous.teamId !== TEAM_ID || checkOnly) throw error;
    console.warn(`${error.message}; retaining the last complete snapshot and recording the source check only`);
    const temp = new URL('../data/league.json.tmp', import.meta.url);
    try {
      await writeFile(temp, JSON.stringify({ ...previous, checkedAt: new Date().toISOString() }, null, 2) + '\n');
      await rename(temp, snapshotPath);
    } finally { await rm(temp, { force: true }); }
    return;
  }
  if (previous?.seasonId === SEASON_ID) {
    const currentFinalIds = new Set(snapshot.results.filter(game => game.finished).map(game => game.id));
    if (previous.results.some(game => game.finished && !currentFinalIds.has(game.id))) {
      throw new Error('Previously final games disappeared; retaining previous data');
    }
  }
  const merged = mergeResults(JSON.parse(originalText), snapshot.results);
  const finalResults = snapshot.results.filter(game => game.finished).length;
  const matchesChanged = merged.changed > 0 || merged.datesChanged > 0 || merged.timesChanged > 0;
  console.log(`${snapshot.standings.length} teams, ${finalResults} final results, ${merged.changed} local scores updated, ${merged.datesChanged} local match dates updated, ${merged.timesChanged} local match times updated`);
  merged.warnings.forEach(warning => console.warn(warning));
  if (checkOnly) { console.log('Check only: no files written'); return; }
  if (await readFile(matchesPath, 'utf8') !== originalText) throw new Error('Local matches changed during sync; retry');
  const snapshotTemp = new URL('../data/league.json.tmp', import.meta.url);
  const matchesTemp = new URL('../data/matches.json.tmp', import.meta.url);
  try {
    await writeFile(snapshotTemp, JSON.stringify(snapshot, null, 2) + '\n');
    if (matchesChanged) await writeFile(matchesTemp, JSON.stringify(merged.matches, null, 2) + '\n');
    await rename(snapshotTemp, snapshotPath);
    if (matchesChanged) await rename(matchesTemp, matchesPath);
  } finally {
    await rm(snapshotTemp, { force: true });
    await rm(matchesTemp, { force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });