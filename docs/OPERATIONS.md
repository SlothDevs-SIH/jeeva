# Running Jeeva

This is a student prototype. Every hospital in it is invented. Do not use it for a real emergency: call 108 or 112.

## Shape

One Node process (`server/server.ts`) serves the built site, the JSON API and the live streams. It is a modular monolith: the engine (`src/engine/`), the store, the queue and the auth code are separate modules in one program, not separate services.

| Piece | Default | Larger deployment (`--profile full`) |
|---|---|---|
| Records (answers, outcomes, promises kept) | Embedded SQLite file, `DATABASE_FILE` | PostgreSQL with PostGIS |
| Timers, locks, short-lived state | In-process fast memory | Redis |
| Routing | The road file in `public/` | OSRM, with the road file as fallback |
| Live updates | One NDJSON stream per screen | Same |

## Environments

| | How | Data |
|---|---|---|
| Development | `npm run dev` (Vite on 5190) + `npm start` (API on 4600) | `data/` in the repo, ignored by git |
| Staging | `docker compose up --build` on a test machine, its own `JEEVA_SECRET` | Its own volume; may be wiped |
| Production | The same image, tagged by commit, behind an HTTPS reverse proxy | Volume on a disk that is backed up (below) |

The same image moves from staging to production; only environment variables differ.

Variables: `PORT` (default 4600), `DATABASE_FILE` (default `/app/data/jeeva.db` in the image), `JEEVA_SECRET` (session signing; long and random, never committed). With the `full` profile also `DATABASE_URL`, `REDIS_URL`, `OSRM_URL`.

HTTPS matters beyond privacy: phones only give their location to a secure page, so on plain HTTP the crew's "Use my location" says so and they pick the place by hand.

CI (`.github/workflows/ci.yml`) runs `npm ci`, `tsc --noEmit`, `npm test` and `npm run build` on every push and pull request. `site.yml` publishes the in-browser demo to GitHub Pages from `main`.

## Health checks

- `GET /healthz` returns `200 {"ok":true}` while the process can serve. It needs no login and does no heavy work. The image's `HEALTHCHECK` calls it every 15 s; Docker or Compose restarts a container that fails three times.
- `GET /metrics` returns Prometheus text for the numbers below.
- A container that cannot write its records logs it and keeps serving live cases: a full disk must not stop an ambulance. Alert on that log line.

## Metrics to watch

These are targets to watch, not results claimed.

| Metric | Meaning | Why it matters |
|---|---|---|
| Time to first answer | Request sent to first hospital reply | Is the three-at-once ask working |
| Time to yes | Request sent to a named doctor accepting | The number the crew feels |
| Silent share | Asks that timed out with no reply | A desk that is not watching its screen |
| Broken promises | Said yes, then turned the ambulance away | The record that reorders hospitals |
| Error rate | 5xx responses and failed record writes | Server health |

Also: open streams, outbox replays (requests arriving with an `Idempotency-Key` already seen), and request latency.

## Scaling

- Vertical first: one small machine carries a city's ambulance traffic; requests are few and small.
- Horizontal needs a stateless app. Move records to PostgreSQL and timers, locks and the idempotency record to Redis, then run several app containers behind the proxy. Each live stream is held by one container, so a change made on one must reach the others (Redis pub/sub) before it can be pushed.
- SQLite is single-writer and lives on one disk, so the default build is one container. That is a deliberate trade for having nothing else to run.

## Consistency or availability (CAP)

When the network splits, a system has to choose.

- Bed confirmation chooses consistency. One bed, two ambulances: the second must be told no (409), not given a promise that cannot be kept. A crew with no signal sees "Not sent yet", never a fake yes.
- Phone numbers and the last plan choose availability. They are cached on the phone (IndexedDB), so a crew in a tunnel still sees the plan, the hospital numbers and 108.
- Offline taps are saved in the phone's outbox and sent later with the same `Idempotency-Key`, so the server counts each one once.

## Backup and restore (SQLite)

The records are one file, `DATABASE_FILE`, plus the JSONL log beside it in `/app/data`.

Back up with SQLite's online backup, which is safe while the app writes (copying the file mid-write is not):

```
docker compose exec app node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync(process.env.DATABASE_FILE).exec(\"VACUUM INTO '/app/data/backup-\"+Date.now()+\".db'\")"
docker compose cp app:/app/data/backup-<time>.db ./backups/
```

Run it on a schedule and keep copies off the machine. Test a restore now and then; an untested backup is a hope.

Restore:

```
docker compose stop app
docker compose cp ./backups/backup-<time>.db app:/app/data/jeeva.db
docker compose start app
```

The app rebuilds its rankings from the records on start. Live cases are not restored: they hold no identities and expire within hours, and crews with an open case keep their last plan on the phone and can phone ahead.

## What we deliberately do not use

| Tool | Why not |
|---|---|
| Kafka | Built for huge event streams. A city produces a few events a minute; a table and a log are enough. |
| Microservices | Harder to run, debug and deploy. One well-divided program can be split later along its module lines if it ever needs to be. |
| Kubernetes | For many containers on many machines. One container, or a few behind a proxy, does not need it. |
