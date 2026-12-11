// 通用滑动胶囊指示器 Hook：用 ResizeObserver + 纯 translateX 驱动分段控制器/Tab 高亮丝滑滑行，
// 不对 width 做布局重排过渡，确保 60fps 合成层动画并兼容 prefers-reduced-motion。
import { useLayoutEffect, useRef, useState } from 'react'

export interface SlidingIndicatorStyle {
  x: number
  w: number
  ready: boolean
}

export function useSlidingIndicator(activeKey: string, layoutKey: string | number = '') {
  const containerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Record<string, HTMLElement | null>>({})
  const [state, setState] = useState<SlidingIndicatorStyle>({ x: 0, w: 0, ready: false })

  const registerItem = (key: string) => (el: HTMLElement | null) => {
    itemRefs.current[key] = el
  }

  useLayoutEffect(() => {
    const sync = () => {
      const target = itemRefs.current[activeKey]
      if (!target) return
      setState({ x: target.offsetLeft, w: target.offsetWidth, ready: true })
    }
    sync()
    const box = containerRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(box)
    return () => ro.disconnect()
  }, [activeKey, layoutKey])

  return { containerRef, registerItem, indicator: state }
}
