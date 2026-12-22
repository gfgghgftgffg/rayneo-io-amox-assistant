import test from 'node:test'
import assert from 'node:assert/strict'
import { Assistant } from '../src/assistant.ts'
import { Reader, textPage } from '../src/scenes/reader.ts'

const target = { botId:'b', botName:'小莫', sessionId:'one', title:'Home', home:true }
const ready = { type:'ready', target, targets:[target], history:[] }
function harness() {
  const captures = [], ports = [], sends = []
  const a = new Assistant({ start(_, sink) { captures.push(sink); sink.listening() }, stop() {}, waitForReply() {} }, () => {
    const p = {
      async open(emit) { p.emit = emit }, close() {}, async forget() {}, async select() {},
      async send(...args) { sends.push(args); return 'sent' }
    }
    ports.push(p)
    return p
  })
  a.start()
  a.glassesVisible(true)
  return {a, captures, sends, ports, emit:ports[0].emit}
}
test('no recording before connection; close phrase commits only the prefix and fences late callbacks', () => {
  const {a, captures, sends, emit} = harness()
  assert.equal(captures.length, 0)
  emit(ready)
  captures[0].submit('明早带伞', true)
  captures[0].submit('不该被听见', false)
  captures[0].listening()
  assert.equal(a.read().mic, 'off')
  assert.deepEqual(sends.map(s=>s[1]), ['明早带伞'])
  a.toggleMic()
  captures[1].submit('', true)
  assert.equal(sends.length, 1)
})
test('stale streams and reconnection do not reopen microphone', () => {
  const {a, ports, emit, captures, sends} = harness()
  emit(ready)
  emit({type:'offline',reason:'未连接'})
  a.retry()
  emit(ready)
  assert.equal(a.read().connection, 'connecting')
  ports[1].emit(ready)
  captures[0].submit('old',false)
  assert.equal(captures.length, 1)
  assert.equal(sends.length, 0)
  a.toggleMic()
  a.glassesVisible(false)
  a.glassesVisible(true)
  assert.equal(a.read().mic, 'off')
  assert.equal(captures.length, 2)
})
test('late revisions cannot replace live text; barge-in requests steering only during tool phase', () => {
  const {a, captures, sends, emit} = harness()
  emit(ready)
  for(const revision of [1,3,2,3]) emit({type:'message',message:{id:'x',text:String(revision),role:'assistant',revision}})
  assert.deepEqual(a.read().messages.map(m=>m.text), ['3'])
  for(const phase of ['idle','answer','tool','busy']) {
    emit({type:'activity',phase}); captures[0].submit('试试',false)
  }
  assert.deepEqual(sends.map(s=>s[2]), ['normal','interrupt','steer','append'])
})
test('explicit first paired target starts listening only after the subscription is ready', () => {
  const {a, ports, emit, captures} = harness()
  emit({type:'unpaired'})
  a.pair('mock')
  ports[1].emit({type:'select', targets:[target]})
  a.select(target.sessionId)
  assert.equal(captures.length,0)
  ports[1].emit(ready)
  assert.equal(captures.length,1)
  a.toggleMic()
  a.select(target.sessionId)
  ports[1].emit(ready)
  assert.equal(captures.length,1)
})

test('subscription failure stops capture, preserves the diagnostic and lets the user reselect without pairing', () => {
  const {a, ports, captures, sends, emit} = harness()
  emit({type:'select', targets:[target]})
  a.select(target.sessionId)
  emit(ready)
  const reason = 'Relay [STREAM] 会话流结束 · 请重选会话'
  emit({type:'select', targets:[target], reason})
  assert.equal(a.read().connection,'select')
  assert.equal(a.read().mic,'off')
  a.glassesVisible(false)
  a.glassesVisible(true)
  assert.equal(a.read().status,reason)
  assert.deepEqual(a.read().targets,[target])
  a.select(target.sessionId)
  assert.equal(captures.length,1)
  emit(ready)
  assert.equal(ports.length,1)
  assert.equal(captures.length,2)
  captures[0].submit('过期语音',false)
  assert.equal(sends.length,0)
})

test('Pi prompts block capture on entry and stop in-flight voice until a fresh gesture', () => {
  const {a, captures, sends, emit} = harness()
  emit({...ready,dialog:'请在 Orca 处理'})
  a.toggleMic()
  assert.equal(captures.length,0)
  emit({type:'activity',phase:'idle'})
  assert.equal(captures.length,0)
  a.toggleMic()
  emit({type:'activity',phase:'tool',dialog:'请在 Orca 处理'})
  assert.equal(a.read().mic,'off')
  captures[0].submit('同意',false)
  assert.equal(sends.length,0)
  emit({type:'activity',phase:'idle'})
  assert.equal(a.read().mic,'off')
  a.toggleMic()
  assert.equal(captures.length,2)
})

test('speech owns the live screen; draft, failure, send and streaming answer never fall back to old rows', async () => {
  const {a,ports,captures,emit} = harness()
  const old = {id:'old',text:'此前的旧对话',role:'assistant',revision:1}
  const reader = new Reader()
  const view = (step=0) => textPage(reader,a.read(),508,176,-1,step)
  emit({...ready,history:[old]})
  assert.equal(view().body,'请说话')
  assert.match(view(-1).body,/旧对话/)
  assert.equal(view(1).body,'请说话')
  captures[0].draft('明天去哪里')
  assert.equal(view().body,'明天去哪里')
  const pending = Promise.withResolvers()
  ports[0].send = () => pending.promise
  captures[0].submit('明天去哪里',false)
  assert.equal(view().title,'发送中')
  assert.equal(view().body,'我：明天去哪里')
  emit({type:'message',message:{...old,revision:2}})
  pending.resolve('badId'); await pending.promise
  assert.match(view().title,/SEND-ID/)
  assert.equal(view().body,'我：明天去哪里')
  ports[0].send = async ()=>'sent'
  captures[0].submit('周末去哪里',true)
  await Promise.resolve()
  assert.equal(view().title,'已发送')
  assert.equal(view().mic,'已关麦')
  assert.equal(view().body,'我：周末去哪里')
  emit({type:'message',message:{id:'echo',text:'周末去哪里',role:'user',revision:1}})
  for (const text of ['公','公园']) {
    emit({type:'message',message:{id:'answer',text,role:'assistant',revision:text.length}})
    assert.equal(view().body,'我：周末去哪里\n'+text)
  }
  emit({type:'offline',reason:'未连接'})
  assert.equal(a.read().outgoing,undefined)
  assert.equal(view().body,'未连接')
})

test('refresh keeps current Bot; selecting a new Bot mutes capture and fences late speech',async () => {
  const {a,ports,captures,emit,sends}=harness()
  emit(ready)
  const next = {...target,botId:'new',botName:'新助手',sessionId:'two'}
  const targets = [target,next]
  ports[0].refreshTargets = async () => targets
  assert.match(await a.refreshTargets(),/2 个 Bot/)
  assert.equal(a.read().mic,'listening')
  assert.equal(a.read().target.sessionId,'one')
  let selected
  ports[0].select = async t=>{selected=t}
  a.select('two');assert.equal(selected,next)
  emit({...ready,target:next,targets})
  assert.equal(a.read().mic,'off')
  captures[0].submit('旧话',false)
  assert.equal(sends.length,0)
  a.toggleMic();captures[1].submit('新话',false)
  assert.equal(sends[0][1],'新话')
  assert.equal(ports.length,1)
})

test('ambiguous selection needs an explicit computer, even for identical Bot and session IDs', async () => {
  const {a,ports,emit}=harness()
  emit(ready)
  const other = {...target,executionHost:'runtime:laptop'}
  ports[0].refreshTargets = async () => [target,other]
  assert.match(await a.refreshTargets(),/2 个 Bot/)
  let picked
  ports[0].select=async row=>{picked=row}
  a.select(target.sessionId); assert.equal(picked,undefined)
  a.select(target.sessionId,other); assert.equal(picked,other)
  assert.equal(a.read().mic,'off')
})

test('refresh cannot silently retarget voice when the original Bot disappears',async () => {
  const {a,ports,emit}=harness()
  emit(ready)
  ports[0].refreshTargets = async () => [{...target,botId:'changed'}]
  await a.refreshTargets()
  assert.equal(a.read().mic,'off')
  assert.equal(a.read().connection,'offline')
})

test('sensitive changes require a new gesture; display changes do not', () => {
  const {a,emit} = harness()
  emit(ready)
  assert.equal(a.read().settings.idleMs, 15000)
  a.configure({fontSize:18})
  assert.equal(a.read().mic,'listening')
  a.configure({sleepPhrase:'再见'})
  assert.equal(a.read().mic,'off')
})
