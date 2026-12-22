import { test } from 'node:test'
import assert from 'node:assert/strict'
import nacl from 'tweetnacl'
import { createHash } from 'node:crypto'
import { createPort, MobilePort } from '../src/orca/index.ts'
import { PairingStore } from '../src/orca/pairing-store.ts'
import { connectMobile } from '../src/orca/mobile.ts'
import { describePairingHost, parseOffer } from '../src/orca/offer.ts'
import { Journal, receipt } from '../src/orca/journal.ts'
import { encodeMobileE2EEV2Transcript, validateMobileE2EEV2Handshake } from '../src/orca/upstream/mobile-e2ee-v2-contract.ts'
import { derivePairedE2EEV2KeySchedule } from '../src/orca/upstream/paired-e2ee-v2-key-schedule.ts'
import { openMobileE2EEV2Frame, sealMobileE2EEV2Frame } from '../src/orca/upstream/mobile-e2ee-v2-framing.ts'

const b64 = data => Buffer.from(data).toString('base64')
const code = offer => 'orca://pair?code=' + Buffer.from(JSON.stringify(offer)).toString('base64url')
const host = nacl.box.keyPair()
const offer = { v: 2, deviceToken: 'fake-ticket', publicKeyB64: b64(host.publicKey), scope: 'mobile', endpoint: 'ws://192.0.2.1:1234' }
const relay = { v: 1, directorUrl: 'https://director.invalid', cellUrl: 'https://edge.invalid', assignmentEpoch: 1,
  relayHostId: createHash('sha256').update(host.publicKey).digest('base64url').slice(0, 16), inviteToken: 'x'.repeat(43),
  inviteExpiresAt: Date.now() + 100000, e2eeFraming: 2 }
test('local host preview never returns tickets, URLs, ports or director addresses', () => {
  assert.equal(describePairingHost(code(offer)), '直连主机：192.0.2.1')
  assert.equal(describePairingHost(code({ ...offer, relay })), 'Relay Cell 主机：edge.invalid')
  assert.doesNotMatch(describePairingHost('fake-ticket'), /fake-ticket/)
})
const row = (revision, text, state = 'running') => ({ itemId: 'm', revision, sequence: revision,
  body: { kind: 'message', role: 'assistant', state, blocks: [{ type: 'text', text }] } })
const snapshot = (sessionId = 'home') => ({ type: 'snapshot', sessionId, fence: 4,
  page: { sessionId, epoch: 'a', hasNewer: false, items: [row(1, '你')], removedItemIds: [] } })
const batch = (revision, text, state) => ({ type: 'batch', sessionId: 'home', batch: { items: [row(revision, text, state)],
  cursor: { epoch: 'a', sequence: revision }, removedItemIds: [] } })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('unpaired, invalid, expired, runtime and malformed offers never connect', async () => {
  await createPort().open(event => assert.equal(event.type, 'unpaired'))
  for (const input of ['orca://pairing?code=x', 'no', code({ ...offer, scope: 'runtime' }), code({ ...offer, v: 1 }),
    code({ ...offer, relay: { ...relay, inviteExpiresAt: 1 } }), code({ ...offer, relay: { ...relay, cellUrl: 'http://bad.invalid' } })]) {
    assert.equal(parseOffer(input), undefined)
    const events = []
    await new MobilePort(async () => assert.fail()).open(event => events.push(event), input)
    assert.equal(events[0].type, 'offline')
    assert(!JSON.stringify(events).includes(offer.deviceToken))
  }
})

test('offline build explicitly identifies a missing host without returning QR contents', async () => {
  const events = []
  await createPort().open(event => events.push(event), code({ ...offer, relay }))
  assert.match(events[0].reason, /\[HOST\]/)
  assert.ok(!JSON.stringify(events).includes(relay.inviteToken))
})

test('socket constructor failure does not show native error messages or URLs', async () => {
  const events = []
  const port = new MobilePort((offer, disconnect, cancel) => connectMobile(offer, disconnect, cancel, () => {
    throw Error('private-native-diagnostic')
  }))
  await port.open(event => events.push(event), code({ ...offer, relay }))
  assert.match(events[0].reason, /\[SOCKET\]/)
  assert.doesNotMatch(events[0].reason, /private-native-diagnostic/)
})

test('relay host id must match the pinned desktop key before dialing', async () => {
  let dials = 0
  await assert.rejects(connectMobile({ ...offer, relay: { ...relay, relayHostId: 'X'.repeat(16) } }, () => {}, {}, () => { dials++ }))
  assert.equal(dials, 0)
})

test('close aborts a pending handshake without any late events', async () => {
  const events = []
  const socket = { close() { this.closed = true } }
  const port = new MobilePort((offer, disconnect, cancel) => connectMobile(offer, disconnect, cancel, () => socket))
  const opening = port.open(e => events.push(e), code(offer))
  port.close(); await opening
  assert.equal(socket.closed, true)
  assert.deepEqual(events, [])
})

test('v1.4.312 official E2EE V2 transcript and HKDF fixture', () => {
  const repeated = n => b64(new Uint8Array(32).fill(n))
  const context = { protocol: 'orca-mobile-e2ee', initiator: 'mobile', responder: 'desktop', transport: 'relay', relayHostId: 'AbCdEf0123_-xyZ9' }
  const hello = { type: 'e2ee_hello', v: 2, clientPublicKeyB64: repeated(1), clientNonceB64: repeated(2),
    capabilities: { framing: [2], payloadKinds: ['text', 'binary'] }, context }
  const ready = { type: 'e2ee_ready', v: 2, desktopPublicKeyB64: repeated(3), clientNonceB64: repeated(2),
    desktopNonceB64: repeated(4), selection: { framing: 2, payloadKinds: ['text', 'binary'] }, context }
  const handshake = validateMobileE2EEV2Handshake(hello, ready)
  const transcript = encodeMobileE2EEV2Transcript(handshake)
  assert.equal(transcript.length, 1347)
  const schedule = derivePairedE2EEV2KeySchedule({ ...handshake, transcript, sharedSecret: new Uint8Array(32).fill(5) })
  assert.equal(Buffer.from(schedule.transcriptHash).toString('hex'), 'ca6385f8bbf64a223fdd59587bfb67e2373891ce9e6d85ab41df8b7a20a168e3')
  assert.equal(Buffer.from(schedule.sessionId).toString('hex'), '339ae1f2bdff63481857d2813c2f19dd1f5aa4824705d5e5daeb25dae7b9196e')
})

// Entirely in memory. Only the canned methods below can receive synthetic traffic.
function fixture(options = {}) {
  const routes = []
  const requests = [], sockets = [], streams = [], events = [], wireIds = []
  let installed, token = offer.deviceToken, resumeHash, changed = false
  let advertised = false, piDialogs = false
  let holderId
  const dial = url => {
    const socket = { close() { this.closed = true }, send: raw => queueMicrotask(() => handle(raw)) }
    sockets.push(socket)
    let keys, inbound = 0n, outbound = 0n
    const wire = value => socket.onmessage?.({ data: value })
    const push = value => wire(b64(sealMobileE2EEV2Frame({ key: keys.desktopToMobileKey, sessionId: keys.sessionId,
      payload: Buffer.from(JSON.stringify(value)), direction: 'desktop-to-mobile', payloadKind: 'text', counter: outbound++ })))
    function handle(raw) {
      if (socket.closed) return
      if (!keys) {
        const hello = JSON.parse(raw)
        if (hello.type === 'relay-auth') {
          if (options.denied) return wire(JSON.stringify({ type: 'relay-hello', ok: false, code: 4101 }))
          assert.equal(url, `wss://edge.invalid/v1/connect/${relay.relayHostId}`)
          if (installed) assert.equal(createHash('sha256').update(hello.credential).digest('base64url'), resumeHash)
          else assert.equal(hello.credential, relay.inviteToken)
          return wire(JSON.stringify({ type: 'relay-hello', ok: true, credentialKind: installed ? 'resume' : 'invite',
            leaseExpiresAt: Date.now() + 60000, ...(installed && { acceptedCredentialVersion: 1, acceptedAs: 'current', resumeExpiresAt: installed.resumeExpiresAt }) }))
        }
        const ready = { type: 'e2ee_ready', v: 2, desktopPublicKeyB64: options.wrongKey ? b64(nacl.box.keyPair().publicKey) : offer.publicKeyB64,
          clientNonceB64: hello.clientNonceB64, desktopNonceB64: b64(nacl.randomBytes(32)),
          selection: { framing: 2, payloadKinds: ['text', 'binary'] }, context: hello.context }
        const handshake = validateMobileE2EEV2Handshake(hello, ready)
        keys = derivePairedE2EEV2KeySchedule({ ...handshake, transcript: encodeMobileE2EEV2Transcript(handshake),
          sharedSecret: nacl.box.before(Buffer.from(hello.clientPublicKeyB64, 'base64'), host.secretKey) })
        return wire(JSON.stringify(ready))
      }
      const plain = openMobileE2EEV2Frame({ frame: Buffer.from(raw, 'base64'), key: keys.mobileToDesktopKey, sessionId: keys.sessionId,
        direction: 'mobile-to-desktop', payloadKind: 'text', expectedCounter: inbound++ })
      const request = JSON.parse(Buffer.from(plain).toString())
      assert.equal(request.deviceToken, token)
      if (request.type === 'e2ee_auth') {
        assert.equal(request.transcriptHashB64, b64(keys.transcriptHash))
        return push({ type: 'e2ee_authenticated', v: 2, transcriptHashB64: options.wrongTranscript ? 'invalid' : request.transcriptHashB64 })
      }
      const { method, params, id } = request
      requests.push(method)
      routes.push([method, request.executionHost])
      assert.equal(params?.executionHost,undefined)
      if (request.executionHost && options.refuseHost === request.executionHost) return push({id,ok:false})
      if (options.refuse === method) return push({ id, ok: false, error: { message: 'private-service-error' } })
      const reply = result => push({ id, ok: true, result })
      switch (method) {
        case 'mobileRelay.hosts.list': return reply({hosts: options.hosts})
        case 'status.get': return reply({ hostDescriptor:{installationId:request.executionHost ? options.remoteInstallation : undefined}, capabilities: ['bots.mobile.v1', 'agent-session.structured.v1', 'pairing.ticket-exchange.v1', 'agent-session.live-text-viewer.v1',
          ...(options.hosts && !request.executionHost ? ['mobile.desktop-relay.v1'] : []),
          ...(options.recorded !== undefined ? ['agent-session.send-recorded.v1'] : []),
          ...(options.legacy ? [] : ['agent-session.subscribe-installs-host.v1'])] })
        case 'runtime.clientCapabilities.update':
          advertised = params.clientCapabilities.includes('agent-session.structured.v1')
          piDialogs = params.clientCapabilities.includes('agent-session.structured.registered-agents.v1') &&
            params.clientCapabilities.includes('agent-session.structured.pi-dialogs.v1')
          return reply({clientCapabilities: options.dropCapabilities ? [] : params.clientCapabilities})
        case 'agentSession.hold': holderId = params.holderId; return reply({held:true})
        case 'agentSession.release': assert.equal(params.holderId, holderId); return reply({})
        case 'pairing.provisionRelay':
          resumeHash = params.newResumeTokenHash
          installed = { v: 1, reqId: params.reqId, authorizationMode: 'relay-basis', currentVersion: 1, resumeExpiresAt: Date.now() + 200000 }
          return reply(installed)
        case 'pairing.getEndpoints':
          if (sockets.length>2) assert.deepEqual(Object.keys(params),['resumeConfirmReqId'])
          return reply({ v: 1, relay:{...relay,assignmentEpoch:options.assignment??1}, installStatus: !params.installReqId ? undefined : { state: options.uncommitted ? 'not-found' : 'committed', reqId: installed.reqId,
          result: options.reordered ? Object.fromEntries(Object.entries(installed).reverse()) : installed },
          resumeConfirmation: { reqId: options.badConfirmation?'other':params.resumeConfirmReqId, currentVersion: 1, acceptedAs: 'current', resumeExpiresAt: options.expiry??installed.resumeExpiresAt } })
        case 'pairing.exchangeTicket': token = params.deviceToken; return reply({ deviceId: 'device' })
        case 'bots.list': return reply({ botsEnabled: true, bots: [{ id: 'b', name: '测试', paused: false }] })
        case 'bots.chatTree': return reply({ chats: ['side', 'home', 'slack'].map(origin => ({ origin, title: origin, closed: false,
          chatId: changed ? 'other' : origin, ...(origin === 'home' && {liveSessionId:options.liveId}) })) })
        case 'agentSession.subscribe': {
          assert.ok(advertised)
          if (options.pi && !piDialogs) return push({id,ok:false,error:{code:'structured_agent_session_unsupported',
            data:{refusal:{code:'structured_agent_session_unsupported',details:{reason:'clientCapabilityMissing'}}}}})
          if (options.streamError) return reply({type:'error',error:options.streamError})
          if (options.rpcError) return push({id,ok:false,error:options.rpcError})
          if (options.legacy) assert.ok(holderId)
          if (options.rejectHints && params.capabilities) return push({ id, ok:false, error:{code:'invalid_argument'} })
          if (!options.rejectHints) assert.equal(params.capabilities.liveTextViewer.shown, true)
          if (options.denyFirst && requests.filter(m=>m===method).length === 1) {
            return push({id,ok:false,error:{code:'permission_denied',message:'private-refusal'}})
          }
          if (options.ready) push({ id, ok:true, streaming:true, result:{type:'ready', subscriptionId:'server-sub'} })
          const stream = result => push({ id, ok: true, ...(options.unmarked ? {} : {streaming:true}), result })
          streams.push(stream)
          const frame = snapshot(params.sessionId)
          if (options.prompt) frame.page.items.push(options.prompt)
          return stream(frame)
        }
        case 'agentSession.unsubscribe':
          if (options.ready) assert.equal(params.subscriptionId, 'server-sub')
          return reply({})
        case 'agentSession.sendRecorded': {
          assert.deepEqual(params,{sessionId:'home',clientMessageId:wireIds.at(-1)})
          return reply({recorded:options.recorded})
        }
        case 'agentSession.send': {
          const { sessionId, clientOperationId, payloadFingerprint, expectedRuntimeFence } = params.envelope
          wireIds.push(clientOperationId)
          // Desktop parseAgentSessionOperationTimestamp() rejects local turn labels.
          if (!/^\d{13}-[0-9a-f]{32}$/.test(clientOperationId)) return reply({ok:false,
            refusal:{code:'agent_session_operation_invalid',details:{reason:'operationIdInvalid'}}})
          assert.equal(expectedRuntimeFence, options.rebase && wireIds.length > 1 ? 5 : 4)
          const canonical = JSON.stringify({ fields: { body: { blocks: [{ text: '原文', type: 'text' }], kind: 'message', role: 'user' } }, method, sessionId })
          assert.equal(createHash('sha256').update(canonical).digest('hex'), payloadFingerprint)
          if (options.lost) return socket.onclose()
          if (options.silent) return
          const checkpoint = () => streams.at(-1)({type:'batch',sessionId,fence:5,
            batch:{cursor:{epoch:'a',sequence:1},items:[],removedItemIds:[],submissions:[]}})
          if (options.rebase === 'before' && wireIds.length === 1) checkpoint()
          const fence = options.rebase ? 5 : 4
          reply({ ok: true, fence, value: { clientMessageId: clientOperationId, submission: { fence,clientMessageId: clientOperationId, dispatchState: options.pending ? 'pending' : 'accepted' } } })
          if (options.rebase === 'after' && wireIds.length === 1) setImmediate(checkpoint)
          return
        }
        default: assert.fail(method)
      }
    }
    queueMicrotask(() => socket.onopen?.())
    return socket
  }
  const makePort = store => new MobilePort((offer, disconnect, cancel) => connectMobile(offer, disconnect, cancel, dial), store)
  const port = makePort(options.store)
  const open = () => port.open(event => events.push(event), code(options.relay ? { ...offer, relay } : offer))
  return { port, makePort, open, events, requests, routes, sockets, streams, wireIds, change: () => { changed = true } }
}

for (const relay of [true, false]) test(`${relay ? 'Relay' : 'LAN'}: paired conversation, snapshots, revisions, append and switch`, async () => {
  const { port, open, events, requests, streams, sockets } = fixture({ relay })
  await open()
  assert.equal(events[0].type, 'select')
  assert.deepEqual(events[0].targets.map(t => t.sessionId), ['home', 'side'])
  assert.equal(await port.send('x', '原文', 'normal'), 'failed')
  await port.select(events[0].targets[0]); await tick()
  assert.equal(events[1].history[0].text, '你')
  streams[0](batch(2, '你好')); streams[0](batch(2, '你好')); streams[0](batch(1, '旧')); streams[0](batch(3, '你好！', 'completed'))
  assert.deepEqual(events.filter(e => e.type === 'message').map(e => e.message.text), ['你好', '你好！'])
  assert.equal(events.at(-1).phase, 'idle')
  assert.deepEqual(await Promise.all(['interrupt', 'steer'].map(intent => port.send('turn', '原文', intent))), ['sent', 'sent'])
  assert.equal(requests.filter(m => m === 'agentSession.send').length, 1)
  await port.select(events[0].targets[1]); await tick()
  const count = events.length
  streams[0](batch(4, '旧会话')); assert.equal(events.length, count)
  streams[1]({ type: 'end' }); assert.equal(events.at(-1).type, 'select')
  assert.match(events.at(-1).reason,/STREAM/)
  assert.ok(!sockets.at(-1).closed)
  port.close()
  assert(sockets.every(s => s.closed))
})

const remote = { hostId:'runtime:work', label:'工作电脑', installationId:'work-install', relay:'ready' }
test('identical Bot and session IDs on two computers never share a route or late frames', async () => {
  const f = fixture({relay:true,legacy:true,ready:true,hosts:[remote,{...remote,hostId:'runtime:idle',wsl:{idle:true}},
    {...remote,hostId:'runtime:%'}, {...remote,hostId:'runtime:off',relay:'unavailable'}, {...remote,hostId:'runtime:bad'}],refuseHost:'runtime:bad'})
  await f.open()
  const rows = f.events[0].targets
  assert.deepEqual(rows.map(t=>t.sessionId),['home','side','home','side'])
  assert.match(rows[2].hostLabel,/工作电脑/)
  assert.match(f.port.directoryNote(),/4 台/)
  assert(!f.routes.some(([,host])=>['runtime:idle','runtime:%','runtime:off'].includes(host)))
  const first = f.routes.length
  await f.port.select(rows[2]);await tick()
  assert.equal(await f.port.send('remote','原文','normal'),'sent')
  await f.port.select(rows[0]);await tick()
  const routes = f.routes.slice(first)
  for (const method of ['status.get','bots.list','bots.chatTree','agentSession.hold','agentSession.subscribe','agentSession.send','agentSession.unsubscribe','agentSession.release']) {
    assert.equal(routes.find(([m])=>m===method)?.[1],remote.hostId,method)
  }
  const count = f.events.length
  f.streams[0](batch(2,'不是本机回复')); assert.equal(f.events.length,count)
  assert.equal(await f.port.send('local','原文','normal'),'sent')
  assert.deepEqual(f.routes.filter(([m])=>m==='agentSession.send').map(([,id])=>id),[remote.hostId,undefined])
  f.port.close()
})
for (const mode of ['removed','replaced']) test('never send to desktop when server is '+mode,async()=>{
  const options = {relay:true,hosts:[remote]}
  const f = fixture(options);await f.open();await f.port.select(f.events[0].targets[2]);await tick()
  if(mode==='removed') options.hosts=[]
  else options.remoteInstallation='another-store'
  assert.equal(await f.port.send('x','原文','normal'),'failed')
  assert(!f.requests.includes('agentSession.send'))
  f.port.close()
})

function phoneStorage() {
  const kv=new Map(), fs=new Map()
  const storage = {async get(k){return kv.get(k) ?? null}, async set(k,v){kv.set(k,structuredClone(v))}, async remove(k){kv.delete(k)}}
  const files = {async readFile(k){assert(fs.has(k));return fs.get(k).slice()},
    async writeFileAtomic(k,v,o){assert.equal(o.overwrite,false);assert(!fs.has(k));fs.set(k,v.slice())}, async rm(k){fs.delete(k)}}
  return {kv,fs,storage,files,create:()=>new PairingStore(storage,files)}
}
async function remembered(options={}) {
  const phone=phoneStorage()
  Object.assign(options,{relay:true,store:phone.create()})
  const f=fixture(options);await f.open()
  const targets=f.events.find(e=>e.type==='select').targets
  await f.port.select(options.hosts ? targets[2] : targets[0]);await tick()
  assert.equal(phone.kv.size+phone.fs.size,0)
  f.port.remember();await tick()
  assert.equal(f.events.at(-1).state,'saved')
  const record=await phone.create().load()
  f.port.close()
  return {phone,f,record}
}

test('Relay opt-in: fresh instance reauthenticates, confirms without an install, and restores the exact remote Bot', async()=>{
  const options={hosts:[remote]}
  const {phone,f,record}=await remembered(options)
  const json=JSON.stringify(record), raw=JSON.stringify([...phone.kv])
  assert.equal(record.target.executionHost,remote.hostId)
  assert.equal(record.profile.pairedDeviceId,'device')
  assert.doesNotMatch(json,/inviteToken|inviteExpiresAt|fake-ticket|botName|title|hostLabel|history|192\.0\.2/)
  for(const s of [record.profile.deviceToken,record.profile.resume.token,remote.hostId,'工作电脑','home','fake-ticket']) assert(!raw.includes(s))
  const calls=f.requests.length
  options.expiry=Date.now()+800000
  const next=f.makePort(phone.create()),events=[]
  await next.open(e=>events.push(e));await tick()
  const ready=events.find(e=>e.type==='ready');assert.equal(ready.target.executionHost,remote.hostId)
  assert.equal(f.sockets.length,3)
  assert.deepEqual(f.requests.slice(calls).filter(x=>x.startsWith('pairing.')),['pairing.getEndpoints'])
  assert.equal((await phone.create().load()).profile.resume.expiresAt,options.expiry)
  assert(!JSON.stringify(events).includes(record.profile.deviceToken))
  assert(!f.requests.includes('agentSession.send'))
  await next.select(ready.targets[1]);await tick()
  const switched=await phone.create().load()
  assert.equal(switched.target.executionHost,undefined);assert.equal(switched.target.sessionId,'side')
  await next.forget();assert.equal(phone.kv.size+phone.fs.size,0)
  const fresh=f.makePort(phone.create());await fresh.open(e=>assert.equal(e.type,'unpaired'));fresh.close()
})
test('missing remote on restart returns to choice, never its identical desktop copy', async()=>{
  const options={hosts:[remote]}
  const {f,phone}=await remembered(options)
  options.hosts=[]
  const events=[],next=f.makePort(phone.create())
  await next.open(e=>events.push(e));await tick()
  assert.equal(events.find(e=>e.type==='select').targets.length,2)
  assert(!events.some(e=>e.type==='ready'));assert.equal(f.streams.length,1)
  next.close()
})
for (const mode of ['tamper','missingKey','expired','assignment','refused','host-list','badConfirmation']) test('restart fails closed: '+mode,async t=>{
  const options={};const {f,phone,record}=await remembered(options)
  const events=[]
  if(mode==='tamper') [...phone.kv.values()][0].box='AAAA'
  if(mode==='missingKey') phone.fs.clear()
  if(mode==='expired') t.mock.timers.enable({apis:['Date'],now:record.profile.resume.expiresAt+1})
  if(mode==='assignment') options.assignment=2
  if(mode==='refused') options.denied=true
  if(mode==='badConfirmation') options.badConfirmation=true
  const port=mode==='host-list'?createPort(phone.create()):f.makePort(phone.create())
  const n=f.requests.length
  await port.open(e=>events.push(e));await tick()
  assert.equal(events.at(-1).type,'offline')
  if(mode==='host-list')assert.match(events.at(-1).reason,/HOST/)
  if(mode==='expired')assert.match(events.at(-1).reason,/EXPIRED/)
  if(['tamper','missingKey','expired','host-list'].includes(mode))assert.equal(f.sockets.length,2)
  assert(!f.requests.slice(n).includes('bots.list'));assert.equal(phone.kv.size,1)
  assert(!JSON.stringify(events).includes(record.profile.resume.token))
  await port.forget();assert.equal(phone.kv.size+phone.fs.size,0)
})
test('forget serializes after a pending write; storage errors do not save plaintext or abort a temporary session',async()=>{
  const {phone,record}=await remembered()
  const store=phone.create();await Promise.all([store.save(record.profile,record.target),store.forget()])
  assert.equal(phone.kv.size+phone.fs.size,0)
  phone.storage.set=async()=>{throw Error('private')}
  const f=fixture({relay:true,store});await f.open();await f.port.select(f.events.find(e=>e.type==='select').targets[0]);await tick()
  f.port.remember();await tick();assert.equal(f.events.at(-1).state,'unsaved')
  assert.equal(phone.kv.size+phone.fs.size,0);assert.equal(await f.port.send('x','原文','normal'),'sent')
  f.port.close()
})

test('an empty list can refresh to an existing Bot home on the same paired client',async () => {
  let targets = [], connects = 0, selected
  const events = []
  const port = new MobilePort(async () => {
    connects++
    return {writableTargets:async()=>targets, subscribe(t,frame){selected=t;frame(snapshot(t.sessionId));return ()=>{}},close(){}}
  })
  await port.open(event=>events.push(event),code(offer))
  assert.equal(events.at(-1).type,'select')
  targets = [{botId:'b',botName:'新助手',home:true,sessionId:'two',title:'主会话'}]
  const fresh = await port.refreshTargets()
  await port.select(fresh[0])
  assert.equal(selected.sessionId,'two')
  assert.equal(events.at(-2).type,'ready')
  assert.equal(connects,1)
  port.close()
})

test('one durable ID per utterance, distinct even within one millisecond', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const f = fixture({relay:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  const send = id => f.port.send(id,'原文','normal')
  assert.deepEqual(await Promise.all([send('turn-1'),send('turn-1'),send('turn-2')]),['sent','sent','sent'])
  assert.equal(f.wireIds.length,2)
  assert.notEqual(...f.wireIds)
  for (const id of f.wireIds) {
    assert.match(id,/^\d{13}-[0-9a-f]{32}$/)
    assert.equal(id.slice(0,13),String(Date.now()))
  }
  f.port.close()
})

test('only the matching journal submission and fence can settle a pending speech send',async () => {
  const f = fixture({relay:true,pending:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  let result
  const sending = f.port.send('turn-1','原文','normal').then(s=>{result=s})
  await tick()
  const update = (seq,id,fence,dispatchState) => {
    const frame = batch(seq,'同一会话的其他回复')
    frame.batch.submissions = [{clientMessageId:id,dispatchState,fence}]
    f.streams[0](frame)
  }
  update(2,'other',4,'rejected'); update(3,f.wireIds[0],3,'accepted'); await tick()
  assert.equal(result,undefined)
  update(4,f.wireIds[0],4,'accepted'); await sending
  assert.equal(result,'sent')
  assert.equal(f.wireIds.length,1)
  f.port.close()
})

test('desktop refusal labels distinguish malformed operation IDs and stale sessions',()=>{
  const refused=(code,reason)=>receipt({ok:false,refusal:{code,details:{reason},message:'private'}},'i',1)
  assert.equal(refused('agent_session_operation_invalid','operationIdInvalid'),'badId')
  assert.equal(refused('agent_session_checkpoint_stale','fenceStale'),'stale')
  assert.equal(refused('agent_session_operation_conflict','fingerprintMismatch'),'fingerprint')
})

test('Relay ready control and unmarked snapshot/batch stay on one subscription', async () => {
  const f = fixture({relay:true,ready:true,unmarked:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  assert.equal(f.events[1].type,'ready')
  assert.ok(!f.requests.includes('agentSession.hold'))
  f.streams[0](batch(2,'新回复'))
  assert.equal(f.events.at(-2).message.text,'新回复')
  await f.port.select(f.events[0].targets[1]); await tick()
  assert.ok(f.requests.includes('agentSession.unsubscribe'))
  f.port.close()
})

test('only unsupported read hints retry once; legacy hold released on switch', async () => {
  const f = fixture({legacy:true,rejectHints:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  assert.equal(f.events[1].type,'ready')
  assert.equal(f.requests.filter(m=>m==='agentSession.subscribe').length,2)
  await f.port.select(f.events[0].targets[1]); await tick()
  assert.ok(f.requests.includes('agentSession.release'))
  assert.ok(!f.requests.includes('agentSession.send'))
  f.port.close()
})

test('a refused stream retains pairing without retrying authorization or enabling writes', async () => {
  const f = fixture({relay:true,denyFirst:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  assert.equal(f.events.at(-1).type,'select')
  assert.match(f.events.at(-1).reason,/DENIED/)
  assert.doesNotMatch(f.events.at(-1).reason,/private-refusal/)
  assert.equal(await f.port.send('early','不发送','normal'),'failed')
  assert.equal(f.requests.filter(m=>m==='agentSession.subscribe').length,1)
  await f.port.select(f.events.at(-1).targets[0]); await tick()
  assert.equal(f.events.at(-2).type,'ready')
  assert.equal(f.requests.filter(m=>m==='pairing.provisionRelay').length,1)
  f.port.close()
})

test('a socket close after selection reports LINK and only the bounded close code', async () => {
  const f = fixture({relay:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  f.sockets.at(-1).onclose({code:1006,reason:'private-reason'})
  assert.equal(f.events.at(-1).type,'offline')
  assert.ok(f.events.at(-1).reason.includes('[LINK 1006]'))
  assert.doesNotMatch(f.events.at(-1).reason,/private-reason/)
  assert.equal(f.events.filter(e=>e.type==='offline').length,1)
})

test('Pi requires dialog support; live identity is used, or the original chat when empty', async () => {
  for (const liveId of ['live-pi', '']) {
    const f = fixture({relay:true,pi:true,liveId})
    await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
    assert.equal(f.events[1].type,'ready')
    assert.equal(f.events[1].target.sessionId,liveId || 'home')
    assert.equal(await f.port.send('pi','原文','normal'),'sent')
    assert.ok(!f.requests.includes('bots.chat.open'))
    f.port.close()
  }
})

for (const [error,marker] of [
  [{code:'runtime_error',data:{refusal:{code:'structured_agent_session_unsupported',details:{reason:'clientCapabilityMissing'}}}},'CLIENT'],
  [{code:'structured_agent_session_unsupported',data:{refusal:{code:'structured_agent_session_unsupported',details:{reason:'hostDisabled'}}}},'SERVICE'],
  [{code:'runtime_error',data:{refusal:{code:'agent_session_ownership_unknown'}}},'ATTACH'],
  [{code:'agent_session_journal_unreadable'},'JOURNAL'], [{code:'reply_too_large'},'SIZE'],
  [{code:'forbidden',data:{refusal:{code:'invalid_argument'}}},'DENIED'],
  [{code:'runtime_error'},'RUNTIME'], [{code:'private-code'},'RPC']
]) test('structured subscription refusals: '+marker,async () => {
  for (const kind of ['rpcError','streamError']) {
    const f = fixture({relay:true,[kind]:{...error,message:'private-details'}})
    await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
    const last = f.events.at(-1)
    assert.equal(last.type,'select')
    const label = marker === 'RPC' && kind === 'streamError' ? 'FRAME' : marker
    assert.ok(last.reason.includes('[' + label + ']'),last.reason)
    assert.doesNotMatch(last.reason,/private/)
    assert.equal(f.requests.filter(m=>m==='agentSession.subscribe').length,1)
    assert.ok(!f.sockets.at(-1).closed)
    f.port.close()
  }
})

test('Pi questions and approvals are read-only, with stale resolutions ignored', async () => {
  const prompt = {itemId:'d',revision:1,body:{kind:'question',question:'继续吗？',resolution:{state:'pending'}}}
  const f = fixture({relay:true,pi:true,prompt})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  assert.match(f.events[1].dialog,/继续吗/)
  assert.equal(await f.port.send('unsafe','原文','normal'),'failed')
  const update = (sequence,items) => f.streams[0]({type:'batch',sessionId:'home',batch:{cursor:{epoch:'a',sequence},items,removedItemIds:[]}})
  const approval = {itemId:'a',revision:2,body:{kind:'approval',detail:'private-tool',resolution:{state:'pending'}}}
  const done = item => ({...item,revision:item.revision+1,body:{...item.body,resolution:{state:'resolved'}}})
  update(2,[done(prompt),approval]); update(3,[prompt])
  assert.match(f.events.at(-1).dialog,/待审批/)
  assert.doesNotMatch(JSON.stringify(f.events),/private-tool/)
  assert.equal(await f.port.send('unsafe2','原文','normal'),'failed')
  assert.ok(!f.requests.some(m=>m.includes('respondTo')||m==='agentSession.send'))
  update(4,[done(approval)])
  assert.equal(f.events.at(-1).dialog,undefined)
  assert.equal(await f.port.send('safe','原文','normal'),'sent')
  f.port.close()
})

test('same install receipt with reordered fields is still accepted', async () => {
  const f = fixture({ relay: true, reordered: true })
  await f.open()
  assert.equal(f.events[0].type, 'select')
  f.port.close()
})

for (const [options, marker] of [
  [{denied:true}, 'REFUSED 4101'], [{wrongKey:true}, 'DESKTOP'], [{wrongTranscript:true}, 'AUTH'],
  [{refuse:'status.get'}, 'STATUS'], [{refuse:'pairing.provisionRelay'}, 'INSTALL'],
  [{uncommitted:true}, 'CONFIRM'], [{refuse:'pairing.exchangeTicket'}, 'TICKET'],
  [{refuse:'runtime.clientCapabilities.update'},'NEG'], [{dropCapabilities:true},'NEG'],
  [{refuse:'bots.list'}, 'BOTS'], [{refuse:'bots.chatTree'}, 'CHATS']
]) test('reports only a bounded diagnostic: ' + marker, async () => {
  const f = fixture({relay:true, ...options})
  await f.open()
  assert.equal(f.events.length,1)
  assert.equal(f.events[0].type,'offline')
  assert.ok(f.events[0].reason.includes('[' + marker + ']'), f.events[0].reason)
  assert.doesNotMatch(f.events[0].reason, /private-service-error|fake-ticket|wss:|edge.invalid/)
  assert.ok(f.sockets.every(s => s.closed))
})

for (const options of [{ wrongKey: true }, { wrongTranscript: true }, { relay: true, uncommitted: true }]) test(`reject ${JSON.stringify(options)}`, async () => {
  const f = fixture(options)
  await f.open()
  assert.deepEqual(f.events.map(e => e.type), ['offline'])
  assert(!f.requests.includes('bots.list'))
  assert(f.sockets.every(s => s.closed))
})

for (const changed of [true, false]) test(changed ? 'home changed before submit' : 'lost receipt never retried', async () => {
  const f = fixture({ lost: true })
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  if (changed) f.change()
  assert.equal(await f.port.send('id', '原文', 'append'), changed ? 'failed' : 'unknown')
  assert.equal(await f.port.send('id', '原文', 'append'), 'failed')
  assert.equal(f.requests.filter(m => m === 'agentSession.send').length, changed ? 0 : 1)
  assert.equal(f.events.at(-1).type, 'offline')
  assert.match(f.events.at(-1).reason,changed ? /BIND.*未发送/ : /LINK.*发送结果未知/)
})

for (const rebase of ['before','after']) test('empty startup checkpoint '+rebase+' receipt keeps subscription and advances next send',async () => {
  const f = fixture({relay:true,rebase})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  assert.equal(await f.port.send('a','原文','normal'),'sent')
  f.streams[0]({...batch(2,'启动后的回复'),fence:5})
  assert.equal(f.events.at(-2).message.text,'启动后的回复')
  assert.equal(await f.port.send('b','原文','normal'),'sent')
  assert.equal(f.events.filter(e=>e.type==='ready').length,1)
  assert.equal(f.events.filter(e=>e.type==='select').length,1)
  assert.equal(f.wireIds.length,2)
  f.port.close()
})

for (const recorded of [true,false,undefined]) test('no reply: read-only lookup without resending, recorded='+recorded,async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f = fixture({relay:true,silent:true,recorded})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  const result = f.port.send('a','原文','normal')
  await tick(); t.mock.timers.tick(10000); await tick()
  t.mock.timers.tick(5000); await tick()
  assert.equal(await result,recorded === true ? 'recorded' : recorded === false ? 'noRecord' : 'sendTimeout')
  assert.equal(f.requests.filter(m=>m==='agentSession.sendRecorded').length,recorded === undefined ? 0 : 1)
  assert.equal(f.wireIds.length,1)
  f.port.close()
})

test('reset refreshes same epoch without a second ready; different epoch reports cause while a send is pending',async () => {
  const f = fixture({relay:true,pending:true})
  await f.open(); await f.port.select(f.events[0].targets[0]); await tick()
  const send = f.port.send('a','原文','normal'); await tick()
  const reset = {...snapshot(),type:'reset',reset:'journal_gap',fence:5}
  reset.page.liveCursor = {epoch:'a',sequence:2}
  reset.page.submissions = [{clientMessageId:f.wireIds[0],fence:5,dispatchState:'accepted'}]
  f.streams[0](reset)
  assert.equal(await send,'sent')
  assert.equal(f.events.filter(e=>e.type==='ready').length,1)
  f.port.close()
  const other = fixture({relay:true,pending:true})
  await other.open(); await other.port.select(other.events[0].targets[0]); await tick()
  const pending = other.port.send('b','原文','normal'); await tick()
  reset.page.epoch = 'new'
  other.streams[0](reset)
  assert.equal(await pending,'unknown')
  assert.match(other.events.at(-1).reason,/EPOCH.*发送结果未知/)
  other.port.close()
})

test('host work and turn end override stale running rows and survive empty frames',()=>{
  const journal=new Journal('home',snapshot())
  assert.equal(journal.phase(),'answer')
  const state=(seq,fields)=>journal.apply({type:'batch',sessionId:'home',batch:{items:[],removedItemIds:[],cursor:{epoch:'a',sequence:seq}},...fields})
  state(1,{working:false});assert.equal(journal.phase(),'idle')
  state(2,{});assert.equal(journal.phase(),'idle')
  journal.apply({...batch(3,'答','completed'),working:true});assert.equal(journal.phase(),'busy')
  journal.apply({...batch(4,'更新'),latestTurn:{turn:{state:'completed'}}});assert.equal(journal.phase(),'idle')
  journal.apply(batch(5,'继续'));assert.equal(journal.phase(),'answer')
})

test('drop tool/approval contents, reject epoch change, ignore regressing fence and retract tombstones', () => {
  const journal = new Journal('home', snapshot())
  const tools = batch(2, '')
  tools.batch.items = ['tool-call', 'approval'].map(kind => ({ itemId: kind, revision: 1, body: { kind, state: 'running' } }))
  assert.deepEqual(journal.apply(tools), [])
  assert.equal(journal.phase(), 'tool')
  assert.deepEqual(journal.apply({ ...tools, fence: 9 }),[])
  assert.equal(journal.fence,9)
  assert.deepEqual(journal.apply({ ...batch(3,'stale'),fence:4 }),[])
  assert.deepEqual(journal.apply({ ...batch(1,'old cursor'),fence:10 }),[])
  assert.equal(journal.fence,9)
  assert.throws(()=>journal.apply({...tools,fence:-1}))
  tools.batch.cursor.epoch = 'new'; assert.throws(() => journal.apply(tools))
  tools.batch.cursor.epoch = 'a'; tools.batch.removedItemIds = ['m']
  const removed=[]; journal.apply(tools,undefined,ids=>removed.push(...ids))
  assert.deepEqual(removed,['m'])
})

test('queued, pending and rejected are distinct; mismatched receipt is unknown', () => {
  const read = obj => receipt({ ok: true, fence: 1, value: { clientMessageId: 'i', ...obj } }, 'i', 1)
  assert.equal(receipt({ ok: false, refusal: { code: 'agent_session_operation_unknown' } }, 'i', 1), 'unknown')
  assert.equal(read({ queued: { state: 'waiting' } }), 'queued')
  assert.equal(read({ submission: { clientMessageId: 'i', dispatchState: 'pending' } }), 'unknown')
  assert.equal(read({ submission: { clientMessageId: 'i', dispatchState: 'rejected' } }), 'failed')
  assert.equal(read({ submission: { clientMessageId: 'j', dispatchState: 'accepted' } }), 'unknown')
})
