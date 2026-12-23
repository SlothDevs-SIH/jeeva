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
| `server/server.ts` | The live server. No dependencies and no database: an append-only log holds a random case code, times, the hospital, the need, its answer and whether it was kept |
| `src/city/` | The 3D road map |
| `src/landing/`, `src/app/` | The site, and the crew, hospital, family and control screens |
| `scripts/build-roads.mjs` | Turns an OpenStreetMap extract into `public/mumbai-roads.json` |

## The one formula

`expected minutes = drive + (1 - chance of yes x promises kept) x (minutes lost at a wrong door + drive to the next capable hospital)`

- **Chance of yes** starts from the hospital's own past answers. A fresh report moves it, and the report fades with age. Good news fades faster than bad news. Silence counts as "not yes".
- **Drive** is worked out on real roads, by hour and rain.
- Hospitals too far past the nearest one drop to the end of the list. Those limits are placeholders that a medical lead must set.

## Tests

`npm test` runs the rules, server and simulation tests. `npm run test:browser` drives real Chrome through a two-device case, a tunnel and a reload with the server switched off (build first; needs Google Chrome).

## What the simulation says, honestly

With the default settings (evening traffic, 1,000 made-up patients) the typical trip is about 2 minutes **longer** with Jeeva, and the slowest 1 in 10 drop from about 67 minutes or more to about 42. On average that is roughly 4 to 7 minutes better. About a quarter of patients gain, nearly half see no change, and about a third lose a little. More than half of the average gain comes from better ranking alone, before anyone is asked. These numbers come from invented hospitals and stated assumptions. Never present them as real-world results or lives saved.

## Not built

Real phone calls (answers come through a web page), HTTPS and real logins, agreements with any hospital, medical review, and a check of the Hindi and Marathi by a native-speaking medic.

`public/mumbai-roads.json` is built from OpenStreetMap data, © OpenStreetMap contributors, under the [Open Database Licence](https://opendatacommons.org/licenses/odbl/). Fonts: Anybody and Instrument Sans, SIL Open Font License.
