import { desktopBridge, isWindowsDesktop, startLoopback } from './desktopBridge'
import { ui } from './i18n'
// 浏览器实时录音采集器：麦克风（+ 可选标签页音频）-> AudioWorklet 混音 -> 16kHz s16le 重采样 -> WebSocket 上行。
// 作为全局单一权威状态源，通过 subscribe / useRecorder() 驱动 TopBar、RecordingView 与 MeetingDetails 实时同步，
// 保证任意失败、断连、切页或停止都能立刻释放麦克风音轨。
import { useSyncExternalStore } from 'react'

const workletCode = `
class PCMCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length && input[0].length) {
      const n = input[0].length;
      const mono = new Float32Array(n);
      for (let c = 0; c < input.length; c++) {
        const ch = input[c];
        for (let i = 0; i < n; i++) mono[i] += ch[i] / input.length;
      }
      this.port.postMessage(mono, [mono.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm-capture', PCMCapture);
`

export type RecorderState = 'idle' | 'starting' | 'recording' | 'paused' | 'stopping'

export interface RecorderSnapshot {
  state: RecorderState
  meetingId: string
  meetingTitle: string
  isResume: boolean
  error: string
  captureWarning?: string
}

// 录音中关闭或刷新标签页会中断采集，先弹浏览器拦截提示避免误关。
const warnBeforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault()
  e.returnValue = ''
}

export class Recorder {
  state: RecorderState = 'idle'
  meetingId = ''
  meetingTitle = ''
  isResume = false
  error = ''
  private captureWarning = ''

  // 用于长时间静音提醒：每次采到有效音量即刷新时间戳。
  private lastVoiceTs = 0
  private ws: WebSocket | null = null
  private audioCtx: AudioContext | null = null
  private streams: MediaStream[] = []
  private loopbackNode: AudioWorkletNode | null = null
  private stopLoopback: (() => void) | null = null
  private loopbackWarning = (lost: boolean) => {
    this.captureWarning = lost ? ui("正在重连系统音频，当前仅录制麦克风。") : ''
    this.emit()
  }
  private flushSamples: (() => void) | null = null
  private timer: number | null = null
  private heartbeatTimer: number | null = null
  private stopFallbackTimer: number | null = null
  private workletUrl: string | null = null
  private floatBuf = new Float32Array(0)
  private startedAt = 0
  private pausedTotal = 0
  private pausedAt = 0
  private sessionSeq = 0
  private listeners = new Set<() => void>()
  private snapshot: RecorderSnapshot = {
    state: 'idle',
    meetingId: '',
    meetingTitle: '',
    isResume: false,
    error: '',
  }

  onStopped: (meetingId: string, opts: { isResume: boolean }) => void = () => {}

  constructor() {
    if (!desktopBridge) return
    window.addEventListener('meeting-room-native-recording', event => {
      const {state, meetingId, error, voice, captureWarning} = (event as CustomEvent<Partial<RecorderSnapshot> & { voice?: boolean }>).detail
      if (voice) { this.lastVoiceTs = Date.now(); return }
      if (typeof captureWarning === 'string') this.captureWarning = captureWarning
      if (state === 'idle' || state === 'paused' || state === 'stopping') this.captureWarning = ''
      if (error) this.error = error
      if (state === 'idle') {
        this.finishSession(this.sessionSeq, meetingId ?? this.meetingId, true, this.error)
        return
      }
      if (state === 'recording') {
        this.lastVoiceTs = Date.now()
        if (this.state === 'paused') this.pausedTotal += Date.now() - this.pausedAt
        if (!this.startedAt) this.startedAt = Date.now()
      }
      if (state === 'paused') this.pausedAt = Date.now()
      if (meetingId) this.meetingId = meetingId
      if (state) this.state = state
      this.emit()
    })
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): RecorderSnapshot => this.snapshot

  private emit() {
    this.snapshot = {
      state: this.state,
      meetingId: this.meetingId,
      meetingTitle: this.meetingTitle,
      isResume: this.isResume,
      error: this.error,
      captureWarning: this.captureWarning,
    }
    this.listeners.forEach((fn) => fn())
  }

  clearError() {
    if (!this.error && !this.captureWarning) return
    this.error = ''
    this.captureWarning = ''
    this.emit()
  }

  // 距离上次检测到有效人声的毫秒数。
  get quietMs(): number {
    if (this.state !== 'recording' || !this.lastVoiceTs) return 0
    return Date.now() - this.lastVoiceTs
  }

  get elapsedMs(): number {
    if (!this.startedAt || this.state === 'idle' || this.state === 'starting') return 0
    const pausedExtra = this.state === 'paused' ? Date.now() - this.pausedAt : 0
    return Math.max(0, Date.now() - this.startedAt - this.pausedTotal - pausedExtra)
  }

  // 立即释放所有本地媒体轨道、AudioContext 与定时器，确保麦克风占用零残留。
  private releaseMedia() {
    this.flushSamples = null
    this.stopLoopback?.()
    this.stopLoopback = null
    this.loopbackNode = null
    this.captureWarning = ''
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const st of this.streams) {
      st.getTracks().forEach((t) => {
        try {
          t.stop()
        } catch {
          // 忽略已停止轨道
        }
      })
    }
    this.streams = []
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {})
      this.audioCtx = null
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl)
      this.workletUrl = null
    }
    this.floatBuf = new Float32Array(0)
    window.removeEventListener('beforeunload', warnBeforeUnload)
  }

  private clearStopFallback() {
    if (this.stopFallbackTimer !== null) {
      clearTimeout(this.stopFallbackTimer)
      this.stopFallbackTimer = null
    }
  }

  private finishSession(seq: number, finishedId: string, triggerCallback: boolean, errMsg = '') {
    if (seq !== this.sessionSeq) return
    const wasResume = this.isResume
    this.clearStopFallback()
    this.releaseMedia()
    if (this.ws) {
      const sock = this.ws
      this.ws = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        try {
          sock.close()
        } catch {
          // 忽略关闭异常
        }
      }
    }
    this.state = 'idle'
    this.meetingId = ''
    this.meetingTitle = ''
    this.isResume = false
    this.startedAt = 0
    this.pausedTotal = 0
    this.pausedAt = 0
    this.lastVoiceTs = 0
    this.error = errMsg
    this.emit()
    if (triggerCallback && finishedId) {
      this.onStopped(finishedId, { isResume: wasResume })
    }
  }

  async start(opts: {
    title: string
    language: string
    tabAudio: boolean
    participants?: string[]
    context?: string
    resumeMeetingId?: string
    calendarUid?: string
  }): Promise<string> {
    if (this.state !== 'idle') {
      throw new Error(this.state === 'stopping' ? ui("上一场录音正在收尾，请稍候…") : ui("已有录音正在进行中"))
    }

    const seq = ++this.sessionSeq
    this.state = 'starting'
    this.meetingId = opts.resumeMeetingId ?? ''
    this.meetingTitle = opts.title
    this.isResume = Boolean(opts.resumeMeetingId)
    this.error = ''
    this.emit()

    const acquiredStreams: MediaStream[] = []
    let ws: WebSocket | null = null
    let audioCtx: AudioContext | null = null
    let workletUrl: string | null = null
    let releaseLoopback: (() => void) | null = null

    try {
      if (desktopBridge) {
        const {tabAudio, resumeMeetingId, ...options} = opts
        return await desktopBridge.postMessage({action:'start', options:{
          ...options, systemAudio:tabAudio, meetingId:resumeMeetingId ?? ''
        }}) as string
      }
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      })
      acquiredStreams.push(mic)
      if (seq !== this.sessionSeq) {
        throw new Error(ui("录音启动已取消"))
      }

      if (opts.tabAudio && !isWindowsDesktop) {
        const tab = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
        if (tab.getAudioTracks().length) acquiredStreams.push(tab)
        else tab.getTracks().forEach((t) => t.stop())
      }
      audioCtx = new AudioContext()
      workletUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }))
      await audioCtx.audioWorklet.addModule(workletUrl)
      const node = new AudioWorkletNode(audioCtx, 'pcm-capture', { numberOfOutputs: 0 })
      if (opts.tabAudio && isWindowsDesktop && seq === this.sessionSeq) {
        try { releaseLoopback = await startLoopback(audioCtx, node, this.loopbackWarning) }
        catch { throw new Error(ui("系统音频不可用，请检查输出设备或改用仅麦克风录音。")) }
        if (seq !== this.sessionSeq) throw new Error(ui("录音启动已取消"))
        this.stopLoopback = releaseLoopback
        this.loopbackNode = node
      }
      if (seq !== this.sessionSeq) {
        throw new Error(ui("录音启动已取消"))
      }

      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
      ws = new WebSocket(proto + location.host + '/api/v1/live')
      ws.binaryType = 'arraybuffer'
      await new Promise<void>((res, rej) => {
        if (!ws) return rej(new Error(ui("无法创建录音连接")))
        const openTimeout = window.setTimeout(() => rej(new Error(ui("连接录音服务器超时"))), 5000)
        ws.onopen = () => {
          clearTimeout(openTimeout)
          res()
        }
        ws.onerror = () => {
          clearTimeout(openTimeout)
          rej(new Error(ui("无法连接服务器")))
        }
      })

      ws.send(
        JSON.stringify({
          type: 'start',
          title: opts.title,
          language: opts.language,
          participants: opts.participants ?? [],
          context: opts.context ?? '',
          meetingId: opts.resumeMeetingId ?? '',
          calendarUid: opts.calendarUid ?? '',
        }),
      )

      const meetingId = await new Promise<string>((res, rej) => {
        if (!ws) return rej(new Error(ui("连接已关闭")))
        const to = window.setTimeout(() => rej(new Error(ui("服务器无响应"))), 8000)
        ws.onmessage = (ev) => {
          try {
            const m = JSON.parse(String(ev.data)) as { type?: string; meetingId?: string; error?: string }
            if (m.type === 'started' && m.meetingId) {
              clearTimeout(to)
              res(m.meetingId)
            } else if (m.type === 'error') {
              clearTimeout(to)
              rej(new Error(m.error || ui("服务器拒绝开始录音")))
            }
          } catch {
            // 忽略非 JSON 消息
          }
        }
        ws.onclose = () => {
          clearTimeout(to)
          rej(new Error(ui("录音连接在启动阶段断开")))
        }
      })

      if (seq !== this.sessionSeq) {
        throw new Error(ui("录音启动已取消"))
      }

      for (const st of acquiredStreams) {
        const tracks = st.getAudioTracks()
        if (tracks.length) audioCtx.createMediaStreamSource(new MediaStream(tracks)).connect(node)
      }

      node.port.onmessage = (e) => {
        if (seq !== this.sessionSeq || this.audioCtx !== audioCtx) return
        const b = e.data as Float32Array
        for (let i = 0; i < b.length; i += 16) {
          if (Math.abs(b[i]) > 0.02) {
            this.lastVoiceTs = Date.now()
            break
          }
        }
        const merged = new Float32Array(this.floatBuf.length + b.length)
        merged.set(this.floatBuf)
        merged.set(b, this.floatBuf.length)
        this.floatBuf = merged
      }

      const ratio = audioCtx.sampleRate / 16000
      const activeWs = ws
      this.flushSamples = () => {
        if (seq !== this.sessionSeq) return
        const outLen = Math.floor((this.floatBuf.length - 1) / ratio)
        if (outLen <= 0 || activeWs.readyState !== WebSocket.OPEN) return
        const out = new Int16Array(outLen)
        for (let i = 0; i < outLen; i++) {
          const pos = i * ratio
          const i0 = Math.floor(pos)
          const frac = pos - i0
          const v = this.floatBuf[i0] * (1 - frac) + (this.floatBuf[i0 + 1] ?? this.floatBuf[i0]) * frac
          out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
        }
        this.floatBuf = this.floatBuf.slice(Math.ceil(outLen * ratio))
        activeWs.send(out.buffer)
      }
      this.timer = window.setInterval(this.flushSamples, 500)

      // 定时心跳，确保暂停录音期间 WebSocket 不会触发服务端超时断开。
      this.heartbeatTimer = window.setInterval(() => {
        if (seq !== this.sessionSeq) return
        if (activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(JSON.stringify({ type: 'ping' }))
        }
      }, 15000)

      activeWs.onmessage = (ev) => {
        if (seq !== this.sessionSeq) return
        try {
          const m = JSON.parse(String(ev.data)) as { type?: string; meetingId?: string }
          if (m.type === 'stopped') {
            this.finishSession(seq, m.meetingId || meetingId, true)
          }
        } catch {
          // 忽略非 JSON 消息
        }
      }

      activeWs.onclose = () => {
        if (seq !== this.sessionSeq) return
        if (this.state === 'stopping') {
          this.finishSession(seq, this.meetingId || meetingId, true)
        } else if (this.state === 'recording' || this.state === 'paused') {
          this.finishSession(seq, this.meetingId || meetingId, false, ui("与录音服务器的连接已断开，已自动停止并释放麦克风"))
        }
      }

      this.ws = activeWs
      this.audioCtx = audioCtx
      this.workletUrl = workletUrl
      this.streams = acquiredStreams
      this.meetingId = meetingId
      this.startedAt = Date.now()
      this.pausedTotal = 0
      this.pausedAt = 0
      this.lastVoiceTs = Date.now()
      this.state = 'recording'
      this.error = ''
      window.addEventListener('beforeunload', warnBeforeUnload)
      this.emit()
      return meetingId
    } catch (e: unknown) {
      // 启动阶段任意异常必须立即释放所有已申请的麦克风轨道和连接，严防泄露。
      releaseLoopback?.()
      acquiredStreams.forEach((st) => st.getTracks().forEach((t) => t.stop()))
      if (audioCtx) audioCtx.close().catch(() => {})
      if (workletUrl) URL.revokeObjectURL(workletUrl)
      if (ws) {
        ws.onmessage = null
        ws.onclose = null
        ws.onerror = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          try {
            ws.close()
          } catch {
            // 忽略
          }
        }
      }
      if (seq === this.sessionSeq) {
        this.releaseMedia()
        this.ws = null
        this.state = 'idle'
        this.meetingId = ''
        this.meetingTitle = ''
        this.isResume = false
        this.error = e instanceof Error ? e.message : String(e)
        this.emit()
      }
      throw e
    }
  }

  async pause() {
    if (desktopBridge) { await desktopBridge.postMessage({action:'pause'}); return }
    if (this.state !== 'recording' || !this.audioCtx) return
    this.stopLoopback?.()
    this.stopLoopback = null
    this.captureWarning = ''
    await this.audioCtx.suspend()
    if (this.state !== 'recording') return
    this.pausedAt = Date.now()
    this.state = 'paused'
    this.emit()
  }

  async resume() {
    if (desktopBridge) { await desktopBridge.postMessage({action:'resume'}); return }
    if (this.state !== 'paused' || !this.audioCtx) return
    if (this.loopbackNode) {
      const node = this.loopbackNode
      let stop: () => void
      try { stop = await startLoopback(this.audioCtx, node, this.loopbackWarning) }
      catch { throw new Error(ui("系统音频不可用，请检查输出设备或改用仅麦克风录音。")) }
      if (node !== this.loopbackNode) { stop(); return }
      this.stopLoopback = stop
    }
    await this.audioCtx.resume()
    if (this.state !== 'paused') return
    this.pausedTotal += Date.now() - this.pausedAt
    this.lastVoiceTs = Date.now()
    this.state = 'recording'
    this.emit()
  }

  stop() {
    if (desktopBridge) {
      void desktopBridge.postMessage({action:'stop'}).catch(err => {this.error = String(err); this.emit()})
      return
    }
    if (this.state === 'idle' || this.state === 'stopping') return
    const seq = this.sessionSeq
    const currentId = this.meetingId

    // 如果仍在启动阶段，直接递增 seq 取消启动并立即释放所有资源。
    if (this.state === 'starting') {
      this.sessionSeq++
      this.releaseMedia()
      this.state = 'idle'
      this.meetingId = ''
      this.meetingTitle = ''
      this.isResume = false
      this.emit()
      return
    }

    // Send the last partial chunk before the stop frame.
    this.flushSamples?.()
    // 立刻停掉本地麦克风与音频管线，确保系统麦克风指示灯瞬间熄灭。
    this.releaseMedia()
    this.state = 'stopping'
    this.emit()

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'stop' }))
      } catch {
        this.finishSession(seq, currentId, true)
        return
      }
      // 兜底：若服务端 10 秒内未回 stopped，强制收尾释放状态，避免卡死。
      this.clearStopFallback()
      this.stopFallbackTimer = window.setTimeout(() => {
        this.finishSession(seq, currentId, true)
      }, 10000)
    } else {
      this.finishSession(seq, currentId, true)
    }
  }

  // 紧急强制终止并释放麦克风（用于错误边界等兜底场景）。
  forceAbort() {
    if (desktopBridge) { this.stop(); return }
    this.sessionSeq++
    this.clearStopFallback()
    this.releaseMedia()
    if (this.ws) {
      const sock = this.ws
      this.ws = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
      try {
        sock.close()
      } catch {
        // 忽略
      }
    }
    this.state = 'idle'
    this.meetingId = ''
    this.meetingTitle = ''
    this.isResume = false
    this.startedAt = 0
    this.pausedTotal = 0
    this.pausedAt = 0
    this.error = ''
    this.emit()
  }
}

export const recorder = new Recorder()

export function useRecorder(): RecorderSnapshot {
  return useSyncExternalStore(recorder.subscribe, recorder.getSnapshot, recorder.getSnapshot)
}
