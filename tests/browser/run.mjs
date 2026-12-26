// A whole case in real Chrome: two devices, a tunnel, a refusal at the door, and a reload with the server switched off.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { DIR, launch } from './cdp.mjs'
import { createApp } from '../../server/server.ts'
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'), dist = path.join(root, 'dist'); if (!fs.existsSync(dist)) { console.error('Run "npm run build" first.'); process.exit(2) }
const app = createApp({ logFile: DIR + '/log.jsonl', dist, pace: 0.8 }), port = 4620; await new Promise(r => app.server.listen(port, '127.0.0.1', r)); const u = `http://localhost:${port}/#/`
let bad = 0; const ok = (c, m) => { if (!c) bad++; console.log(c ? 'PASS' : 'FAIL', m) }, has = (p, s, ms = 15000) => p.until(`document.body.innerText.includes(${JSON.stringify(s)})`, ms), text = p => p.eval(() => document.body.innerText)
const guard = setTimeout(() => { console.error('FAIL took too long'); process.exit(1) }, 100000)
const [A, B] = await Promise.all([launch(9601), launch(9602)])
try {
  const [crew, desk] = await Promise.all([A.open(u + 'crew', 390, 800, { mobile: true }), B.open(u + 'hospital/causeway', 390, 800, { mobile: true })])
  ok(await has(crew, 'What does the patient need?') && await has(desk, 'No requests right now'), 'both screens open')
  await crew.click('Stroke'); await crew.click('Ask three hospitals'); ok((await text(crew)).includes('Choose what the patient needs and where'), 'cannot send before choosing the place'); await crew.click('Sion Circle'); await crew.click('Ask three hospitals'); ok(await has(crew, 'Keep driving'), 'the ambulance leaves before anyone answers'); ok(await has(desk, 'Can you take this patient?'), 'the other device rings')
  await desk.sleep(700); await desk.click('We cannot'); await desk.click('No bed free'); ok(await has(desk, 'Why not?', 500), 'a double tap on We cannot does not pick a reason'); await desk.click('Back'); await desk.sleep(700)
  await desk.click('Maybe, call the doctor'); await has(desk, 'Duty doctor'); await desk.eval(() => document.querySelector('form input').focus()); await desk.send('Input.insertText', { text: 'Meera Rao' }); await desk.click('I accept this patient'); ok(await has(crew, 'Dr Meera Rao'), 'the crew sees the doctor by name')
  ok(!(await text(crew)).includes('No doctor has said yes here yet'), 'no contradiction above the yes')
  await crew.click('Test a tunnel'); ok(await has(crew, 'No signal'), 'tunnel: says No signal'); await crew.sleep(700); await crew.click((await text(crew)).includes('Go to Causeway') ? 'Go to Causeway' : 'Take this yes instead'); ok(await has(crew, 'Not sent yet'), 'tunnel: the choice is marked not sent')
  await crew.click('Leave the tunnel'); ok(await has(crew, 'Confirmed by'), 'after the tunnel the choice is sent'); ok(await has(desk, 'On the way to you'), 'the hospital is told')
  ok(await has(crew, 'You have arrived', 30000), 'arrives'); await crew.sleep(700); await crew.click('Turned away')
  // A tap just after the screen changed under the thumb is ignored on purpose (useSteady). If the live view moved at that moment, tap again, as a person would.
  if (!await has(crew, 'Did they refuse', 3000)) { await crew.sleep(700); await crew.click('Turned away') }
  ok(await has(crew, 'Did they refuse'), 'turned away: asks to be sure first'); await crew.sleep(700); await crew.click('Yes, they refused'); ok(await has(crew, 'Asking again from here'), 'turned away: asks once to be sure, then says it is asking again'); ok(!(await crew.eval(() => document.querySelector('h1').innerText)).includes('Causeway'), 'and never sends the patient back')
  ok(await crew.until(async () => { const k = (await (await caches.open((await caches.keys())[0])).keys()).map(r => r.url); return ['CityMap', 'App-', 'mumbai-roads'].every(n => k.some(x => x.includes(n))) }), 'the device keeps its own copy of the app and the roads')
  const control = await A.open(u + 'control', 1280, 900)
  ok(await has(control, 'Doctor PIN') && (await text(control)).includes(String(app.pins.get('causeway'))), 'control: shows each duty doctor PIN')
  ok(await has(control, 'Operational numbers') && (await text(control)).includes('Time to first answer'), 'control: shows the operational numbers')
  ok(await has(control, 'The rule in use now', 20000) && /INVENTED DATA/.test(await text(control)) && (await text(control)).includes('Brier'), 'control: the model panel says its data is invented and scores it against the rule')
  await control.click('Run the twin'); ok(await has(control, 'Minutes saved vs nearest', 20000) && (await text(control)).includes('SIMULATED'), 'control: the digital twin table, marked simulated'); await control.close()
  await app.stop(); ok(await has(crew, 'No signal'), 'server off: says No signal'); await crew.send('Page.reload'); ok(await has(crew, 'Driving to') || await has(crew, 'You have arrived', 100), 'server off: a reload still shows the trip')
  const real = [...crew.errors, ...desk.errors, ...control.errors].filter(e => !/Failed to load resource|ERR_/.test(e)); ok(!real.length, 'no script errors ' + real.join(' | '))
} catch (e) { bad++; console.error('FAIL', e) }
clearTimeout(guard); A.close(); B.close(); await app.stop().catch(() => {}); await new Promise(r => setTimeout(r, 800)); try { fs.rmSync(DIR, { recursive: true, force: true }) } catch { /* Chrome may still hold a file */ }
console.log(bad ? `${bad} failed` : 'All browser checks passed'); process.exit(bad ? 1 : 0)
