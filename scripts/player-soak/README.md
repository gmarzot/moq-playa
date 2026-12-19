# Player soak

Plays live MoQT streams in headless Chrome, several minutes per case, and
records the whole run: the page's 250 ms playback samples (playhead, presented
frames, picture digest, audio level), and each second the player's stats,
its session and recovery events, and per-object latency from the objects'
capture times (draft-frindell timestamps, LOC Timestamp or prft).

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chrome
# moq-test-tracks streams, started through the service API
MTT_API_KEY=… pnpm test:player:soak --mtt --minutes 5
# one case
MTT_API_KEY=… pnpm test:player:soak --mtt --minutes 5 --only aiomoqt-relay:cmaf
# a synthetic g5-broadcast (generated fake camera and microphone) and its player
pnpm test:player:soak --broadcaster aiomoqt-relay:loc --tag t1 &
pnpm test:player:soak --broadcast-player aiomoqt-relay:loc --tag t1
```

Relays, packagings and the test-track namespaces are in `cases.json` (a case
with an `id` and its own `namespace` is a clip; `--only RELAY:ID`); each
relay's `playDrafts` lists the drafts its players use (draft 18 against the
draft-22 relay is the relay-versus-draft A/B). Each stream also plays once on
its relay's first draft in every latency mode listed in `mttLatencies`, as
`mtt-<case>-<relay>-d<draft>-<mode>`. Synthetic broadcasts publish as
`ci/player-soak/<run>/<relay>/<packaging>`. `--skip-build` reuses built
workspace packages.

When the relay pauses a broadcast after its viewers leave (video Forward State 0
at least 30 s after it went live), the broadcaster job opens one 30 s viewer,
`rejoin-g5-<packaging>-<relay>-d<draft>`, which has to resume it. Its row adds
click → resume and resume → playing times. A broadcast never paused reports
`not paused`, and one another viewer resumed first reports `inconclusive`;
neither fails.

Evidence goes to `reports/player-soak/<run>/`: per case `samples.jsonl`,
`ticks.jsonl`, `console.jsonl` and `summary.json`; per run `summary.json` and
`summary.md`. Metrics: startup time, stalls and rebuffer ratio, frozen picture,
audio gaps (count, total, longest, p99), frame rate per minute, latency p50/p95/max per minute and its
drift, and the player's dropped frames, audio underruns, gaps, A/V skew and
cushion, and rate catch-up (`catchUp`): rate-up starts and time at a playout rate other
than 1, from the video element on the MSE path and the rate audio buffers are scheduled at
on the Web Audio path. Report-only, except that the run fails when a case does not play, or
when its catalog lists an audio track that is never heard (`no-audio`).

## Adverse profiles

`--profile NAME` plays each broadcast it is given (comma-separated, one after
another, first play draft only) under a profile from `cases.json`:

| profile | what |
|---|---|
| `lossy` | 2% loss, 40 ± 10 ms each way |
| `jitter` | 60 ± 20 ms, normal distribution (reorders) |
| `capped` | 3 Mbit/s down with a 200-packet queue, 30 ms each way |
| `wifi` | netem slots (bursts every 20–60 ms), 0.5% loss |
| `bursty` | downlink held and released in slots 20–450 ms apart, 20 ms each way |
| `bursty-smooth` | `bursty`, played with `latencyMode: 'smooth'` |
| `blackouts` | all relay traffic dropped for 3 s at 30 s and 10 s at 75 s |
| `hidden-tab` | tab hidden for 5 s at 30 s and 20 s at 75 s |
| `republish` | plays `…/<packaging>/restart`, whose broadcaster (`--variant restart`) stops and starts every `restartEveryS` |
| `trace-step` | downlink 8 Mbit/s, 2.2 Mbit/s at 60 s, 1 Mbit/s at 120 s, 8 Mbit/s again at 180 s; 30 ms each way, 200-packet queue; ladders only |
| `trace-cell` | downlink rate stepping every 5–10 s through a fixed sequence between 0.9 and 8 Mbit/s; 30 ms each way, 200-packet queue; ladders only |
| `group-burst` | plays `…/<packaging>/burst`, unshaped; its broadcaster (`--variant burst`) makes 2.5 s groups and sends each whole group at once when the next starts (`groupBurst=1`); dispatch only, never scheduled |

A profile with a `variant` has its own broadcaster, on `…/<packaging>/<variant>`, which
adds the profile's `broadcastQuery` to the g5-broadcast page URL.

`--ladder RELAY:ID[,…]` plays a moq-test-tracks ABR ladder from `cases.ladders`
(MTT_API_KEY) under its profile, first play draft only: `ladder-cmaf` and
`ladder-loc` in Auto from the top rung, `ladder-loc-top` held on the top rung (LOC,
where the playback pipeline's late-audio handling runs),
`ladder-trace-{step,cell}-{loc,cmaf}` in Auto under the rate traces for 5 min
each, and `ladder-cmaf-hidden-pause` unshaped in Auto with `pauseWhenHidden`, muted
and hidden 90 s at 30 s and 150 s at 180 s (6.75 min). A profile's `trace` lists
`{ atS, down }` steps, applied that many seconds after playback starts. Ladders on
one stream share its job and play one after another. Their summary adds the time at
each rendition, down- and upshifts, the first downshift and the reasons the player
logged, and an ABR score: mean video bitrate played, switches and the Mbps they
moved, rebuffer seconds and QoE per minute played (Σ bitrate·s − Σ|Δbitrate| − 4.3 ×
rebuffer s, in Mbps, as in MPC, Yin et al. 2015). With a rate in the profile it adds
the mean capacity, utilisation (bitrate played over capacity) and the seconds on a
rung above capacity. The hidden-pause case adds `hiddenPause`: per return, whether
delivery paused, the first fresh frame, and the stalls, frozen pictures, MSE playhead
nudges and player stall events that followed. Report-only.

```bash
MTT_API_KEY=… pnpm test:player:soak --ladder aiomoqt-relay:ladder-loc,aiomoqt-relay:ladder-loc-top --minutes 3
```

Shaping uses `tc` netem through sudo (`impair.mjs`), on disposable CI runners,
never a shared host. In CI the shaped player runs in a network namespace
(`netns.sh`, `SOAK_NETNS`) and its veth pair is shaped in both directions; the
runner's own BPF ingress filter would keep relay traffic from an ingress
redirect. Elsewhere only traffic with the relays' IPv4 addresses is shaped,
ingress through an IFB device. A hidden tab is a page brought to front over the
player, or an emulated visibility state where headless Chrome keeps the covered
page visible (`method` in the evidence).

Per disruption (or, without scheduled ones, per frozen picture; one still open
in the run's last 15 s is left out) the summary
gives the first fresh frame after it ends, the picture outage, and when video
latency settles: 5 s in a row within 1.2 × its pre-disruption median + 50 ms.
It also gives the startup breakdown (transport, setup, catalog, first object,
first frame, ms after load). A profile case fails as `unrecovered` when no fresh
frame follows a disruption.

```bash
pnpm test:player:soak --broadcaster aiomoqt-relay:cmaf --tag t1 --adverse-minutes 3 &
pnpm test:player:soak --broadcast-player aiomoqt-relay:cmaf --tag t1 --profile blackouts --minutes 3
```

CI: `.github/workflows/player-soak.yml`, on demand and nightly; it needs the
`MTT_API_KEY` repository secret (a moq-test-tracks key with the `run` role).
Each profile gets one runner for the `adverse.broadcasts`, and each ladder stream
one runner (`ladder-player`); a pull request runs only the profiles marked
`smoke`, and no ladder. Scheduled runs and pull-request smokes skip during a moq-test
quiet window, scheduled runs also while moq-test is busy (`gh run rerun` retries a
skipped run later); dispatches don't check. A dispatch's `only` takes a comma-separated
list, e.g. `bursty,bursty-smooth` plays both against the same broadcasts. Its
`player_query` (`--player-query`, `PLAYER_QUERY`) is appended to every player page URL,
e.g. `congestionControl=throughput`; the acceptance page passes `congestionControl` to the
player.

```bash
gh workflow run player-soak.yml -f only=group-burst -f adverse=true
gh workflow run player-soak.yml -f only=group-burst -f adverse=true -f player_query=congestionControl=throughput
```
