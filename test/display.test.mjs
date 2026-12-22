import test from 'node:test'
import assert from 'node:assert/strict'
import { Display } from '../src/display.ts'
import { Assistant } from '../src/assistant.ts'

function fixture(run) {
  const ports = [], captures = [], labels = [], failures = []
  let visible = false
  const assistant = new Assistant({start(_, sink) { captures.push(sink); sink.listening() }, stop() {}, waitForReply() {}}, () => {
    const port = { async open(emit) { port.emit = emit }, async select() {}, close() {} }
    ports.push(port)
    return port
  })
  const display = new Display(failed => { failures.push(failed); return run() }, () => visible, value => assistant.glassesVisible(value))
  const off = display.subscribe(label => labels.push(label))
  assistant.start()
  const target = {botId:'bot',botName:'小莫',home:true,sessionId:'id',title:'主会话'}
  const select = () => {
    ports[0].emit({type:'select',targets:[target]})
    assistant.select(target.sessionId)
    ports[0].emit({type:'ready',targets:[target],target,history:[]})
  }
  const show = value => { visible = value; display.visibility(value) }
  return {assistant, display, ports, captures, labels, failures, select, show, off}
}

test('a rejected HUD mount leaves phone pairing usable and retry uses the existing port', async () => {
  let fail = true
  const f = fixture(async () => { if (fail) throw {data:'{"code":"NOT_CONNECTED","message":"private"}'} })
  assert.equal(await f.display.open(),false)
  f.show(true)
  f.select()
  assert.equal(f.assistant.read().connection,'ready')
  assert.equal(f.captures.length,0)
  assert.match(f.labels.at(-1),/HUD-LINK/)
  assert.doesNotMatch(f.labels.join(''),/private/)
  fail = false
  assert.equal(await f.display.open(),true)
  assert.equal(f.captures.length,1)
  assert.equal(f.ports.length,1)
  f.failures[0]()
  assert.equal(f.assistant.read().mic,'listening')
  f.failures[1]()
  assert.equal(f.assistant.read().mic,'off')
  assert.match(f.labels.at(-1),/HUD-UI/)
  f.show(true)
  assert.equal(f.captures.length,1)
})

test('runScene is not visibility, and reloading after mute cannot auto-start', async () => {
  const f = fixture(async () => {})
  await f.display.open()
  f.select()
  assert.match(f.labels.at(-1),/HUD-WAIT/)
  f.assistant.toggleMic()
  assert.equal(f.captures.length,0)
  f.show(true)
  assert.equal(f.captures.length,1)
  f.captures[0].submit('',true)
  await f.display.open()
  assert.equal(f.captures.length,1)
  f.assistant.toggleMic()
  assert.equal(f.captures.length,2)
  f.show(false)
  assert.equal(f.assistant.read().mic,'off')
})

test('a stalled mount reports the delay and never races a second mount', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const pending = Promise.withResolvers()
  const f = fixture(() => pending.promise)
  const opening = f.display.open()
  f.select()
  f.show(true)
  t.mock.timers.tick(8000)
  assert.match(f.labels.at(-1),/HUD-TIME/)
  assert.equal(f.captures.length,0)
  assert.equal(await f.display.open(),false)
  assert.equal(f.failures.length,1)
  pending.resolve()
  await opening
  assert.equal(f.captures.length,1)
  assert.match(f.labels.at(-1),/可见/)
})
