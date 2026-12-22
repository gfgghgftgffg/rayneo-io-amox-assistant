import { test } from 'node:test'
import assert from 'node:assert/strict'
import { recognitionVoice } from '../src/voice/recognition.ts'
import { defaults } from '../src/preferences.ts'
import { Assistant } from '../src/assistant.ts'

const flush = () => new Promise(resolve => setImmediate(resolve))
function setup(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const tick = ms => t.mock.timers.tick(ms)
  const events = [], listeners = {}, starts = [], finishes = []
  const session = (sessionId, state = 'recording') => ({ sessionId, state, source: 'glasses' })
  const subscribe = name => fn => {
    listeners[name] = fn
    return () => { delete listeners[name] }
  }
  const sdk = {
    onState: subscribe('state'), onResult: subscribe('result'), onError: subscribe('error'),
    capabilities: async () => ({ available: true, sources: ['phone', 'glasses'], maxDurationMs: 60000 }),
    async start(opts) {
      starts.push(opts)
      return session(String(starts.length))
    },
    async finish(id) {
      finishes.push(id)
      return { ...session(id, 'completed'), text: sdk.text ?? '' }
    },
    async cancel(id) { events.push(['cancel', id]) }
  }
  const sink = Object.fromEntries(['listening', 'draft', 'submit', 'stopped'].map(k => [k, (...args) => events.push([k, ...args])]))
  const voice = recognitionVoice(sdk)
  const start = () => { voice.start({ ...defaults, ...options }, sink); return flush() }
  const result = (text, isFinal = false, revision = 1, segmentId = 'a', id = String(starts.length)) =>
    listeners.result({ sessionId: id, source: 'glasses', text, isFinal, revision, segmentId })
  const done = text => {
    sdk.text = text
    listeners.state(session(String(starts.length), 'completed'))
    return flush()
  }
  t.after(() => voice.stop())
  return { sdk, start, events, starts, finishes, listeners, session, tick, result, done, voice }
}

async function paired(t, outcome = 'sent') {
  const f = setup(t)
  const sent = []
  let emit
  const target = {botName:'小莫',botId:'1',sessionId:'chat',home:true,title:'主会话'}
  const a = new Assistant(f.voice,()=>({
    async open(push) {emit = push}, async send(_,text) {sent.push(text);return outcome}, close() {}
  }))
  a.start(); a.glassesVisible(true)
  emit({type:'ready',target,targets:[target],history:[]})
  await flush()
  const phase = phase => emit({type:'activity',phase})
  const reply = (id,revision=1) => emit({type:'message',message:{id,revision,role:'assistant',text:'答'+revision}})
  async function utterance(text) {
    await f.done(text)
    f.tick(a.read().settings.pauseMs)
    await flush()
  }
  return {...f,a,phase,reply,sent,utterance,emitMessage:message=>emit({type:'message',message})}
}

test('a slow Bot and streaming text leave 15 full seconds after the final idle frame',async t => {
  const {a,tick,done,utterance,phase,reply} = await paired(t)
  await utterance('明天出门带伞吗')
  phase('idle');tick(16000)
  assert.equal(a.read().mic,'listening')
  phase('tool');tick(17000)
  reply('answer');phase('answer');tick(16000)
  assert.equal(a.read().mic,'listening')
  reply('answer',2);phase('idle')
  tick(8000); await done(''); phase('idle'); reply('answer',2);phase('idle')
  tick(6999);assert.equal(a.read().mic,'listening')
  tick(1);assert.equal(a.read().status,'静默关麦')
})

test('barge-in remains live, end of previous reply cannot cut off speech, privacy phrase wins',async t => {
  const {a,tick,utterance,result,phase,reply,sent} = await paired(t)
  await utterance('第一句');reply('a');phase('answer')
  result('第二句');phase('idle');tick(17000)
  assert.equal(a.read().mic,'listening')
  await utterance('第二句');reply('a',2);phase('idle');tick(16000)
  assert.equal(a.read().mic,'listening')
  result('到这里 over over')
  assert.equal(a.read().mic,'off')
  reply('b');phase('idle');tick(15000)
  assert.equal(a.read().mic,'off')
  assert.deepEqual(sent,['第一句','第二句','到这里'])
})

test('unmarked revisions restart grace, but a reply never revives a muted capture', async t => {
  const {a,tick,utterance,reply,phase} = await paired(t)
  await utterance('查天气');reply('a');phase('idle');tick(14000)
  reply('a',2);phase('idle');tick(14999);assert.equal(a.read().mic,'listening')
  tick(1);assert.equal(a.read().mic,'off')
  a.toggleMic();await flush();tick(12000);reply('a',3);phase('idle');tick(3000)
  assert.equal(a.read().mic,'off')
})

test('failure releases the idle timer; absent reply has a bounded safety delay', async t => {
  const {a,tick,done,utterance,voice} = await paired(t,'failed')
  await utterance('指令');tick(15000);assert.equal(a.read().mic,'off')
  a.toggleMic();await flush();voice.waitForReply(true)
  for (let i=0;i<4;i++) {tick(30000);await done('')}
  tick(14999);assert.equal(a.read().mic,'listening')
  tick(1);assert.equal(a.read().mic,'off')
})

test('4s pause spans native rounds, ignores empty restarts and merges resumed speech once',async t=>{
  const {start,events,tick,done,result,starts}=setup(t,{pauseMs:4000,idleMs:5000})
  const sent=()=>events.filter(e=>e[0]==='submit')
  await start();await done('明天');tick(3000);await done('');tick(999)
  assert.equal(starts.length,3);assert.deepEqual(sent(),[])
  result('去哪里');tick(5000);assert.deepEqual(sent(),[])
  await done('去哪里玩');tick(3999);assert.deepEqual(sent(),[])
  tick(1);assert.deepEqual(sent(),[['submit','明天 去哪里玩',false]])
  tick(1000);assert.equal(events.at(-1)[1],'idle');assert.equal(sent().length,1)
})
test('a completed event and slow finish use only the remaining endpoint delay, not a second full delay',async t=>{
  const {start,events,tick,result,sdk,session,listeners}=setup(t,{pauseMs:3000})
  const gate=Promise.withResolvers();sdk.finish=()=>gate.promise
  await start();result('明天',true);tick(1200);listeners.state(session('1','completed'));tick(800)
  result('明天！',true,2) // a correction arriving during finish is not a new utterance
  gate.resolve({...session('1','completed'),text:'明天！'});await flush()
  tick(999);assert.equal(events.at(-1)[0],'draft')
  tick(1);assert.deepEqual(events.at(-1),['submit','明天！',false])
})
test('closing phrase flushes the pending native final immediately; manual mute drops it',async t=>{
  const {start,events,tick,voice,done,result}=setup(t,{pauseMs:4000})
  await start();await done('不应发送');tick(100);voice.stop();tick(5000)
  await start();await done('正文');tick(100);result('over over');tick(5000)
  assert.deepEqual(events.filter(e=>e[0]==='submit'),[['submit','正文',true]])
})
for (const [pauseMs,idleMs] of [[400,5000],[4000,30000]]) test('real settings path and countdown: '+pauseMs+' / '+idleMs,async t=>{
  const {a,tick,done,phase,reply,sent}=await paired(t)
  a.configure({pauseMs,idleMs});await flush()
  assert.equal(a.read().mic,'off');assert.equal(a.read().settingsNote,'已保存')
  a.toggleMic();await flush()
  const remaining=()=>a.read().timing.until-Date.now()
  assert.equal(remaining(),idleMs)
  tick(idleMs-1);assert.equal(a.read().mic,'listening');tick(1);assert.equal(a.read().mic,'off')
  a.toggleMic();await flush();await done('几点了')
  assert.equal(a.read().timing.kind,'pause');assert.equal(remaining(),pauseMs)
  tick(pauseMs-1);assert.deepEqual(sent,[]);tick(1);await flush();assert.deepEqual(sent,['几点了'])
  assert.equal(a.read().timing.kind,'waiting');tick(31000);await done('');reply('a');phase('answer');tick(10000)
  phase('idle');assert.equal(a.read().timing.kind,'idle');assert.equal(remaining(),idleMs)
  tick(1000);phase('tool');tick(idleMs);await done('');assert.equal(a.read().mic,'listening')
  phase('idle');assert.equal(remaining(),idleMs)
  tick(idleMs-1);assert.equal(a.read().mic,'listening');tick(1);assert.equal(a.read().status,'静默关麦')
  assert.equal(a.read().timing,undefined)
})

test('same-text metadata revisions cannot postpone mic shutoff',async t=>{
  const {a,utterance,tick,reply,phase,emitMessage}=await paired(t)
  await utterance('问题');reply('m');phase('idle');tick(14000)
  emitMessage({id:'m',revision:2,role:'assistant',text:'答1'});phase('idle');tick(1000)
  assert.equal(a.read().mic,'off')
})

test('requires advertised and actual glasses source, never retries on phone', async t => {
  const { sdk, start, starts, events } = setup(t)
  const capabilities = sdk.capabilities
  sdk.capabilities = async () => ({ available: true, sources: ['phone'] })
  await start()
  assert.deepEqual(starts, [])
  sdk.capabilities = capabilities
  sdk.start = async () => ({ sessionId: 'phone', source: 'phone', state: 'recording' })
  await start()
  assert.deepEqual(events, [['stopped', 'unavailable'], ['cancel', 'phone'], ['stopped', 'unavailable']])
})

test('early events are matched by ID and revision, terminal notification reads finish once', async t => {
  const { sdk, start, events, starts, finishes, listeners, session, result, tick } = setup(t)
  const original = sdk.start
  sdk.start = async opts => {
    const s = await original(opts)
    if (s.sessionId === '1') {
      result('overover', false, 1, 'a', 'old')
      result('草稿', false, 2)
      result('overover', false, 1)
      listeners.state(session('1', 'completed'))
      listeners.state(session('1', 'completed'))
    }
    return s
  }
  sdk.text = '终稿'
  await start()
  assert.deepEqual(events, [['listening'], ['draft', '草稿'], ['draft','终稿']])
  tick(1500)
  assert.deepEqual(events.at(-1), ['submit', '终稿', false])
  assert.deepEqual(finishes, ['1'])
  assert.deepEqual(starts.map(o => o.source), ['glasses', 'glasses'])
})

test('initial idle starts on recording and survives empty rounds and no-speech errors', async t => {
  const { sdk, start, events, listeners, session, tick, starts } = setup(t)
  const original = sdk.start
  sdk.start = async opts => ({ ...await original(opts), state: 'starting' })
  await start()
  tick(3000)
  assert.deepEqual(events, [])
  listeners.state(session('1'))
  tick(10000)
  sdk.finish = async () => { throw { code: 'ASR_NO_SPEECH' } }
  listeners.error({ sessionId: '1', code: 'ASR_NO_SPEECH' })
  await flush()
  assert.equal(starts.length, 2)
  listeners.state(session('2'))
  tick(4999)
  assert.deepEqual(events, [['listening']])
  tick(1)
  assert.deepEqual(events.slice(-2), [['cancel', '2'], ['stopped', 'idle']])
})

test('partial speech at 14s suspends idle, resuming speech revokes endpoint; finish and completed race', async t => {
  const { sdk, start, events, listeners, session, tick, result, finishes } = setup(t)
  await start()
  tick(14000)
  result('记')
  tick(16000)
  result('记下', true, 2)
  tick(1499)
  result('明天', false, 1, 'b')
  tick(2000)
  assert.deepEqual(finishes, [])
  result('明天', true, 2, 'b')
  sdk.text = '记下明天'
  tick(1500)
  listeners.state(session('1', 'completed'))
  await flush()
  assert.deepEqual(finishes, ['1'])
  assert.deepEqual(events.at(-1), ['submit', '记下明天', false])
  tick(13499)
  assert.equal(events.at(-1)[0], 'submit')
  tick(1)
  assert.deepEqual(events.at(-1), ['stopped', 'idle'])
})

test('custom pause and idle apply to both streaming and native completed', async t => {
  const { sdk, start, events, tick, result, done, finishes } = setup(t, { pauseMs: 400, idleMs: 5000 })
  await start()
  sdk.text = '停止'
  result('停止', true)
  tick(400)
  await flush()
  tick(4000)
  await done('取消')
  assert.deepEqual(finishes, ['1', '2'])
  tick(399)
  const sent = () => events.filter(e=>e[0]==='submit')
  assert.deepEqual(sent(),[['submit','停止',false]])
  tick(1)
  assert.deepEqual(sent(), [['submit', '停止', false], ['submit', '取消', false]])
  tick(4600)
  assert.deepEqual(events.at(-1), ['stopped', 'idle'])
})

test('closing phrase on partial across segments cancels before submission, even during finish', async t => {
  const { sdk, start, events, listeners, tick, result, starts } = setup(t)
  const p = Promise.withResolvers()
  sdk.finish = () => p.promise
  await start()
  result('买滤纸 OvEr，', true)
  tick(1500)
  const late = listeners.result
  result('oVER！', false, 1, 'b')
  assert.deepEqual(listeners, {})
  late({ sessionId: '1', text: '私密内容' })
  p.resolve({ sessionId: '1', source: 'glasses', text: '私密内容' })
  await flush()
  tick(60000)
  assert.deepEqual(events.slice(-2), [['cancel', '1'], ['submit', '买滤纸', true]])
  assert.equal(starts.length, 1)
})

test('ambiguous first over is not sent across host restarts', async t => {
  const { start, events, done, tick, starts } = setup(t)
  await start()
  await done('明天呢？ OVER。')
  tick(2000)
  await done('')
  assert.equal(events.some(e => e[0] === 'submit'), false)
  await done('over!')
  assert.deepEqual(events.at(-1), ['submit', '明天呢？', true])
  assert.equal(starts.length, 3)
})

test('custom phrase alone and non-command substring', async t => {
  const { start, done, events, tick } = setup(t, { sleepPhrase: '晚 安' })
  await start()
  await done('晚安了吗');tick(1500)
  await done('晚，安！')
  assert.deepEqual(events.slice(-2), [['submit', '晚安了吗', false], ['submit', '', true]])
})

test('overover is a suffix, not part of an English word', async t => {
  const { start, done, events, tick } = setup(t)
  await start()
  await done('turnoverover');tick(1500)
  await done('买纸OVEROVER。')
  assert.deepEqual(events.slice(-2), [['submit', 'turnoverover', false], ['submit', '买纸', true]])
})

test('cancel while finishing drops the final and unsubscribes even across immediate restart', async t => {
  const { sdk, start, voice, listeners, events, session, done, result, starts } = setup(t)
  const p = Promise.withResolvers()
  sdk.finish = () => p.promise
  await start()
  result('旧草稿')
  const late = listeners.result
  await done('')
  voice.stop()
  await start()
  late({ source: 'glasses', sessionId: '1', text: 'overover' })
  p.resolve({ ...session('1', 'completed'), text: '旧终稿' })
  await flush()
  assert.deepEqual(events, [['listening'], ['draft', '旧草稿'], ['cancel', '1'], ['listening']])
  assert.equal(starts.length, 2)
})

test('start snapshot can report privacy before any streamed result', async t => {
  const { sdk, start, session, events } = setup(t)
  sdk.start = async () => ({ ...session('s'), text: 'OVER OVER!' })
  await start()
  assert.deepEqual(events, [['listening'], ['cancel', 's'], ['submit', '', true]])
})

test('punctuation-only finals do not submit or extend idle', async t => {
  const { start, tick, done, events } = setup(t)
  await start()
  tick(14999)
  await done('  …… 。! ')
  tick(1)
  assert.deepEqual(events, [['listening'], ['cancel', '2'], ['stopped', 'idle']])
})

test('stop invalidates pending start immediately, next start waits for release', async t => {
  const { sdk, start, voice, events, listeners, session } = setup(t)
  const p = Promise.withResolvers()
  sdk.start = () => p.promise
  await start()
  voice.stop()
  assert.deepEqual(listeners, {})
  sdk.start = async () => session('new')
  await start()
  assert.deepEqual(events, [])
  p.resolve(session('old'))
  await flush()
  assert.deepEqual(events, [['cancel', 'old'], ['listening']])
  listeners.state(session('old', 'cancelled'))
  listeners.state(session('new', 'cancelled'))
  assert.deepEqual(events.at(-1), ['stopped', 'cancelled'])
})

test('missing recording notification recovers only from matching glasses status', async t => {
  const { sdk, start, events, session, tick } = setup(t)
  sdk.start = async () => session('current','starting')
  sdk.status = async () => session('old')
  await start(); tick(1200); await flush()
  assert.deepEqual(events,[])
  sdk.status = async () => session('current')
  tick(1200); await flush()
  assert.deepEqual(events,[['listening']])
  tick(12000)
  assert.deepEqual(events,[['listening']])
})

test('starting cannot hang; late permission grant is cancelled without sending', async t => {
  const { sdk, start, events, session, tick, listeners } = setup(t)
  const delayed = Promise.withResolvers()
  sdk.start = () => delayed.promise
  await start(); tick(12000)
  assert.deepEqual(events,[['stopped','timeout']])
  assert.deepEqual(listeners,{})
  delayed.resolve(session('stale')); await flush()
  assert.deepEqual(events.at(-1),['cancel','stale'])
})

test('native failure diagnostics contain only the mapped category', async t => {
  const { sdk, start, events } = setup(t)
  for (const [code,kind] of [['PERMISSION_DENIED_BY_USER','permission'],['BUSY','busy'],['ASR_UNCONFIGURED','config']]) {
    sdk.start = async () => {throw {code:403,data:JSON.stringify({code,detail:'private'})}}
    await start()
    assert.deepEqual(events.at(-1),['stopped',kind])
  }
})
