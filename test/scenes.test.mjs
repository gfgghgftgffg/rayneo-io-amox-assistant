import test from 'node:test'
import assert from 'node:assert/strict'
import { actions, command, move, Reader, textPage, wrap } from '../src/scenes/reader.ts'

const measure = s => Array.from(s).reduce((w, c) => w + (c === 'i' ? 1 : 2), 0)
const message = (id, text) => ({ id, text, role: 'assistant', revision: 1 })

test('variable widths, long words, surrogate pairs and blank lines', () => {
  const rows = wrap('a', 'ii中😀iii\r\n\nabcdef', 4, measure)
  assert.deepEqual(rows.map(r => r.text), ['ii中', '😀ii', 'i', '', 'ab', 'cd', 'ef'])
  assert.deepEqual(rows.map(r => r.offset), [0, 3, 7, 9, 10, 12, 14])
  assert.equal(wrap('a', 'i'.repeat(1200), 508, measure).length, 3)
})

test('stream follows tail, manual page anchored across previous edits, draft and font changes', () => {
  const reader = new Reader()
  const body = message('b', 'abcdefghijklmnop')
  const lines = reader.reflow([message('a', '12'), body], 4, 16, measure)
  const read = (lines, count, steps) => reader.page(lines, count, true, steps).rows.map(r => r.text)
  assert.deepEqual(read(lines, 2), ['mn', 'op'])
  assert.deepEqual(read(lines, 2, [-1]), ['ij', 'kl'])
  const longer = [message('a', '123456789'), message('b', body.text + 'qrst')]
  const stream = reader.reflow(longer, 4, 16, measure)
  assert.deepEqual(read(stream, 1), ['ij'])
  assert.equal(reader.page(stream, 2, true).below, true)
  assert.deepEqual(read(reader.reflow(longer, 6, 14, measure), 2), ['ghi', 'jkl'])
  assert.deepEqual(read(stream, 2, [1, 1]), ['qr', 'st'])
  assert.deepEqual(read(wrap('b', 'abcdefghijklmnopqrstuv', 4, measure), 2), ['st', 'uv'])
})

test('follow preference, manual latest, evicted history and boundary steps', () => {
  const reader = new Reader()
  const a = wrap('a', '123456', 4, measure)
  const b = wrap('b', 'abcdefgh', 4, measure)
  reader.page(a, 2, false)
  assert.equal(reader.page([...a, ...b], 2, false).rows[0].text, '34')
  assert.equal(reader.page(b, 2, false).rows[0].text, 'ab')
  reader.latest()
  assert.equal(reader.page(b, 2, false).rows[0].text, 'ef')
  assert.equal(reader.page(b, 2, false, [-1, -1]).rows[0].text, 'ab')
  assert.equal(reader.page(b, 2, true).rows[0].text, 'ef')
})

test('native text first frame and visible conversation use distinct titles and mic labels', () => {
  const reader = new Reader()
  const s = {connection:'unpaired',messages:[],phase:'idle',status:'请在手机配对',mic:'off',settings:{fontSize:16,follow:true}}
  const view = (focus=-1) => textPage(reader,s,508,176,focus)
  assert.equal(view().body,'请在手机配对')
  assert.equal(view().mic,'已关麦')
  Object.assign(s,{connection:'ready',target:{botName:'小莫'},mic:'listening',status:'正在听',draft:'明天',messages:[message('1','你好')]})
  assert.equal(view().body,'明天')
  assert.equal(view().title,'正在听写')
  assert.equal(view().font,20)
  s.draft = '这个问题很长，应该把整句都放在正文里面，不要只看得到最后一行。'
  assert.ok(view().body.includes('\n'))
  assert.doesNotMatch(view().body,/你好/)
  assert.equal(view().mic,'正在听')
  assert.match(view(0).body,/›  关麦/)
  assert.equal(command('DPAD_CENTER',23,false),0)
  assert.equal(command(undefined,23,false),0)
  assert.equal(command('Back',23,false),undefined)
})

test('menu never offers unmute before ready; no wrap or implicit system-key actions', () => {
  const menu = (connection, mic = 'off') => actions({ connection, mic })
  assert.deepEqual(menu('ready'), ['开麦', '回到最新', '返回对话'])
  assert.equal(menu('ready', 'starting')[0], '关麦')
  assert.equal(menu('ready', 'listening')[0], '关麦')
  assert.equal(menu('offline')[0], '重试')
  for (const c of ['unpaired', 'connecting', 'select']) assert.deepEqual(menu(c), ['回到最新', '返回对话'])
  assert.equal(move(0, -1, 3), 0)
  assert.equal(move(2, 1, 3), 2)
  assert.equal(move(1, command('ArrowLeft', 1, false), 3), 0)
  assert.equal(command('Right', 1, true), 1)
  assert.equal(command('Confirm', 1, false), 0)
  assert.equal(command('Confirm', 1, true), undefined)
  assert.equal(command('Enter', -1, false), undefined)
  for (const key of ['Escape', 'Back', 'Home', undefined]) assert.equal(command(key, 1, false), undefined)
})
