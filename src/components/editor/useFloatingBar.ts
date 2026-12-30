import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { Editor } from "@tiptap/react"

/** 工具栏底边与光标所在行顶部的距离（px）。默认约两行高，避免压住上面一行影响阅读。 */
const GAP_KEY = "lj_bar_gap"
const GAP_DEFAULT = 60
const GAP_MIN = 16
const GAP_MAX = 240

function readGap(): number {
  try {
    const v = Number(localStorage.getItem(GAP_KEY))
    if (Number.isFinite(v) && v >= GAP_MIN && v <= GAP_MAX) return v
  } catch {
    // 隐私模式等环境下 localStorage 不可用，回落到默认值
  }
  return GAP_DEFAULT
}

/**
 * 光标跟随的浮动工具栏状态：定位、显示/隐藏、「更多」面板开合。
 * scrollBoxRef 由调用方持有（大纲目录也依赖同一滚动容器）。
 */
export function useFloatingBar(
  editor: Editor | null,
  scrollBoxRef: RefObject<HTMLDivElement | null>,
  entryId: string,
) {
  const barRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [barShown, setBarShown] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  // barPos 同时记录编辑区列的实际边界，用于「更多」面板的水平对齐
  const [barPos, setBarPos] = useState<{
    left: number; top: number; barW: number; barH: number; colLeft: number; colWidth: number
  } | null>(null)
  /** 工具栏与光标行的垂直间距：可拖动调整并记住 */
  const gapRef = useRef<number>(readGap())

  const updateBarPos = useCallback(() => {
    if (!editor || !barRef.current) return
    const box = scrollBoxRef.current
    if (!box) return
    const b = box.getBoundingClientRect()
    const barW = barRef.current.offsetWidth
    const barH = barRef.current.offsetHeight
    // 用工具栏自身的视口坐标 → 固定定位：水平居中于光标，优先放在光标上方
    const coords = editor.view.coordsAtPos(editor.state.selection.head)
    let left = coords.left - barW / 2
    left = Math.min(Math.max(left, b.left + 8), Math.max(b.left + 8, b.right - barW - 8))
    let top = coords.top - barH - gapRef.current
    // 上方放不下时翻到光标下方
    if (top < b.top + 8) top = coords.bottom + 8
    setBarPos((prev) => {
      const same = prev &&
        Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 &&
        prev.barW === barW && prev.barH === barH &&
        Math.abs(prev.colLeft - b.left) < 0.5 && Math.abs(prev.colWidth - b.width) < 0.5
      return same ? prev : { left, top, barW, barH, colLeft: b.left, colWidth: b.width }
    })
  }, [editor, scrollBoxRef])

  // 光标移动 / 内容变化 / 窗口尺寸 / 编辑区滚动时重新定位
  useEffect(() => {
    if (!editor) return
    const on = () => {
      // 兜底：个别环境下 focus 事件不触发，光标一变化只要编辑器处于聚焦态就显示工具栏
      if (editor.isFocused) setBarShown(true)
      updateBarPos()
    }
    editor.on("selectionUpdate", on)
    editor.on("update", on)
    window.addEventListener("resize", on)
    const box = scrollBoxRef.current
    box?.addEventListener("scroll", on, { passive: true })
    return () => {
      editor.off("selectionUpdate", on)
      editor.off("update", on)
      window.removeEventListener("resize", on)
      box?.removeEventListener("scroll", on)
    }
  }, [editor, updateBarPos, scrollBoxRef])

  // 聚焦显示、失焦隐藏（工具栏自身 onMouseDown 已阻止默认行为，点按钮不会触发失焦）
  useEffect(() => {
    if (!editor) return
    const onFocus = () => setBarShown(true)
    const onBlur = () => {
      setBarShown(false)
      setMoreOpen(false)
    }
    editor.on("focus", onFocus)
    editor.on("blur", onBlur)
    return () => {
      editor.off("focus", onFocus)
      editor.off("blur", onBlur)
    }
  }, [editor])

  // 首次显示后（及切换日记后）测量并定位
  useLayoutEffect(() => {
    if (barShown) updateBarPos()
  }, [barShown, updateBarPos, entryId])

  // ── 拖动把手：上下调整工具栏与光标行的距离，松手后记住 ──
  const dragRef = useRef<{ startY: number; startGap: number } | null>(null)

  const onBarDragStart = useCallback((e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault()
    dragRef.current = { startY: e.clientY, startGap: gapRef.current }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [])

  const onBarDragMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const d = dragRef.current
      if (!d) return
      // 向下拖 → 间距变小（工具栏靠近文字）；向上拖 → 间距变大
      const next = Math.min(GAP_MAX, Math.max(GAP_MIN, d.startGap - (e.clientY - d.startY)))
      if (next === gapRef.current) return
      gapRef.current = next
      updateBarPos()
    },
    [updateBarPos],
  )

  const onBarDragEnd = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!dragRef.current) return
    dragRef.current = null
    try {
      localStorage.setItem(GAP_KEY, String(Math.round(gapRef.current)))
    } catch {
      // 存不下也不影响本次会话使用
    }
    e.currentTarget.releasePointerCapture?.(e.pointerId)
  }, [])

  // 点「更多」外部 / Esc 关闭完整面板
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (barRef.current?.contains(t) || panelRef.current?.contains(t)) return
      setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [moreOpen])

  return {
    barRef, panelRef, barShown, moreOpen, setMoreOpen, barPos, updateBarPos,
    onBarDragStart, onBarDragMove, onBarDragEnd,
  }
}
