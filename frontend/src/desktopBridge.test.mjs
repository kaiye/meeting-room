import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import ts from 'typescript'

const source = readFileSync(new URL('./desktopBridge.ts', import.meta.url), 'utf8')
const {outputText} = ts.transpileModule(source, {
  compilerOptions: {target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext},
})
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')

test('a browser with no app bridge never requests Windows audio', async () => {
  globalThis.window = {chrome: {}}
  const web = await import(moduleUrl + '#web')
  assert.equal(web.systemAudio, false)
  assert.equal(web.isWindowsDesktop, false)
  assert.equal(web.storageBridge, undefined)
})

test('loopback accepts only the current session and follows the worklet clock', async () => {
  let receive
  const requests = [], sources = [], warnings = []
  const host = {
    addEventListener(type, cb) { assert.equal(type, 'message'); receive = data => cb({data}) },
    postMessage(message) {
      requests.push(message)
      receive({id: message.id, result: {current: 'Store', pending: ''}})
    },
  }
  globalThis.window = {meetingRoomWindows: true, chrome: {webview: host}}
  globalThis.document = {documentElement: {lang: 'zh-CN'}}
  const win = await import(moduleUrl + '#win')
  assert.equal(win.systemAudio, true)
  const storage = await win.storageBridge.postMessage({action: 'storage'})
  assert.equal(storage.current, 'Store')
  const node = {}
  const input = {connect(target) { assert.equal(target, node) }, disconnect() {}}
  const context = {
    currentTime: 1, state: 'running',
    createGain() { return input },
    createBuffer(ch, size, rate) {
      assert.equal(ch, 1)
      const samples = new Float32Array(size)
      return {duration: size / rate, getChannelData: () => samples, samples}
    },
    createBufferSource() {
      return {connect(target) {assert.equal(target, input)}, start(at) {sources.push({at, buffer: this.buffer})}}
    },
  }
  const start = () => win.startLoopback(context, node, value => warnings.push(value))
  const stop = await start()
  const first = requests.at(-1).id
  const pcm = Buffer.from(new Int16Array([16384,-16384]).buffer).toString('base64')
  const send = audioSession => receive({audioSession, rate: 48000, pcm})
  send(first)
  assert.deepEqual(Array.from(sources[0].buffer.samples), [0.5, -0.5])
  assert.equal(sources[0].at, 1.01)
  receive({audioSession: first, lost: true})
  receive({audioSession: first, lost: false})
  assert.deepEqual(warnings, [true, false])
  stop()
  send(first)
  const stop2 = await start()
  const second = requests.at(-1).id
  send(first)
  context.state = 'suspended'
  send(second)
  assert.equal(sources.length, 1)
  context.state = 'running'
  send(second)
  assert.equal(sources.length, 2)
  stop2()
  assert.deepEqual(requests.map(m => m.action), ['storage', 'startSystem', 'stopSystem', 'startSystem', 'stopSystem'])
  assert.ok(requests.every(m => m.lang === 'zh-CN'))
})
