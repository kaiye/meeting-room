import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Meeting } from '../api'
import { ui } from '../i18n'

// The recorder outlives this page. Remounts must also wait for pending writes.
let pendingSaves = Promise.resolve()

// The setup form is only a draft. A recording can also start on another
// page, or resume a meeting whose participants and context have been edited.
export function useLiveMeeting(id: string, refetchMeetings: () => Promise<void>) {
  const [data, setData] = useState<Meeting | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((n) => n + 1), [])
  const confirmed = useRef<string[]>([])

  useEffect(() => {
    let cancelled = false
    setData(null)
    setError('')
    if (!id) return
    const load = async () => {
      await pendingSaves
      if (cancelled) return
      try {
        const result = await api<{ meeting: Meeting }>(`/meetings/${id}`)
        if (!cancelled) {
          confirmed.current = result.meeting.participants ?? []
          setData(result.meeting)
        }
      } catch {
        if (!cancelled) setError("无法加载会议信息")
      }
    }
    void load()
    return () => { cancelled = true }
  }, [id, revision])

  const meeting = data?.id === id ? data : null

  const toggle = (name: string) => {
    if (!meeting) return
    const names = meeting.participants ?? []
    const participants = names.includes(name) ? names.filter((n) => n !== name) : [...names, name]
    setData((m) => m && { ...m, participants })
    setError('')
    // PUT replaces the entire list. Serialize rapid changes so an older
    // request cannot finish last. Roll back to the last confirmed roster,
    // even if several consecutive saves fail.
    const save = async () => {
      try {
        await api(`/meetings/${id}/participants`, { method: 'PUT', body: JSON.stringify({ participants }) })
        confirmed.current = participants
        if (pendingSaves === pending) void refetchMeetings()
      } catch {
        if (pendingSaves !== pending) return
        const saved = confirmed.current
        setData((m) => m?.id === id ? { ...m, participants: saved } : m)
        setError("参会人保存失败，请重试")
      }
    }
    const pending = pendingSaves.then(save)
    pendingSaves = pending
  }

  const saveContext = (context: string) => {
    setData((m) => m?.id === id ? { ...m, context } : m)
    void refetchMeetings()
  }

  return { meeting, error: ui(error), reload, toggle, saveContext, waitForSaves: () => pendingSaves }
}
