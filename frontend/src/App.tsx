import { ui, useLanguage } from './i18n'
import { Component, createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { HashRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { api, ensureWS, onWSMessage, type Meeting } from './api'
import ImportDialog from './components/ImportDialog'
import Modal from './components/Modal'
import SettingsModal from './components/SettingsModal'
import TopBar from './components/TopBar'
import HistoryPage from './pages/HistoryPage'
import MeetingDetails from './pages/MeetingDetails'
import MembersPage from './pages/MembersPage'
import RecordingView from './pages/RecordingView'
import { recorder } from './recorder'

interface AppCtx {
  meetings: Meeting[]
  refetchMeetings: () => Promise<void>
  openSettings: () => void
  openImport: () => void
}

const Ctx = createContext<AppCtx | null>(null)

export const useApp = (): AppCtx => {
  const value = useContext(Ctx)
  if (!value) throw new Error(ui("useApp 必须在 App 上下文内使用"))
  return value
}

interface ErrorBoundaryState {
  error: Error | null
}

// 全局异常兜底：避免单页渲染错误导致整页白屏与麦克风失控。
class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error) {
    console.error(ui("Meeting Room 渲染异常:"), error)
  }

  render() {
    if (!this.state.error) return this.props.children
    const active = recorder.state !== 'idle'
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="mr-porcelain max-w-md space-y-4 p-6">
          <h2 className="font-display text-base font-semibold text-ink">{ui("页面渲染出现异常")}</h2>
          <p className="rounded-md bg-danger-soft px-3.5 py-2.5 text-xs leading-relaxed text-danger">
            {this.state.error.message || ui("未知错误")}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {active && (
              <button
                type="button"
                onClick={() => {
                  recorder.forceAbort()
                  this.setState({ error: null })
                }}
                className="mr-btn-danger"
              >
                {ui("强制停止录音并释放麦克风")} </button>
            )}
            <button
              type="button"
              onClick={() => {
                window.location.hash = '#/'
                this.setState({ error: null })
              }}
              className="mr-btn-primary"
            >
              {ui("返回工作台")} </button>
          </div>
        </div>
      </div>
    )
  }
}

// 统一承接全局录音结束回调：无论用户在哪个页面点击停止，都可靠刷新列表并定位到目标会议详情。
function RecorderRouteSync({ refetchMeetings }: { refetchMeetings: () => Promise<void> }) {
  const navigate = useNavigate()
  const location = useLocation()
  const pathRef = useRef(location.pathname)
  pathRef.current = location.pathname

  useEffect(() => {
    recorder.onStopped = (id) => {
      refetchMeetings()
      const target = `/meeting/${id}`
      if (pathRef.current !== target) {
        navigate(`${target}?source=recording`)
      }
    }
  }, [navigate, refetchMeetings])

  return null
}

export default function App() {
  useLanguage()
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [endPrompt, setEndPrompt] = useState(false)
  const [endCountdown, setEndCountdown] = useState(60)
  const snoozeTsRef = useRef(0)
  const recentSegsRef = useRef<Array<{ t: number; len: number }>>([])

  const refetchMeetings = useCallback(async () => {
    try {
      setMeetings(await api<Meeting[]>('/meetings'))
    } catch (e) {
      console.error(e)
    }
  }, [])

  useEffect(() => {
    ensureWS()
    refetchMeetings()
    return onWSMessage((msg) => {
      if (msg.type === 'job-progress' && msg.status !== 'running') refetchMeetings()
      if (msg.type === 'live-transcript' && msg.meetingId === recorder.meetingId && msg.segments) {
        const now = Date.now()
        recentSegsRef.current.push(...msg.segments.map((s) => ({ t: now, len: s.text.length })))
        recentSegsRef.current = recentSegsRef.current.slice(-50)
      }
    })
  }, [refetchMeetings])

  useEffect(() => {
    const t = setInterval(() => {
      if (recorder.state !== 'recording') {
        setEndPrompt(false)
        return
      }
      if (endPrompt || Date.now() - snoozeTsRef.current < 10 * 60 * 1000) return
      const quiet = recorder.quietMs > 5 * 60 * 1000
      const last8 = recentSegsRef.current.slice(-8)
      const fillers =
        last8.length >= 8 && last8.every((s) => s.len <= 6) && Date.now() - last8[0].t >= 4 * 60 * 1000
      if (quiet || fillers) {
        setEndCountdown(60)
        setEndPrompt(true)
      }
    }, 10000)
    return () => clearInterval(t)
  }, [endPrompt])

  useEffect(() => {
    if (!endPrompt) return
    const t = setInterval(() => {
      setEndCountdown((c) => {
        if (c <= 1) {
          setEndPrompt(false)
          recorder.stop()
          return 60
        }
        return c - 1
      })
    }, 1000)
    return () => clearInterval(t)
  }, [endPrompt])

  return (
    <Ctx.Provider
      value={{
        meetings,
        refetchMeetings,
        openSettings: () => setSettingsOpen(true),
        openImport: () => setImportOpen(true),
      }}
    >
      <HashRouter>
        <RecorderRouteSync refetchMeetings={refetchMeetings} />
        <div className="mr-stage flex h-screen flex-col overflow-hidden font-sans text-ink">
          <TopBar />
          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <AppErrorBoundary>
              <Routes>
                <Route path="/" element={<RecordingView />} />
                <Route path="/history" element={<HistoryPage />} />
                <Route path="/meeting/:id" element={<MeetingDetails />} />
                <Route path="/members" element={<MembersPage />} />
              </Routes>
            </AppErrorBoundary>
          </main>
        </div>
        {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
        {importOpen && <ImportDialog onClose={() => setImportOpen(false)} />}
        {endPrompt && (
          <Modal
            title={ui("会议似乎已经结束了")}
            onClose={() => {
              snoozeTsRef.current = Date.now()
              setEndPrompt(false)
            }}
            footer={
              <>
                <button
                  type="button"
                  onClick={() => {
                    snoozeTsRef.current = Date.now()
                    setEndPrompt(false)
                  }}
                  className="mr-btn-secondary"
                >
                  {ui("继续录音")} </button>
                <button
                  type="button"
                  onClick={() => {
                    setEndPrompt(false)
                    recorder.stop()
                  }}
                  className="mr-btn-danger"
                >
                  {ui("结束录音")} </button>
              </>
            }
          >
            <p className="text-sm leading-relaxed text-ink-2">
              {ui("最近几分钟没有检测到有效发言。如果会议已经结束，请手动停止；")} <span className="mr-tabular font-semibold text-danger"> {endCountdown} {ui("秒")}</span>
              {ui("内未操作将自动结束并保存。")} </p>
            <p className="mt-2 text-xs text-muted">{ui("点击继续录音后 10 分钟内不会再提醒。")}</p>
          </Modal>
        )}
      </HashRouter>
    </Ctx.Provider>
  )
}
