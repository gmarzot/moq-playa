/**
 * Player soak: plays live streams in headless Chrome for minutes per case and
 * records whole-run QoE (scripts/player-soak/README.md).
 *
 *   --mtt [--only RELAY:PACKAGING,…]   moq-test-tracks streams, started through its API (MTT_API_KEY)
 *   --broadcaster RELAY:PACKAGING  publish a synthetic g5-broadcast for --minutes + --lead-minutes
 *   --broadcast-player RELAY:PACKAGING[,…]   wait for each broadcast in turn and play it
 *   --profile NAME   play under an adverse profile from cases.json (network shaping, blackouts,
 *                    hidden tab, publisher restarts); first play draft only
 *   --variant NAME   the broadcaster of the profile with that variant, on its own namespace: `restart`
 *                    restarts every cases.restartEveryS, others add the profile's broadcastQuery
 *   --player-query Q   appended to every player page URL (default $PLAYER_QUERY)
 *   --adverse-minutes M   keep a broadcaster up for the adverse players too
 *   --ladder RELAY:ID[,…]   moq-test-tracks ABR ladders (cases.ladders) under their profile (or
 *                    unshaped, with their own events), with ABR switches in the summary (MTT_API_KEY)
 *
 * A broadcaster the relay pauses (video Forward State 0) gets one 30 s viewer, `rejoin-…`,
 * which has to resume it.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { MttClient } from './mtt.mjs';
import { assessSoak, netemRateKbit } from './assess.mjs';
import { prepareCamera } from './fixture.mjs';
import { Impairment } from './impair.mjs';
import { broadcasterPageQuery, playerPageQuery, variantProfile } from './pages.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { values: args } = parseArgs({ options: {
  cases: { type: 'string', default: join(root, 'scripts/player-soak/cases.json') },
  minutes: { type: 'string', default: '5' },
  mtt: { type: 'boolean', default: false },
  only: { type: 'string' },
  concurrency: { type: 'string', default: '2' },
  broadcaster: { type: 'string' },
  'broadcast-player': { type: 'string' },
  'lead-minutes': { type: 'string', default: '10' },
  'wait-s': { type: 'string', default: '420' },
  tag: { type: 'string', default: process.env.SOAK_TAG },
  'skip-build': { type: 'boolean', default: false },
  profile: { type: 'string' },
  variant: { type: 'string' },
  'adverse-minutes': { type: 'string', default: '0' },
  ladder: { type: 'string' },
  'player-query': { type: 'string', default: process.env.PLAYER_QUERY ?? '' },
} });

// A player finds the broadcaster's namespace only by its tag.
if (args['broadcast-player'] && !args.tag) {
  console.error("--broadcast-player needs the broadcaster's --tag (or SOAK_TAG)");
  process.exit(2);
}
// Both shape the whole machine's relay traffic.
if (args.ladder && args.profile) {
  console.error('--ladder and --profile each shape the network; run them separately');
  process.exit(2);
}
const minutes = Number(args.minutes);
const tag = (args.tag || randomUUID().slice(0, 8)).replace(/[^a-z0-9]/gi, '').toLowerCase();
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}`;
const out = resolve(root, 'reports/player-soak', runId);
const children = new Set();
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const json = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

function launch(name, command, argv, cwd = root) {
  const logFile = createWriteStream(join(out, `${name}.log`));
  const child = spawn(command, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const state = { child, text: '' };
  children.add(state);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (b) => {
    logFile.write(b);
    state.text = (state.text + b.toString()).slice(-65536);
  });
  state.done = new Promise((res) => child.once('close', res));
  return state;
}

async function waitForLine(state, pattern, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const match = pattern.exec(state.text);
    if (match) return match[1];
    if (Date.now() > end) throw new Error(`no ${pattern} within ${ms} ms:\n${state.text.slice(-2000)}`);
    await sleep(100);
  }
}

async function buildOnce() {
  if (args['skip-build']) return;
  const build = launch('build', 'pnpm', ['-r', 'build']);
  if (await build.done !== 0) throw new Error(`build failed:\n${build.text.slice(-4000)}`);
}

async function startPages() {
  const vite = launch('vite', process.execPath, ['_tests/player-acceptance/serve.mjs'], join(root, 'examples'));
  return waitForLine(vite, /Acceptance page: (http:\/\/127\.0\.0\.1:\d+\/)/);
}

const browserArgs = ['--autoplay-policy=no-user-gesture-required'];

/**
 * Hide or show the player's tab: a page brought to front over it, or, where
 * headless Chrome keeps the covered page visible, an emulated visibility state.
 */
async function setHidden(context, page, hidden, state) {
  if (hidden) {
    state.cover = await context.newPage();
    await state.cover.bringToFront();
    state.method = await page.evaluate(() => document.visibilityState) === 'hidden' ? 'covered' : 'emulated';
  } else {
    await page.bringToFront();
    await state.cover?.close();
    state.cover = null;
  }
  if (state.method !== 'emulated') return;
  await page.evaluate((h) => {
    if (h) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    } else {
      delete document.visibilityState;
      delete document.hidden;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** Start a profile event; resolves to its record, which `stop` completes. */
async function startDisruption(e, { impair, context, page }) {
  if (e.blackoutS) {
    if (!impair) throw new Error('blackout needs network shaping');
    await impair.blackout();
    return { kind: 'blackout', plannedMs: e.blackoutS * 1000, startEpochMs: Date.now(),
      stop: () => impair.restore() };
  }
  if (e.hiddenS) {
    const state = {};
    // Muted, the page counts as silent for pauseWhenHidden.
    if (e.muted) await page.evaluate(() => window.playerAcceptance.setMuted(true));
    await setHidden(context, page, true, state);
    return { kind: 'hidden', method: state.method, plannedMs: e.hiddenS * 1000, startEpochMs: Date.now(),
      stop: async () => {
        await setHidden(context, page, false, state);
        if (e.muted) await page.evaluate(() => window.playerAcceptance.setMuted(false));
      } };
  }
  throw new Error(`unknown profile event ${JSON.stringify(e)}`);
}

/** Play one stream for `minutes` (or `c.minutes`) and write its observation stream and summary. */
async function playCase(browser, webUrl, c, impair = null) {
  const dir = join(out, c.name);
  const caseMinutes = c.minutes ?? minutes;
  await mkdir(dir, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const consoleFile = join(dir, 'console.jsonl');
  // A ladder case keeps the player's ABR switch lines for its summary.
  const abrLog = c.abr ? [] : null;
  const nudgeLog = c.pauseWhenHidden ? [] : null;
  page.on('console', (m) => {
    const line = { t: Date.now(), type: m.type(), text: m.text() };
    void appendFile(consoleFile, `${json(line)}\n`);
    if (abrLog && /downshift|upshift/.test(line.text)) abrLog.push(line);
    if (nudgeLog && line.text.startsWith('[MSE] playhead nudge')) nudgeLog.push(line);
  });
  page.on('pageerror', (e) => void appendFile(consoleFile, `${json({ t: Date.now(), type: 'pageerror', text: e.message })}\n`));
  // The player logs at info level into console.jsonl.
  const query = playerPageQuery(c, args['player-query']);
  const startup = { attempts: 0 };
  const deadline = Date.now() + (c.waitS ?? 60) * 1000;
  // The disruption in progress; cleared only once its stop() succeeds.
  let active = null;
  try {
    for (;;) {
      startup.attempts++;
      await page.goto(`${webUrl}_tests/player-acceptance/?${query}`, { waitUntil: 'domcontentloaded' });
      const clickedAt = Date.now();
      startup.clickedEpochMs = clickedAt;
      await page.locator('#start').click();
      try {
        await page.waitForFunction(() => {
          const s = window.playerAcceptance;
          if (s?.startupError) throw new Error(s.startupError);
          return s?.presentedFrames >= 8 && s.currentTime > 0.1;
        }, null, { timeout: 30_000 });
        startup.readyMs = Date.now() - clickedAt;
        break;
      } catch (error) {
        startup.lastError = String(error).slice(0, 300);
        if (Date.now() + 10_000 > deadline) throw error;
        log(c.name, `not playing yet (attempt ${startup.attempts}); retrying`);
        await sleep(10_000);
      }
    }
    log(c.name, `playing after ${startup.readyMs} ms; observing for ${caseMinutes} min`);
    await page.evaluate(() => window.playerAcceptance.begin(false));
    const samples = [];
    const ticks = [];
    const disruptions = [];
    const events = [...(c.profile?.events ?? [])];
    // Downlink rate steps, and the capacity timeline they give for the ABR score.
    const trace = [...(c.profile?.trace ?? [])];
    if (trace.length && !impair) throw new Error('a rate trace needs network shaping');
    const startKbit = netemRateKbit(c.profile?.down ?? c.profile?.netem);
    const capacity = startKbit === null ? [] : [{ epochMs: 0, kbit: startKbit }];
    const finishDisruption = async () => {
      const { stop, ...record } = active;
      await stop();
      active = null;
      disruptions.push({ ...record, endEpochMs: Date.now() });
    };
    const observedAt = Date.now();
    const end = observedAt + caseMinutes * 60_000;
    let publisherEnded = null;
    while (Date.now() < end) {
      await sleep(1000);
      if (active && Date.now() - active.startEpochMs >= active.plannedMs) await finishDisruption();
      while (trace.length && Date.now() - observedAt >= trace[0].atS * 1000) {
        const step = trace.shift();
        await impair.apply({ down: step.down, up: c.profile.up });
        capacity.push({ epochMs: Date.now(), kbit: netemRateKbit(step.down) });
      }
      if (!active && events.length && Date.now() - observedAt >= events[0].atS * 1000) {
        active = await startDisruption(events.shift(), { impair, context, page });
        log(c.name, `${active.kind} for ${active.plannedMs} ms`);
      }
      const d = await page.evaluate(() => window.playerAcceptance.drain());
      samples.push(...d.samples);
      const tick = { wallEpochMs: d.wallEpochMs, state: d.state, stats: d.stats, latency: d.latency, events: d.events };
      ticks.push(tick);
      await appendFile(join(dir, 'samples.jsonl'), d.samples.map((s) => `${json(s)}\n`).join(''));
      await appendFile(join(dir, 'ticks.jsonl'), `${json(tick)}\n`);
      // The publisher ended the track (PUBLISH_DONE): stop rather than record a freeze.
      if (c.profile?.variant !== 'restart' && d.events.some((e) => e.type === 'track_unsubscribed'
          && !/resubscribe failed/.test(String(e.data?.reason ?? '')))) {
        publisherEnded = { atS: Math.round((Date.now() - observedAt) / 1000) };
        log(c.name, `publisher ended the track after ${publisherEnded.atS} s`);
        break;
      }
    }
    if (active) await finishDisruption();
    await page.evaluate(() => window.playerAcceptance.finish());
    if (impair) await writeFile(join(dir, 'tc.json'), `${json(await impair.stats())}\n`);
    const summary = { name: c.name, url: c.url, namespace: c.namespace, draft: c.draft, packaging: c.packaging,
      ...(c.profileName ? { profile: c.profileName } : {}),
      ...(args['player-query'] ? { playerQuery: args['player-query'] } : {}),
      ...(publisherEnded ? { publisherEnded } : {}),
      ...assessSoak({ samples, ticks, expected: c.expected, startup, disruptions, adverse: Boolean(c.profile), abrLog,
        hiddenPause: Boolean(c.pauseWhenHidden), nudgeLog, capacity: capacity.length ? capacity : null }) };
    await writeFile(join(dir, 'summary.json'), `${json(summary)}\n`);
    return summary;
  } catch (error) {
    const summary = { name: c.name, url: c.url, namespace: c.namespace, draft: c.draft, packaging: c.packaging,
      verdict: 'error', error: String(error).slice(0, 500), startup };
    await writeFile(join(dir, 'summary.json'), `${json(summary)}\n`);
    return summary;
  } finally {
    // A failed case must not leave the next one blacked out or hidden.
    if (active) await active.stop().catch((e) => log(c.name, `disruption cleanup failed: ${e}`));
    await Promise.race([page.evaluate(() => window.playerAcceptance?.destroy()), sleep(10_000)]).catch(() => {});
    await context.close().catch(() => {});
  }
}

/** moq-test-tracks cases, one service job per stream, `concurrency` jobs at a time. */
async function runMtt(browser, webUrl, cases) {
  const client = new MttClient({ key: process.env.MTT_API_KEY, base: process.env.MTT_API_BASE });
  const groups = cases.mtt
    .filter((g) => !args.only || args.only.split(',').includes(`${g.relay}:${g.id ?? g.packaging}`))
    .map((g) => ({ ...g, relayInfo: cases.relays[g.relay],
      namespace: g.namespace ?? cases.mttNamespace.replace('{packaging}', g.packaging) }));
  const results = [];
  const queue = [...groups];
  const worker = async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      // Every draft in Live, then each of `mttLatencies` on the first draft.
      const modes = [...g.relayInfo.playDrafts.map((draft) => ({ draft })),
        ...(cases.mttLatencies ?? []).map((latency) => ({ draft: g.relayInfo.playDrafts[0], latency }))];
      const plays = modes.map(({ draft, latency }) => ({
        name: `mtt-${g.id ?? g.packaging}-${g.relay}-d${draft}${latency ? `-${latency}` : ''}`, url: g.relayInfo.url, draft,
        packaging: g.packaging, expected: g.expected ?? cases.mttExpected, latency,
      }));
      let job;
      try {
        const ttl = Math.ceil(plays.length * (minutes + 2) * 60) + 300;
        job = await client.start({ namespace: g.namespace, relay: g.relay, draft: g.relayInfo.publishDraft, mode: 'publish', ttl_s: ttl },
          { log: (m) => log(g.relay, g.packaging, m) });
        // The service publishes under its own (shortest) form of the namespace.
        const namespace = job.namespace ?? g.namespace;
        log(g.relay, g.packaging, `job ${job.id} ${job.joined ? 'joined' : 'started'}: ${namespace}`);
        await client.waitRunning(job.id);
        for (const p of plays) results.push(await playCase(browser, webUrl, { ...p, namespace }));
      } catch (error) {
        for (const p of plays) results.push({ name: p.name, verdict: 'error', error: String(error).slice(0, 500) });
      } finally {
        if (job && !job.joined) await client.stop(job.id).catch((e) => log('stop failed', String(e)));
      }
    }
  };
  await Promise.all(Array.from({ length: Number(args.concurrency) }, worker));
  return results;
}

/**
 * moq-test-tracks ABR ladders under their profile, `specs` being RELAY:ID keys of
 * cases.ladders: one service job per stream, its plays one after another. A ladder
 * without a profile plays unshaped, with its own `events`.
 */
async function runLadders(browser, webUrl, cases, specs) {
  const ladders = specs.map((spec) => {
    const l = cases.ladders.find((x) => `${x.relay}:${x.id}` === spec);
    if (!l) throw new Error(`unknown ladder ${spec}`);
    if (l.profile && !cases.profiles[l.profile]) throw new Error(`unknown profile ${l.profile}`);
    return { ...l, relayInfo: cases.relays[l.relay] };
  });
  const client = new MttClient({ key: process.env.MTT_API_KEY, base: process.env.MTT_API_BASE });
  const impair = await Impairment.forRelays([...new Set(ladders.map((l) => l.relayInfo.url))]);
  await impair.setup();
  const results = [];
  for (const plays of Map.groupBy(ladders, (l) => `${l.relay} ${l.namespace}`).values()) {
    const { relay, relayInfo, namespace } = plays[0];
    const draft = relayInfo.playDrafts[0];
    const names = plays.map((l) => `${l.profile ? `${l.profile}-` : ''}${l.id}-${relay}-d${draft}`);
    let job;
    try {
      const ttl = Math.ceil(plays.reduce((s, l) => s + (l.minutes ?? minutes) + 2, 0) * 60) + 300;
      job = await client.start({ namespace, relay, draft: relayInfo.publishDraft, mode: 'publish', ttl_s: ttl },
        { log: (m) => log(relay, namespace, m) });
      log(relay, `job ${job.id} ${job.joined ? 'joined' : 'started'}: ${job.namespace ?? namespace}`);
      await client.waitRunning(job.id);
      for (const [i, l] of plays.entries()) {
        const profile = { ...(l.profile ? cases.profiles[l.profile] : {}), ...(l.events ? { events: l.events } : {}) };
        await impair.apply(profile);
        log(l.profile ? `profile ${l.profile}: shaping ${impair.addresses.join(', ')} on ${impair.dev}` : `${l.id}: unshaped`);
        results.push(await playCase(browser, webUrl, { name: names[i], url: relayInfo.url,
          namespace: job.namespace ?? namespace, draft, packaging: l.packaging, expected: l.expected, profile,
          profileName: l.profile, auto: l.auto, level: l.level, minutes: l.minutes, pauseWhenHidden: l.pauseWhenHidden,
          abr: true }, impair));
        await impair.apply({});
      }
    } catch (error) {
      for (const name of names) {
        if (!results.some((r) => r.name === name)) results.push({ name, verdict: 'error', error: String(error).slice(0, 500) });
      }
    } finally {
      if (job && !job.joined) await client.stop(job.id).catch((e) => log('stop failed', String(e)));
    }
  }
  return results;
}

function broadcastCase(cases, spec, variant) {
  const [relay, packaging] = spec.split(':');
  const relayInfo = cases.relays[relay];
  if (!relayInfo) throw new Error(`unknown relay ${relay}`);
  // One element per field, under a prefix that marks CI traffic on the public relays.
  const namespace = `ci/player-soak/${tag}/${relay}/${packaging}${variant ? `/${variant}` : ''}`;
  return { relay, packaging, relayInfo, namespace, spec };
}

const REJOIN_AFTER_LIVE_MS = 30_000;

/** Epoch ms of the broadcaster log's first `[HH:MM:SS.mmm] <text>` line at or after `sinceMs`. */
function broadcasterLogTime(pageLog, text, sinceMs) {
  const day = new Date(sinceMs).toISOString().slice(0, 10);
  for (const m of pageLog.matchAll(/^\[(\d\d:\d\d:\d\d\.\d{3})\] (.*)$/gm)) {
    if (!m[2].startsWith(text)) continue;
    let t = Date.parse(`${day}T${m[1]}Z`);
    if (t > sinceMs + 43_200_000) t -= 86_400_000;
    else if (t < sinceMs - 43_200_000) t += 86_400_000;
    if (t >= sinceMs) return t;
  }
  return null;
}

/** A viewer for a broadcast the relay paused; resolves to its summary. */
async function rejoinPaused(webUrl, c) {
  const browser = await chromium.launch({ channel: process.env.PLAYER_TEST_BROWSER ?? 'chrome', args: browserArgs });
  try {
    return await playCase(browser, webUrl, c);
  } finally {
    await browser.close();
  }
}

/**
 * Publish a synthetic g5-broadcast until the players have had their minutes. With `rejoin`,
 * the first video Forward State 0 starts that viewer and the broadcast stays up until it ends;
 * resolves to its summary, or a `not paused` record.
 */
async function runBroadcaster(webUrl, b, totalMinutes, restartEveryS = 0, rejoin = null) {
  const dir = join(out, `broadcaster-${b.packaging}-${b.relay}`);
  const camera = await prepareCamera(join(out, 'camera'));
  const browser = await chromium.launch({ channel: process.env.PLAYER_TEST_BROWSER ?? 'chrome', args: [...browserArgs,
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${camera.video}`, `--use-file-for-fake-audio-capture=${camera.audio}`] });
  await mkdir(dir, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['camera', 'microphone'] });
  const page = await context.newPage();
  page.on('console', (m) => void appendFile(join(dir, 'console.jsonl'), `${json({ t: Date.now(), type: m.type(), text: m.text() })}\n`));
  const query = broadcasterPageQuery(b, b.query);
  let wentLive = false;
  let viewer = null;
  try {
    await page.goto(`${webUrl}g5-broadcast/?${query}`, { waitUntil: 'domcontentloaded' });
    // Published once the relay accepts the namespace; "live" waits for a catalog subscriber,
    // which moqx-main sends only when a viewer arrives.
    const goLive = async () => {
      await page.locator('#start-camera').click();
      const camera = page.locator('#camera-menu [data-source="camera"]').first();
      if (await camera.isVisible()) await camera.click();
      await page.waitForFunction(() => ['live', 'awaiting subscribe'].includes(document.querySelector('#state')?.textContent ?? ''),
        null, { timeout: 60_000 });
      return Date.now();
    };
    let liveAt = await goLive();
    wentLive = true;
    log('broadcaster', b.namespace, 'published');
    const end = Date.now() + totalMinutes * 60_000;
    while (Date.now() < end) {
      await sleep(5000);
      if (restartEveryS > 0 && Date.now() - liveAt >= restartEveryS * 1000) {
        const stoppedAt = Date.now();
        // While a broadcast runs, the source button is its Stop.
        await page.locator('#start-camera.live').click();
        await page.waitForFunction(() => !document.querySelector('#start-camera')?.classList.contains('live'), null,
          { timeout: 30_000 });
        liveAt = await goLive();
        log('broadcaster', b.namespace, `restarted: published again after ${liveAt - stoppedAt} ms`);
        await appendFile(join(dir, 'ticks.jsonl'), `${json({ t: liveAt, restart: { stoppedAt, liveAt } })}\n`);
      }
      const cells = await page.evaluate(() => ({
        state: document.querySelector('#state')?.textContent,
        cells: Object.fromEntries([...document.querySelectorAll('#diag-grid .cell, #adv-grid .cell')]
          .map((c) => [c.firstChild?.textContent ?? '', c.querySelector('b')?.textContent ?? ''])),
        forward: (document.querySelector('#log')?.textContent ?? '').split('\n')
          .filter((l) => l.includes('] video: Forward State')).join('\n'),
      }));
      const { forward, ...tick } = cells;
      await appendFile(join(dir, 'ticks.jsonl'), `${json({ t: Date.now(), ...tick })}\n`);
      // A pause at go-live comes before any viewer; a later one follows viewers leaving.
      // Only a pause no viewer has since resumed is one the rejoin can test.
      const pausedAt = rejoin && !viewer
        ? broadcasterLogTime(forward, 'video: Forward State 0', liveAt + REJOIN_AFTER_LIVE_MS) : null;
      if (pausedAt !== null && broadcasterLogTime(forward, 'video: Forward State 1', pausedAt) === null) {
        log('broadcaster', b.namespace, `paused by the relay ${Math.round((pausedAt - liveAt) / 1000)} s after going live; `
          + 'a viewer rejoins');
        viewer = rejoinPaused(webUrl, rejoin).then((summary) => ({ summary, pausedAt }));
      }
    }
    if (rejoin && !viewer) return { name: rejoin.name, verdict: 'not paused' };
    if (viewer) {
      const { summary, pausedAt: paused } = await viewer;
      const pageLog = await page.locator('#log').textContent() ?? '';
      const clicked = summary.startup?.clickedEpochMs;
      const resumedAt = clicked == null ? null : broadcasterLogTime(pageLog, 'video: Forward State 1', clicked - 1000);
      const ready = clicked == null || summary.startup?.readyMs == null ? null : clicked + summary.startup.readyMs;
      // Another viewer resumed the broadcast first: playing proves nothing about a resume.
      const verdict = summary.verdict === 'played' && resumedAt == null ? 'inconclusive' : summary.verdict;
      return { ...summary, verdict, rejoin: { pausedAfterLiveS: Math.round((paused - liveAt) / 1000),
        clickToResumeMs: resumedAt == null ? null : resumedAt - clicked,
        resumeToPlayingMs: resumedAt == null || ready == null ? null : ready - resumedAt } };
    }
    return null;
  } finally {
    // The page's own log is the only record of why a broadcast did not publish.
    const pageLog = await page.locator('#log').textContent().catch(() => null) ?? '';
    await writeFile(join(dir, 'log.txt'), pageLog);
    if (!wentLive) log('broadcaster', b.namespace, `never published; page log:\n${pageLog.slice(-2000)}`);
    await page.locator('#start-camera.live').click().catch(() => {});
    await sleep(1000);
    await browser.close();
  }
}

const recoveryCell = (rec) => {
  if (!rec || (rec.events.length === 0 && rec.endedFrozenMs == null)) return '—';
  const flags = [rec.unrecovered ? `${rec.unrecovered} unrecovered` : '', rec.unsettled ? `${rec.unsettled} unsettled` : '',
    rec.endedFrozenMs != null ? `ended frozen ${Math.round(rec.endedFrozenMs / 1000)} s` : '']
    .filter(Boolean).join(', ');
  return `${rec.events.length}, ${rec.freshFrameAfterMsMax ?? '—'} / ${rec.stableLatencyAfterMsMax ?? '—'}${flags ? ` (${flags})` : ''}`;
};
const latencyCell = (r, media) => {
  const lat = Object.entries(r.latency ?? {}).find(([k]) => k.startsWith(`${media}/`))?.[1];
  return lat ? `${Math.round(lat.p50)} / ${Math.round(lat.p95)}` : '—';
};
const abrRow = (r) => {
  const { abr, playback: pb } = r;
  const first = abr.logged.switches.find((s) => s.direction === 'down');
  const reasons = [Object.entries(abr.logged.reasons).map(([kind, n]) => `${kind} ×${n}`).join(', '),
    first?.reason ? `first: ${first.reason}` : ''].filter(Boolean).join('; ');
  return `| ${r.name} | ${abr.timeAtLevelS.map((l) => `${l.kbps}k ${l.seconds} s`).join(', ') || '—'} `
    + `| ${abr.downshifts} / ${abr.upshifts} | ${abr.firstDownshiftS ?? '—'} | ${reasons || '—'} `
    + `| ${pb.audioGaps.count} / ${pb.audioGaps.totalMs} / ${pb.audioGaps.p99Ms ?? '—'} | ${r.player?.audioUnderruns ?? '—'} `
    + `| ${latencyCell(r, 'video')} | ${latencyCell(r, 'audio')} |`;
};
const abrScoreRow = (r) => {
  const s = r.abr.score;
  if (!s) return `| ${r.name} | — | — | — | — | — | — |`;
  const or = (v) => (v === null ? '—' : v);
  return `| ${r.name} | ${s.meanMbps} / ${or(s.capacityMbps)} | ${or(s.utilisation)} | ${or(s.overCapacityS)} `
    + `| ${s.switches} / ${s.switchedMbps} | ${s.rebufferS} | ${s.qoePerMin} |`;
};
const catchUpCell = (c) => (c ? `${c.rateUps} / ${(c.timeAtRateMs / 1000).toFixed(1)} s` : '—');
const startupCell = (b) => (b ? [b.transportConnectedMs, b.setupCompleteMs, b.catalogReceivedMs, b.firstObjectReceivedMs,
  b.firstFrameRenderedMs].map((v) => (v == null ? '—' : Math.round(v))).join(' / ') : '—');

async function report(results) {
  const rows = results.map((r) => {
    const lat = Object.entries(r.latency ?? {}).find(([k]) => k.startsWith('video/'))?.[1];
    const pb = r.playback;
    return `| ${r.name} | ${r.verdict} | ${r.startup?.readyMs ?? '—'} | ${pb ? `${pb.stalls.count} / ${pb.stalls.totalMs} ms` : '—'} `
      + `| ${pb ? `${pb.frozen.count} / ${pb.audioGaps.count}` : '—'} | ${pb?.fps.mean ?? '—'} `
      + `| ${lat ? `${Math.round(lat.p50)} / ${Math.round(lat.p95)} / ${Math.round(lat.driftMs)}` : '—'} `
      + `| ${r.player ? `${r.player.framesDropped} / ${r.player.audioUnderruns}` : '—'} `
      + `| ${recoveryCell(r.recovery)} | ${catchUpCell(r.catchUp)} | ${startupCell(r.startup?.breakdownMs)} `
      + `| ${r.error ? r.error.replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 80)
        : r.publisherEnded ? `publisher ended at ${r.publisherEnded.atS} s`
          : r.rejoin ? `paused ${r.rejoin.pausedAfterLiveS} s after live; `
            + `click → resume ${r.rejoin.clickToResumeMs ?? '—'} ms, resume → playing ${r.rejoin.resumeToPlayingMs ?? '—'} ms`
            : ''} |`;
  });
  const md = [`### Player soak ${runId} (${minutes} min per case`
    + `${args['player-query'] ? `, player ${args['player-query']}` : ''})`, '',
    '| case | verdict | ready ms | stalls / time | frozen / audio gaps | fps | video latency p50 / p95 / drift ms '
      + '| dropped / underruns | recovery: events, max fresh / settled ms | catch-up: starts / time at rate ≠ 1 '
      + '| startup: connect / setup / catalog / object / frame ms | error |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|', ...rows, ''];
  const ladders = results.filter((r) => r.abr);
  if (ladders.length) {
    md.push('#### ABR ladders', '', '| case | time at each level | down / up shifts | first downshift s '
      + '| downshift reasons | audio gaps n / total / p99 ms | audio underruns | video latency p50 / p95 ms '
      + '| audio latency p50 / p95 ms |', '|---|---|---|---|---|---|---|---|---|', ...ladders.map(abrRow), '');
    md.push('#### ABR score', '', '| case | played / capacity Mbps | utilisation | over capacity s '
      + '| switches / Mbps switched | rebuffer s | QoE per min |', '|---|---|---|---|---|---|---|',
      ...ladders.map(abrScoreRow), '');
  }
  const paused = results.filter((r) => r.hiddenPause);
  if (paused.length) {
    md.push('#### Hidden-tab pause', '', '| case | hide | hidden s | paused | first fresh frame ms '
      + '| after return: stalls n / ms | frozen n / ms | MSE playhead nudges | player stalls |',
      '|---|---|---|---|---|---|---|---|---|',
      ...paused.flatMap((r) => r.hiddenPause.map((h, i) => `| ${r.name} | ${i + 1} | ${Math.round(h.hiddenMs / 1000)} `
      + `| ${h.paused ?? 'no'} | ${h.freshFrameAfterMs ?? '—'} | ${h.stalls.count} / ${h.stalls.totalMs} `
      + `| ${h.frozen.count} / ${h.frozen.totalMs} | ${h.playheadNudges ?? '—'} | ${h.playerStalls} |`)), '');
  }
  const text = md.join('\n');
  await writeFile(join(out, 'summary.md'), text);
  await writeFile(join(out, 'summary.json'), `${json({ runId, minutes, results })}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  console.log(text);
}

await mkdir(out, { recursive: true });
log(`soak evidence: ${out}`);
const cases = JSON.parse(await readFile(args.cases, 'utf8'));
let failed = false;
try {
  await buildOnce();
  const webUrl = await startPages();
  if (args.broadcaster) {
    const b = { ...broadcastCase(cases, args.broadcaster, args.variant), params: cases.broadcastParams,
      query: args.variant ? variantProfile(cases, args.variant).broadcastQuery : undefined };
    const adverseMinutes = Number(args['adverse-minutes']);
    const adverse = adverseMinutes > 0 && cases.adverse.broadcasts.includes(args.broadcaster)
      ? cases.adverse.broadcasts.length * (adverseMinutes + 2) : 0;
    const playMinutes = args.variant ? adverse : Math.max(b.relayInfo.playDrafts.length * (minutes + 1), adverse);
    const draft = b.relayInfo.playDrafts[0];
    const rejoin = args.variant ? null : { name: `rejoin-g5-${b.packaging}-${b.relay}-d${draft}`, url: b.relayInfo.url,
      namespace: b.namespace, draft, packaging: b.packaging, expected: cases.broadcastExpected, minutes: 0.5, waitS: 60 };
    const result = await runBroadcaster(webUrl, b, playMinutes + Number(args['lead-minutes']),
      args.variant === 'restart' ? cases.restartEveryS : 0, rejoin);
    if (result) {
      await report([result]);
      failed = !['played', 'not paused', 'inconclusive'].includes(result.verdict);
    }
  } else {
    const browser = await chromium.launch({ channel: process.env.PLAYER_TEST_BROWSER ?? 'chrome', args: browserArgs });
    let results = [];
    if (args.mtt) results = await runMtt(browser, webUrl, cases);
    if (args.ladder) results.push(...await runLadders(browser, webUrl, cases, args.ladder.split(',')));
    if (args['broadcast-player']) {
      const profile = args.profile ? cases.profiles[args.profile] : null;
      if (args.profile && !profile) throw new Error(`unknown profile ${args.profile}`);
      const specs = args['broadcast-player'].split(',');
      let impair = null;
      if (profile && (profile.netem || profile.down || profile.up || profile.events?.some((e) => e.blackoutS))) {
        impair = await Impairment.forRelays(specs.map((spec) => broadcastCase(cases, spec).relayInfo.url));
        await impair.setup();
        await impair.apply(profile);
        log(`profile ${args.profile}: shaping ${impair.addresses.join(', ')} on ${impair.dev}`);
      }
      for (const spec of specs) {
        const b = broadcastCase(cases, spec, profile?.variant);
        for (const draft of profile ? b.relayInfo.playDrafts.slice(0, 1) : b.relayInfo.playDrafts) {
          const prefix = profile ? `${args.profile}-` : '';
          results.push(await playCase(browser, webUrl, { name: `${prefix}g5-${b.packaging}-${b.relay}-d${draft}`,
            url: b.relayInfo.url, namespace: b.namespace, draft, packaging: b.packaging, expected: cases.broadcastExpected,
            waitS: Number(args['wait-s']), profile, profileName: args.profile }, impair));
        }
      }
    }
    await browser.close();
    await report(results);
    failed = results.length === 0 || results.some((r) => r.verdict !== 'played');
  }
} catch (error) {
  console.error(error);
  failed = true;
} finally {
  for (const c of children) { try { process.kill(-c.child.pid, 'SIGTERM'); } catch { c.child.kill('SIGTERM'); } }
}
process.exit(failed ? 1 : 0);
