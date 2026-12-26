# Jeeva: find the hospital that says yes

A map can find the nearest hospital. It cannot tell you which one will say yes. Jeeva asks three capable hospitals at once while the ambulance is already moving, a named duty doctor accepts, the crew confirms one, and on arrival it records whether the promise was kept. That record decides who is asked first next time.

**This is a student prototype. Not for real emergencies: call 108 or 112.** Every hospital, bed, doctor and answer in it is invented. The roads are real.

[Live demo](https://sohampatki31-off.github.io/jeeva/) | [Demo video](https://sohampatki31-off.github.io/jeeva/demo.mp4)

The live demo runs inside one browser tab, with no server. Use **Try it** there to be the hospital and answer the ambulance. To link two devices, run it yourself:

## Run it

Needs Node.js 22.18 or newer. After the first install it needs no internet.

```
npm install
npm run build
npm start
```

Open http://localhost:4600. On this computer every screen opens without a code.

To use phones on the same Wi-Fi: `npm start -- --lan`, then open the address it prints on the phone. The crew code is printed too; each hospital's code is on the control screen. Windows may ask to allow Node through the firewall. Use this only on a network you trust: the connection is plain HTTP.

## Three-minute demo

1. Laptop: open the control screen, then the crew screen. Phone: join as **Causeway Heart and Neuro**.
2. Crew: Stroke, Sion Circle, Ask three hospitals. The phone rings (tap the bell first for sound).
3. Phone: "Maybe, call the doctor", type a name, accept. The crew sees that name.
4. Crew: press **Test a tunnel**, then choose the hospital. It says "Not sent yet". Leave the tunnel and it goes.
5. On arrival press **Turned away** instead. Jeeva asks again from that door, and the broken promise counts against that hospital.
6. Control: turn on monsoon rain or make a hospital full, and watch the next ranking change.

No Wi-Fi? The landing page has both screens side by side and works without the server.

## What is where

| Path | What it does |
|---|---|
| `src/engine/` | All the rules. No screen, no network, no clock inside, so the server, browser and tests run the same code |
| `src/engine/params.ts` | Every assumption in one place, with where it came from |
| `src/engine/mumbai.ts` | The city pack: hospitals, flood spots, pick-up places. A new city is a new pack, a road file, and one line in `city.ts` |
| `src/engine/sim.ts` | The simulation behind the "Test it" section |
| `server/server.ts` | The live server for the demo screens. Still no npm dependencies. Hands every newer address to `server/api.ts` |
| `server/api.ts`, `server/orchestrator.ts` | The REST API below, and the flow behind it: request, three asks, calls, answers, confirm, outcome |
| `server/store.ts` | The durable store: Node's built-in SQLite, laid out like the PostgreSQL design (requests, asks, beds, an append-only event log) |
| `server/fastmem.ts`, `server/queue.ts` | Redis-style fast memory (idempotency, rate limits, deadlines, live messages) and the job queue with retries, dead letters and a circuit breaker, both in-process |
| `server/auth.ts`, `server/validate.ts` | Signed login tokens, roles, per-record checks, PIN hashing, webhook signatures, and strict input checks |
| `server/telephony.ts` | The call service and a simulated phone provider |
| `src/engine/ml.ts`, `src/engine/twin.ts` | The acceptance model (trained, measured, kept in shadow) and the digital twin |
| `src/city/` | The 3D road map |
| `src/landing/`, `src/app/` | The site, and the crew, hospital, family and control screens |
| `scripts/build-roads.mjs` | Turns an OpenStreetMap extract into `public/mumbai-roads.json` |

## The one formula

`expected minutes = drive + (1 - chance of yes x promises kept) x (minutes lost at a wrong door + drive to the next capable hospital)`

- **Chance of yes** starts from the hospital's own past answers. A fresh report moves it, and the report fades with age. Good news fades faster than bad news. Silence counts as "not yes".
- **Drive** is worked out on real roads, by hour and rain.
- Hospitals too far past the nearest one drop to the end of the list. Those limits are placeholders that a medical lead must set.

## The server API

The demo screens use their own simple routes (`/api/enter`, `/api/do/...`, `/api/stream/...`). Next to them the server now has the API from the study guide, over the same rules and the same hospitals:

| Address | Who | Does |
|---|---|---|
| `POST /api/token` | anyone with a code | Swaps an access code for a signed token (JWT, 1 hour; doctor and admin 15 minutes) |
| `POST /api/requests` | ambulance | Starts asking. Needs an `Idempotency-Key` header: a double tap gives the same request back |
| `GET /api/requests/{id}/stream` | that ambulance | Live updates (Server-Sent Events). The whole state comes first, then every change |
| `POST /api/asks/{id}/answer` | that hospital's desk | `{"digit":"1"}` maybe, call the doctor; `{"digit":"2","reason":"No bed free"}` no |
| `POST /api/asks/{id}/accept` | that hospital's duty doctor | `{"doctor":"Dr Meera Rao","pin":"123456"}` |
| `POST /api/requests/{id}/confirm` | that ambulance | `{"hospital":"causeway"}`. Holds a bed and releases the others in one transaction; `409` if the last bed just went |
| `POST /api/requests/{id}/outcome` | that ambulance | `{"treated":false}` asks three new hospitals from that door |
| `POST /webhooks/telephony` | the phone provider | Key presses and call status, signed with HMAC (`X-Signature: t=...,v1=...`) |
| `GET /healthz` | anyone | `{"ok":true,"db":"ok"}`, or 503 if the database is broken |
| `GET /metrics` | anyone who can reach the server | Prometheus text: requests, asks, time to first answer, time to yes, silent share, broken promises, queue, circuit breaker, HTTP errors |
| `GET /api/model`, `GET /api/twin?runs=10` | control screen or admin | The model report and the digital twin scenarios (both also on the control screen) |
| `GET /a/{token}`, `POST /a/{token}` | whoever holds the SMS link | The fallback after a missed call: a plain answer page (or JSON with `Accept: application/json`). Looking does not use the link; answering `digit=1` or `digit=2` does. One use, 10 minutes |

Errors are JSON `{"error": "..."}` with 400 bad input, 401 not logged in, 403 not allowed, 404, 409 conflict, 429 too many (with `Retry-After`).

**Getting a token.** Use the same codes as the screens. The crew code gives an ambulance token, a hospital code a desk token, a hospital code plus that hospital's duty doctor PIN a doctor token. The PINs are new each start and only this computer can read them: they are in the control data (`curl --max-time 1 localhost:4600/api/stream/control/all`, field `pins`), and on the control screen next to each hospital's code. On this computer, `{"role":"admin"}` with no code gives an admin token.

```
curl -X POST localhost:4600/api/token -H "Content-Type: application/json" -d "{\"code\":\"123456\"}"
curl -X POST localhost:4600/api/requests -H "Content-Type: application/json" -H "Authorization: Bearer <token>" \
  -H "Idempotency-Key: 7f3c-91ab-0001" -d "{\"need\":\"stroke\",\"ageBand\":\"older\",\"place\":\"dadar\"}"
```

**Settings** (environment variables):

| Variable | Default | What |
|---|---|---|
| `PORT` | 4600 | Port |
| `DATABASE_FILE` | `data/jeeva.db` | The SQLite file. Back up this file (and `data/jeeva-log.jsonl`) to keep the records |
| `JEEVA_SECRET` | random each start | Signs login tokens. At least 32 characters. Without it every token stops working when the server restarts |
| `JEEVA_WEBHOOK_SECRET` | random each start | Shared with the phone provider to sign webhooks |
| `PUBLIC_URL` | worked out at start | The address a desk's phone uses to reach this server, for SMS answer links. Without it: the first Wi-Fi address with `--lan`, else `http://localhost:PORT`. A domain here must also be in `ALLOWED_HOSTS` |
| `ALLOWED_HOSTS` | none | Extra host names to answer to, comma-separated, e.g. a domain in front of Docker. Without it only `localhost` and IP addresses work |

**What is real now and what is still simulated.**

- Real: the store (requests, asks, beds and every event survive a restart; confirming is one transaction and two confirms for one last bed give one 200 and one 409), signed tokens with roles and per-record checks, hashed PINs, input checks, rate limits, idempotency keys, signed webhooks, the queue with retries and a circuit breaker, timers rebuilt from the store after a restart (a "maybe" nobody accepts is released after 10 minutes, a bed hold returns after 45), live updates, health and metrics, and the SMS answer page (a hospital that missed the call can still say yes or no by the one-time link; the store keeps the missed call in its record).
- Simulated: the phone calls. A simulated provider plays every hospital's phone (each one acts out its invented manner), so no call or SMS leaves the computer. A real provider such as Exotel would plug into the same interface, but none is connected and none has been tried.
- In-process stand-ins: SQLite stands in for PostgreSQL, and the fast memory and queue live inside the server instead of Redis and BullMQ. They are written to the same interfaces so a real Postgres or Redis client could replace them, but that has not been done, so the server runs as one process on one machine.
- The model report trains on **invented** history until the server has recorded at least 200 real answers, and says so in its reply. The live ranking still uses the simple rule; the model only runs in shadow. The twin's numbers are simulated too. The control screen shows both, plus time to first answer, time to yes, silent share and broken promises, each marked as coming from invented hospitals.
- The REST requests and the demo screens share hospitals, ranking and records, but a request made through the API does not appear on the demo screens.

## Tests

`npm test` runs the rules, server, store, queue, security, call service, model, twin and API tests (the API tests start a real server on a spare port with an in-memory database). `npm run test:browser` drives real Chrome through a two-device case, a tunnel, the control screen's PINs, model, twin and numbers, and a reload with the server switched off (build first; needs Google Chrome).

## What the simulation says, honestly

With the default settings (evening traffic, 1,000 made-up patients) the typical trip is about 2 minutes **longer** with Jeeva, and the slowest 1 in 10 drop from about 67 minutes or more to about 42. On average that is roughly 4 to 7 minutes better. About a quarter of patients gain, nearly half see no change, and about a third lose a little. More than half of the average gain comes from better ranking alone, before anyone is asked. These numbers come from invented hospitals and stated assumptions. Never present them as real-world results or lives saved.

## Not built

Real phone calls and SMS (a simulated provider plays the hospitals), a real PostgreSQL and Redis (stand-ins run inside the server), HTTPS, user accounts beyond shared access codes, agreements with any hospital, medical review, and a check of the Hindi and Marathi by a native-speaking medic.

`public/mumbai-roads.json` is built from OpenStreetMap data, © OpenStreetMap contributors, under the [Open Database Licence](https://opendatacommons.org/licenses/odbl/). Fonts: Anybody and Instrument Sans, SIL Open Font License.
