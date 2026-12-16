import { ui, useLanguage } from '../i18n'
// Ciel 云端白瓷顶栏：轻盈品牌抬头、居中同级路由胶囊导航条、全局录音指示与快捷停止、按需 ASR 状态胶囊与圆形工具按钮。
import { AlertCircle, AudioLines, History, Loader2, Mic, Power, RefreshCw, Settings, Square, Upload, Users, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api, fmtTs, onWSMessage, type ASRStatus } from '../api'
import { useApp } from '../App'
import { recorder, useRecorder } from '../recorder'

export default function TopBar() {
  const language = useLanguage()
  const { meetings, refetchMeetings, openSettings, openImport } = useApp()
  const navigate = useNavigate()
  const location = useLocation()
  const rec = useRecorder()
  const [asr, setAsr] = useState<ASRStatus | null>(null)
  const [asrBusy, setAsrBusy] = useState(false)
  const [asrErr, setAsrErr] = useState('')
  const [recElapsed, setRecElapsed] = useState(0)

  const refreshASR = useCallback(async (clearErr = false) => {
    try {
      const st = await api<ASRStatus>('/asr/status')
      setAsr(st)
      if (st.lastError) setAsrErr(st.lastError)
      else if (clearErr) setAsrErr('')
    } catch {
      // 忽略瞬时网络抖动，保持上次状态
    }
  }, [])

  useEffect(() => {
    refreshASR(true)
    const unsub = onWSMessage((msg) => {
      if (msg.type === 'asr-status' && msg.asr) {
        refreshASR(true)
      }
    })
    const saved = () => refreshASR(true)
    window.addEventListener("transcription-settings-saved", saved)
    const timer = window.setInterval(() => refreshASR(false), 30000)
    return () => {
      window.removeEventListener("transcription-settings-saved", saved)
      unsub()
      clearInterval(timer)
    }
  }, [refreshASR])

  // 全局录音胶囊实时计时，无论当前处于哪个页面都能准确看到已录时长。
  useEffect(() => {
    if (rec.state !== 'recording' && rec.state !== 'paused') {
      setRecElapsed(0)
      return
    }
    setRecElapsed(recorder.elapsedMs)
    const timer = window.setInterval(() => setRecElapsed(recorder.elapsedMs), 500)
    return () => clearInterval(timer)
  }, [rec.state])

  // 提示横幅 8 秒后自动消退，避免长期占位。
  useEffect(() => {
    if (!asrErr) return
    const t = window.setTimeout(() => setAsrErr(''), 8000)
    return () => clearTimeout(t)
  }, [asrErr])

  const toggleASR = async () => {
    if (!asr || asrBusy || asr.starting) return
    if (asr.running && rec.state !== 'idle') {
      setAsrErr(ui("当前有正在进行的实时录音，请先停止录音后再关闭转录引擎"))
      return
    }
    setAsrBusy(true)
    setAsrErr('')
    try {
      const next = await api<ASRStatus>(asr.running ? '/asr/stop' : '/asr/start', { method: 'POST' })
      setAsr(next)
      setAsrErr(next.lastError || '')
    } catch (e: unknown) {
      setAsrErr(e instanceof Error ? e.message : String(e))
      await refreshASR(false)
    } finally {
      setAsrBusy(false)
    }
  }

  const formatMem = (mb?: number) => {
    if (!mb || mb <= 0) return ''
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)}\u00A0GB` : `${mb}\u00A0MB`
  }

  const isHome = location.pathname === '/'
  const isHistory = location.pathname === '/history' || location.pathname.startsWith('/meeting/')
  const isMembers = location.pathname === '/members'
  const activeTab = isHome ? 'home' : isHistory ? 'history' : isMembers ? 'members' : 'home'

  const navRef = useRef<HTMLElement>(null)
  const homeBtnRef = useRef<HTMLButtonElement>(null)
  const historyBtnRef = useRef<HTMLButtonElement>(null)
  const membersBtnRef = useRef<HTMLButtonElement>(null)
  const [indicator, setIndicator] = useState<{ x: number; w: number; ready: boolean }>({ x: 0, w: 0, ready: false })

  useLayoutEffect(() => {
    const syncIndicator = () => {
      const target =
        activeTab === 'home'
          ? homeBtnRef.current
          : activeTab === 'history'
            ? historyBtnRef.current
            : membersBtnRef.current
      if (!target) return
      setIndicator({ x: target.offsetLeft, w: target.offsetWidth, ready: true })
    }
    syncIndicator()
    const navEl = navRef.current
    if (!navEl || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncIndicator)
    ro.observe(navEl)
    return () => ro.disconnect()
  }, [activeTab, meetings.length, rec.state, language])
  const isRecordingActive = rec.state !== 'idle'
  const bannerError = rec.captureWarning || asrErr || rec.error

  const todayLabel = useMemo(() => {
    const now = new Date()
    const wk = [ui("周日"), ui("周一"), ui("周二"), ui("周三"), ui("周四"), ui("周五"), ui("周六")][now.getDay()]
    return ui("{0}月{1}日 {2}", now.getMonth() + 1, now.getDate(), wk)
  }, [language])

  return (
    <header className="relative z-sticky flex h-[58px] shrink-0 items-center justify-between gap-2 px-3 lg:gap-4 lg:px-5">
      {/* 左侧品牌 + 日期微标 */}
      <button
        type="button"
        onClick={() => navigate('/')}
        aria-label={ui("返回 Meeting Room 主页")}
        className="flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-full py-1 pl-1 lg:pr-3 transition-colors hover:bg-surface/70"
      >
        <span
          className="flex h-7 w-7 items-center justify-center rounded-full bg-surface text-accent shadow-control"
          aria-hidden="true"
        >
          <AudioLines size={15} strokeWidth={1.75} />
        </span>
        <span className="hidden lg:inline font-display text-[15px] font-semibold tracking-[-0.02em] text-ink">Meeting Room</span>
        <span className="hidden text-xs text-muted min-[1120px]:inline">{todayLabel}</span>
      </button>

      {/* 居中 Ciel 浮动胶囊导航条（带丝绒滑动高亮药丸指示器） */}
      <nav ref={navRef} aria-label={ui("主导航")} className="mr-nav-dock">
        <span
          aria-hidden="true"
          className="mr-nav-indicator"
          style={{
            width: indicator.w,
            transform: `translateX(${indicator.x}px)`,
            opacity: indicator.ready ? 1 : 0,
          }}
        />
        <button
          ref={homeBtnRef}
          type="button"
          onClick={() => navigate('/')}
          aria-current={isHome ? 'page' : undefined}
          className={`mr-nav-item mr-nav-item-sliding min-w-[92px] justify-center ${isHome ? 'mr-nav-item-active' : ''}`}
        >
          <Mic size={13} strokeWidth={1.75} />
          {ui("工作台")} {isRecordingActive && !isHome && (
            <span className="h-1.5 w-1.5 rounded-full bg-danger pulse-dot" aria-label={ui("录音进行中")} />
          )}
        </button>
        <button
          ref={historyBtnRef}
          type="button"
          onClick={() => navigate('/history')}
          aria-current={isHistory ? 'page' : undefined}
          className={`mr-nav-item mr-nav-item-sliding min-w-[92px] justify-center ${isHistory ? 'mr-nav-item-active' : ''}`}
        >
          <History size={13} strokeWidth={1.75} />
          {ui("历史纪要")} {meetings.length > 0 && (
            <span className="mr-tabular text-[11px] opacity-75">{meetings.length}</span>
          )}
        </button>
        <button
          ref={membersBtnRef}
          type="button"
          onClick={() => navigate('/members')}
          aria-current={isMembers ? 'page' : undefined}
          className={`mr-nav-item mr-nav-item-sliding min-w-[92px] justify-center ${isMembers ? 'mr-nav-item-active' : ''}`}
        >
          <Users size={13} strokeWidth={1.75} />
          {ui("成员声纹")} </button>
      </nav>

      {/* 右侧：全局录音胶囊 + 按需 ASR 胶囊 + 圆形工具按钮 */}
      <div className="flex min-w-0 items-center gap-2 [&>.mr-icon-btn]:shrink-0">
        {isRecordingActive && (
          <div
            role="status"
            aria-label={ui("当前录音状态")}
            className="mr-chip-in flex h-[34px] items-center gap-1 rounded-full border border-danger-border bg-danger-soft pl-2.5 pr-1 text-xs font-medium text-danger shadow-control"
          >
            <button
              type="button"
              onClick={() => navigate('/')}
              title={rec.meetingTitle ? ui("返回正在录制的会议：{0}", rec.meetingTitle) : ui("返回实时录音画面")}
              className="flex items-center gap-1.5 pr-1 text-left transition-opacity hover:opacity-80"
            >
              {rec.state === 'starting' || rec.state === 'stopping' ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${
                    rec.state === 'paused' ? 'bg-warn' : 'bg-danger pulse-dot'
                  }`}
                />
              )}
              <span className="mr-tabular whitespace-nowrap">
                {rec.state === 'starting'
                  ? ui("启动录音…")
                  : rec.state === 'stopping'
                    ? ui("保存尾段…")
                    : rec.state === 'paused'
                      ? ui("已暂停 {0}", fmtTs(recElapsed))
                      : ui("录制中 {0}", fmtTs(recElapsed))}
              </span>
            </button>
            {rec.state !== 'stopping' && (
              <button
                type="button"
                onClick={() => recorder.stop()}
                title={ui("立即停止录音并释放麦克风")}
                aria-label={ui("立即停止录音")}
                className="flex h-6 w-6 items-center justify-center rounded-full bg-danger text-obsidian-ink transition-opacity hover:opacity-90"
              >
                <Square size={9} fill="currentColor" />
              </button>
            )}
          </div>
        )}

        {asr?.label && <span role="status" title={ui(asr.detail || "")} className="mr-chip min-w-0 truncate px-3 py-1 text-xs">{asr.label.split(' · ').map(part => ui(part)).join(' · ')}</span>}
        {asr?.managed && (
          <button
            type="button"
            role="status"
            onClick={toggleASR}
            disabled={asrBusy || asr.starting}
            title={
              asrErr
                ? ui("转录引擎提示：{0}", asrErr)
                : asr.running
                  ? ui("本地转录引擎运行中{0}，点击停止释放内存{1}", asr.rssMB ? `（${formatMem(asr.rssMB)}）` : '', asr.idleMinutes > 0 ? ui("；闲置 {0} 分钟自动释放", asr.idleMinutes) : '')
                  : ui("本地转录引擎待机（不占内存），点击提前启动，或开始录音时自动拉起")
            }
            className={`mr-tabular flex h-[34px] items-center gap-2 rounded-full border px-3 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] ${
              asrErr
                ? 'border-danger-border bg-danger-soft text-danger'
                : asr.starting || asrBusy
                  ? 'border-warn-border bg-warn-soft text-warn'
                  : asr.running
                    ? 'border-success-border bg-surface text-ink shadow-control'
                    : 'border-rule bg-surface text-ink-2 hover:border-accent-border hover:text-accent'
            }`}
          >
            {asr.starting || asrBusy ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full ${
                  asrErr ? 'bg-danger' : asr.running ? 'bg-success-dot' : 'bg-rule-strong'
                }`}
              />
            )}
            <span className="whitespace-nowrap">
              {asr.starting || asrBusy
                ? asr.running
                  ? ui("停止中…")
                  : ui("启动中…")
                : asr.running
                  ? ui("本机服务可达")
                  : ui("引擎待机")}
            </span>
            {asr.running && asr.rssMB ? (
              <span className="hidden whitespace-nowrap border-l border-rule pl-2 text-[11px] text-muted lg:inline">{formatMem(asr.rssMB)}</span>
            ) : null}
            {!asr.starting && !asrBusy && <Power size={12} className="opacity-65" />}
          </button>
        )}

        <button
          type="button"
          onClick={openImport}
          title={ui("导入音视频文件")}
          aria-label={ui("导入音视频文件")}
          className="mr-icon-btn"
        >
          <Upload size={15} strokeWidth={1.7} />
        </button>

        <button
          type="button"
          onClick={() => {
            if (isRecordingActive) {
              refetchMeetings()
              refreshASR(false)
            } else {
              window.location.reload()
            }
          }}
          title={isRecordingActive ? ui("刷新会议列表（录音中不重载页面）") : ui("刷新页面")}
          aria-label={ui("刷新")}
          className="mr-icon-btn"
        >
          <RefreshCw size={15} strokeWidth={1.7} className="mr-refresh-nudge" />
        </button>

        <button
          type="button"
          onClick={openSettings}
          title={ui("系统设置")}
          aria-label={ui("系统设置")}
          className="mr-icon-btn"
        >
          <Settings size={15} strokeWidth={1.7} className="mr-gear-nudge" />
        </button>
      </div>

      {/* 非阻塞顶栏状态提示条：让引擎拒绝关闭或录音断开原因一目了然，绝不静默吞错 */}
      {bannerError && (
        <div
          role="alert"
          className="mr-popover-in absolute right-5 top-[58px] z-popover flex max-w-md items-center gap-2 rounded-lg border border-danger-border bg-surface px-3.5 py-2 text-xs text-danger shadow-float"
        >
          <AlertCircle size={14} className="shrink-0" />
          <span className="leading-snug">{bannerError}</span>
          <button
            type="button"
            onClick={() => {
              setAsrErr('')
              recorder.clearError()
            }}
            aria-label={ui("关闭提示")}
            className="ml-1 shrink-0 rounded-full p-0.5 text-danger/70 hover:bg-danger-soft hover:text-danger"
          >
            <X size={12} />
          </button>
        </div>
      )}
    </header>
  )
}
