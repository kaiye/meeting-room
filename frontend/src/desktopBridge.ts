export const desktopBridge = (window as Window & {
  webkit?: { messageHandlers?: { meetingRoomDesktop?: { postMessage: (body: object) => Promise<unknown> } } }
}).webkit?.messageHandlers?.meetingRoomDesktop

interface WindowsMessage {
  id?: number
  result?: unknown
  error?: string
  audioSession?: number
  pcm?: string
  rate?: number
  lost?: boolean
}

type Host = {postMessage: (body: object) => void, addEventListener: (type: string, cb: (e: MessageEvent<WindowsMessage>) => void) => void}
const hostWindow = window as Window & {meetingRoomWindows?: boolean, chrome?: {webview?: Host}}
const host = hostWindow.meetingRoomWindows ? hostWindow.chrome?.webview : undefined
const pending = new Map<number, { resolve: (result: unknown) => void, reject: (err: Error) => void }>()
let sequence = 0
let capture: {id: number, receive: (data: WindowsMessage) => void} | undefined

host?.addEventListener('message', ({data}) => {
  if (data.audioSession) {
    if (capture?.id === data.audioSession) capture.receive(data)
    return
  }
  const request = pending.get(data.id)
  if (!request) return
  pending.delete(data.id)
  if (data.error) request.reject(new Error(data.error))
  else request.resolve(data.result)
})

function request(body: object, id = ++sequence) {
  return new Promise<unknown>((resolve, reject) => {
    pending.set(id, {resolve, reject})
    try { host!.postMessage({...body, id, lang: document.documentElement.lang}) }
    catch (e) { pending.delete(id); reject(e) }
  })
}

export const isWindowsDesktop = Boolean(host)
export const storageBridge = desktopBridge ?? (host ? {postMessage: request} : undefined)
export const systemAudio = !!desktopBridge || isWindowsDesktop

// Web Audio resamples the native render device's mono PCM to the microphone
// clock. Schedule a bounded amount of audio, never play it on the speakers.
export async function startLoopback(context: AudioContext, node: AudioWorkletNode, warn: (lost: boolean) => void) {
  const id = ++sequence
  const input = context.createGain()
  input.connect(node)
  let next = 0
  capture = {id, receive: ({pcm, rate, lost}) => {
    if (typeof lost === 'boolean') { warn(lost); return }
    if (!pcm || !rate || context.state !== 'running' || next > context.currentTime + 0.5) return
    const bytes = Uint8Array.from(atob(pcm), c => c.charCodeAt(0))
    const samples = new Int16Array(bytes.buffer)
    const buffer = context.createBuffer(1, samples.length, rate)
    const channel = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(input)
    next = Math.max(context.currentTime + 0.01, next)
    source.start(next)
    next += buffer.duration
  }}
  try { await request({action: 'startSystem'}, id) }
  catch (error) { if (capture?.id === id) capture = undefined; input.disconnect(); throw error }
  return () => {
    input.disconnect()
    if (capture?.id !== id) return
    capture = undefined
    void request({action: 'stopSystem'}).catch(console.error)
  }
}
