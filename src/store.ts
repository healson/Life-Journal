import type { JournalEntry, Todo } from "./types"
import { emitChange } from "./lib/events"
import { isIdleExpired, resetLastActivity, startIdleTimer, stopIdleTimer } from "./lib/idle"
import { scheduleCalendarSync } from "./lib/calendarBridge"
import { toPlainText } from "./lib/utils"
import {
  apiCompleteTodo, apiCreateEntry, apiCreateTodo, apiDeleteEntry, apiDeleteTodo,
  apiGetEntry, apiListEntries, apiListTodos, apiLockEntry, apiLogin, apiMe, apiRegister,
  apiTogglePin, apiUnlockEntry, apiUpdateEntry, apiUpdateTodo, getToken, setToken,
} from "./api/client"

/** 待办变化后同步到手机日历（仅 APK 且开关开启时生效，内部已防抖） */
function syncCalendar() {
  scheduleCalendarSync(() => state.todos)
}

/** 草稿条目的固定 id 标记（不在 entries 数组中） */
export const DRAFT_ID = "__draft__"

/** selectEntry 的请求序号：快速连点多条省略正文的日记时，只采纳最后一次选择 */
let selectSeq = 0

interface State {
  isUnlocked: boolean
  currentUser: { username: string; isAdmin: boolean } | null
  selectedDate: string | null
  entries: JournalEntry[]
  todos: Todo[]
  selectedEntryId: string | null
  filterType: "all" | "daily" | "inspiration" | "behavior"
  searchQuery: string
  /** 锚点标签精确筛选（与 searchQuery 互斥） */
  tagFilter: string
  showConvertDrawer: boolean
  showAddTodo: boolean   // “办”按钮触发的全局“新建待办”标志
  aiChatOpen: boolean    // AI 搜索对话抽屉
  draft: JournalEntry | null
  booting: boolean       // 数据加载中
  ready: boolean         // 数据是否已加载完成（loadData 结束）
  /** 启动校验完成：有 token 时验证有效性期间保持 false，期间只显示启动页，绝不闪主界面 */
  bootChecked: boolean
  bootError: string | null
  sessionUnlockedIds: string[]  // 会话内已输入密码解锁的日记 id（刷新/登出后失效）
}

const state: State = {
  isUnlocked: !!getToken(),
  currentUser: null,
  selectedDate: null,
  entries: [],
  todos: [],
  selectedEntryId: null,
  filterType: "all",
  searchQuery: "",
  tagFilter: "",
  showConvertDrawer: false,
  showAddTodo: false,
  aiChatOpen: false,
  draft: null,
  booting: false,
  ready: false,
  bootChecked: !getToken(),
  bootError: null,
  sessionUnlockedIds: [],
}

function toClient(
  e: any,
): JournalEntry {
  return {
    id: e.id,
    title: e.title ?? "",
    content: e.content ?? "",
    plainText: e.plain_text ?? "",
    mood: e.mood as JournalEntry["mood"],
    tags: (e.tags ?? []).slice(),
    entryType: (e.entry_type ?? "daily") as JournalEntry["entryType"],
    isPinned: !!e.is_pinned,
    isLocked: !!e.is_locked,
    contentOmitted: !!e.content_omitted,
    date: e.date ?? undefined,
    createdAt: e.created_at,
    updatedAt: e.updated_at,
  }
}

function toTodo(t: any): Todo {
  return {
    id: t.id,
    title: t.title ?? "",
    description: t.description ?? undefined,
    priority: (t.priority ?? 2) as Todo["priority"],
    status: (t.status ?? "pending") as Todo["status"],
    dueDate: t.due_date ?? undefined,
    remindAt: t.remind_at ?? undefined,
    syncedToCalendar: !!t.synced_to_calendar,
    entryId: t.entry_id != null ? String(t.entry_id) : undefined,
    completedAt: t.completed_at ?? undefined,
    createdAt: t.created_at,
  }
}

export function entryPayload(e: Partial<JournalEntry>) {
  return {
    title: e.title,
    content: e.content,
    plain_text: e.plainText,
    mood: e.mood ?? null,
    tags: e.tags,
    entry_type: e.entryType,
    is_pinned: e.isPinned,
    date: e.date ?? null,
  }
}

function todoPayload(t: Partial<Todo>) {
  return {
    title: t.title,
    description: t.description ?? null,
    priority: t.priority,
    status: t.status,
    due_date: t.dueDate ?? null,
    remind_at: t.remindAt ?? null,
    entry_id: t.entryId != null ? Number(t.entryId) : null,
  }
}

function genId() {
  return "tmp_" + Math.random().toString(36).slice(2, 8)
}

async function loadData(fromUnlock = false) {
  state.booting = true
  state.bootError = null
  try {
    const [entries, todos] = await Promise.all([
      apiListEntries(),
      apiListTodos(),
    ])
    const remote = entries.map(toClient)
    // 保留本地未同步条目（createEntry 的 POST 尚未返回）：否则自动同步刷新会把刚创建的
    // 日记从列表冲掉，并把选中误判为「远端已删除」而清空右侧编辑区
    const remoteIds = new Set(remote.map((e) => e.id))
    const pendingLocal = state.entries.filter(
      (e) => e.id.startsWith("tmp_") && !remoteIds.has(e.id),
    )
    state.entries = [...pendingLocal, ...remote]
    state.todos = todos.map(toTodo)
    syncCalendar()
    // 后台刷新不打断编辑：仅首次加载（fromUnlock / 尚未选中）或当前条目被远端删除时才调整选中
    const sel = state.selectedEntryId
    if (fromUnlock) {
      state.selectedEntryId = state.entries[0]?.id ?? null
    } else if (!sel) {
      state.selectedEntryId = state.entries[0]?.id ?? null
    } else if (sel !== DRAFT_ID && !state.entries.some((e) => e.id === sel)) {
      // 选中的日记已在其他设备上删除
      state.selectedEntryId = null
    }
  } catch (err) {
    state.bootError = (err as Error).message
  } finally {
    state.booting = false
    state.ready = true
    emitChange()
  }
}

export const store = {
  get state() { return state },

  // ── 认证 / 多用户 ──
  async refreshMe() {
    try {
      const me = await apiMe()
      state.currentUser = { username: me.username, isAdmin: !!me.is_admin }
    } catch {
      state.currentUser = null
    }
  },

  async login(username: string, password: string): Promise<void> {
    const r = await apiLogin(username, password)
    setToken(r.access_token)
    state.isUnlocked = true
    // refreshMe 与数据加载无依赖，并行发出：串行时登录后要多等一个往返
    await Promise.all([this.refreshMe(), loadData(true)])
    resetLastActivity() // 登录前无活动监听，旧时间戳可能已超时，先重置避免被秒登出
    startIdleTimer(() => this.lock(), 10)
  },

  async register(username: string, password: string): Promise<void> {
    const r = await apiRegister(username, password)
    setToken(r.access_token)
    state.isUnlocked = true
    await Promise.all([this.refreshMe(), loadData(true)])
    resetLastActivity()
    startIdleTimer(() => this.lock(), 10)
  },

  /** 退出登录：清空 token、当前用户与本地数据 */
  lock() {
    stopIdleTimer()
    state.isUnlocked = false
    // 凡是落在登录页（闲置超时/手动退出/token 失效），启动校验都视为已结束。
    // 否则带 token 启动、被闲置超时锁到登录页后 bootChecked 恒为 false，
    // 再次登录成功会卡在启动页出不来。
    state.bootChecked = true
    state.currentUser = null
    state.entries = []
    state.todos = []
    state.draft = null
    state.selectedEntryId = null
    state.sessionUnlockedIds = []
    setToken(null)
  },

  /** 应用启动时若已有 token，校验后后台拉取数据；token 失效则自动登出回登录页 */
  async init() {
    if (!state.isUnlocked || !getToken()) {
      state.bootChecked = true
      emitChange()
      return
    }
    // refreshMe 内部吞掉所有错误：失败时 currentUser 为 null（token 失效 / 后端不可达）
    await this.refreshMe()
    // 校验完成才允许渲染主界面；无效则直接回登录页，保证登录时绝不先闪主界面
    state.bootChecked = true
    if (!state.currentUser) {
      this.lock()
      return
    }
    emitChange()
    await loadData()
    startIdleTimer(() => this.lock(), 10)
  },

  /** 重新从后端拉取当前用户数据（导入/清空后调用） */
  async refresh() {
    await loadData()
  },

  // ── 日历 ──
  selectDate(dateStr: string | null) {
    state.selectedDate = dateStr
    if (dateStr === null) {
      // 清空日期过滤时，一并取消由日历产生的草稿（回到不受日历影响的完整列表）
      this.cancelDraft()
    } else {
      // 点日历日期 = 独立按日期筛选：清除标签/关键词搜索，避免两者叠加
      state.searchQuery = ""
      state.tagFilter = ""
    }
  },

  // ── Entries ──
  /**
   * 选中日记。列表接口对超大正文省略了 content（contentOmitted），
   * 此时先按 id 取回全文再切换选中，避免编辑器拿到空正文而把数据覆盖掉。
   */
  async selectEntry(id: string | null) {
    if (!id) {
      state.selectedEntryId = null
      return
    }
    const target = state.entries.find((e) => e.id === id)
    if (target?.contentOmitted) {
      const seq = ++selectSeq
      try {
        const full = await apiGetEntry(id)
        // 期间用户可能已改选别的日记，丢弃过期结果
        if (seq !== selectSeq) return
        state.entries = state.entries.map((e) => (e.id === id ? { ...e, ...full, contentOmitted: false } : e))
      } catch {
        // 取全文失败（如已锁定）时不切换，保持当前编辑状态
        return
      }
    }
    state.selectedEntryId = id
  },

  createEntry(data: Partial<JournalEntry>): JournalEntry {
    const tmpId = genId()
    const now = new Date().toISOString()
    const n = new Date()
    const pad = (x: number) => String(x).padStart(2, "0")
    const entry: JournalEntry = {
      id: tmpId,
      title: data.title ?? "",
      content: data.content ?? "",
      plainText: data.plainText ?? toPlainText(data.content ?? ""),
      mood: data.mood,
      tags: data.tags ?? [],
      entryType: data.entryType ?? "daily",
      isPinned: false,
      isLocked: false,
      // 未显式指定日期时默认为本地当天：date 为 NULL 会被 AI/日历的日期过滤漏掉
      date: data.date ?? `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`,
      createdAt: now,
      updatedAt: now,
    }
    state.entries.unshift(entry)
    state.selectedEntryId = entry.id

    apiCreateEntry(entryPayload(entry)).then((server: any) => {
      const idx = state.entries.findIndex((e) => e.id === tmpId)
      if (idx >= 0) {
        const merged = { ...state.entries[idx], ...toClient(server) }
        state.entries = state.entries.map((e, i) => (i === idx ? merged : e))
        if (state.selectedEntryId === tmpId) state.selectedEntryId = merged.id
        emitChange()
      }
    }).catch(() => { /* 后端失败则保留本地（离线语义） */ })

    return entry
  },

  // ── 草稿（点击空日期进入，尚未成为正式日记）──
  startDraft(date: string) {
    const now = new Date().toISOString()
    state.draft = {
      id: DRAFT_ID, title: "", content: "", plainText: "",
      mood: undefined, tags: [], entryType: "daily", isPinned: false, isLocked: false,
      date, createdAt: now, updatedAt: now,
    }
    state.selectedEntryId = DRAFT_ID
  },

  updateDraft(patch: Partial<JournalEntry>) {
    if (!state.draft) return
    const updated = { ...state.draft, ...patch, updatedAt: new Date().toISOString() }
    // 仅在正文变化时重算：patch 不带 content（如只改标题）时不能清空已有摘要
    if (patch.content !== undefined) updated.plainText = toPlainText(patch.content)
    state.draft = updated
  },

  commitDraft() {
    if (!state.draft) return
    const d = state.draft
    state.draft = null
    if (d.content.trim() || d.title.trim()) {
      const entry = this.createEntry({
        date: d.date, title: d.title, content: d.content,
        mood: d.mood, tags: d.tags, entryType: d.entryType,
      })
      state.selectedEntryId = entry.id
    } else {
      state.selectedEntryId = null
    }
  },

  /** 取消当前草稿（空草稿安全丢弃；有内容的草稿会在编辑器失焦时先提交保存） */
  cancelDraft() {
    if (state.selectedEntryId !== DRAFT_ID) return
    state.draft = null
    state.selectedEntryId = null
  },

  updateEntry(id: string, patch: Partial<JournalEntry>) {
    const idx = state.entries.findIndex((e) => e.id === id)
    if (idx < 0) return
    const updated = { ...state.entries[idx], ...patch, updatedAt: new Date().toISOString() }
    // 仅在正文变化时重算：patch 不带 content（如只改标题/标签）时不能清空 plainText，
    // 否则落库为空会让 AI 检索到该日记却因摘要为空而误报"内容被锁定"
    if (patch.content !== undefined) updated.plainText = toPlainText(patch.content)
    state.entries = state.entries.map((e, i) => (i === idx ? updated : e))
    apiUpdateEntry(id, entryPayload(updated)).catch(() => {})
  },

  deleteEntry(id: string) {
    const idx = state.entries.findIndex((e) => e.id === id)
    if (idx >= 0) {
      state.entries.splice(idx, 1)
      state.entries = [...state.entries]
      if (state.selectedEntryId === id) {
        state.selectedEntryId = state.entries[0]?.id ?? null
      }
    }
    apiDeleteEntry(id).catch(() => {})
  },

  togglePin(id: string) {
    const entry = state.entries.find((e) => e.id === id)
    if (!entry) return
    const flipped = !entry.isPinned
    state.entries = state.entries.map((e) => (e.id === id ? { ...e, isPinned: flipped } : e))
    apiTogglePin(id).then((server: any) => {
      state.entries = state.entries.map((e) =>
        e.id === id ? { ...e, isPinned: !!server.is_pinned } : e)
      emitChange()
    }).catch(() => {})
  },

  // ── 单篇密码锁定 ──
  /** 设置密码并锁定：本地立即置锁、清空正文（防留在内存），成功后合并服务端响应 */
  lockEntry(id: string, password: string) {
    state.entries = state.entries.map((e) =>
      e.id === id ? { ...e, isLocked: true, content: "", plainText: "" } : e)
    state.sessionUnlockedIds = state.sessionUnlockedIds.filter((x) => x !== id)
    return apiLockEntry(id, password).then((server: any) => {
      state.entries = state.entries.map((e) => (e.id === id ? { ...e, ...toClient(server) } : e))
      emitChange()
    })
  },

  /** 输入密码解锁：removeLock=false 临时查看（记入会话）；removeLock=true 永久移除密码 */
  unlockEntry(id: string, password: string, removeLock = false) {
    return apiUnlockEntry(id, password, removeLock).then((server: any) => {
      const client = toClient(server)
      state.entries = state.entries.map((e) => (e.id === id ? { ...e, ...client } : e))
      state.sessionUnlockedIds = removeLock
        ? state.sessionUnlockedIds.filter((x) => x !== id)
        : [...state.sessionUnlockedIds.filter((x) => x !== id), id]
      emitChange()
    })
  },

  /** 重新隐藏内容（仅本地，密码保持不变） */
  relockEntry(id: string) {
    state.entries = state.entries.map((e) =>
      e.id === id ? { ...e, content: "", plainText: "" } : e)
    state.sessionUnlockedIds = state.sessionUnlockedIds.filter((x) => x !== id)
  },

  setFilter(type: State["filterType"]) { state.filterType = type },
  setSearch(q: string) { state.searchQuery = q; if (q.trim()) state.tagFilter = "" },
  /** 锚点标签云：仅按标签精确筛选，与关键词搜索互斥 */
  setTagFilter(tag: string) { state.tagFilter = tag; if (tag) state.searchQuery = "" },
  openConvertDrawer() { state.showConvertDrawer = true; emitChange() },
  closeConvertDrawer() { state.showConvertDrawer = false; emitChange() },
  openAddTodo() { state.showAddTodo = true; emitChange() },
  closeAddTodo() { state.showAddTodo = false; emitChange() },
  openAIChat() { state.aiChatOpen = true; emitChange() },
  closeAIChat() { state.aiChatOpen = false; emitChange() },

  // ── Todos ──
  addTodos(todos: Omit<Todo, "id" | "createdAt" | "syncedToCalendar">[]): Todo[] {
    const created: Todo[] = []
    for (const t of todos) {
      const tmpId = genId()
      const todo: Todo = {
        ...t, id: tmpId, createdAt: new Date().toISOString(), syncedToCalendar: false,
      }
      state.todos.unshift(todo)
      created.push(todo)
      syncCalendar()

      apiCreateTodo(todoPayload(todo)).then((server: any) => {
        const idx = state.todos.findIndex((x) => x.id === tmpId)
        if (idx >= 0) {
          const merged = { ...state.todos[idx], ...toTodo(server) }
          state.todos = state.todos.map((x, i) => (i === idx ? merged : x))
          emitChange()
          syncCalendar() // 临时 id 换服务器 id，重刷日历事件 UID
        }
      }).catch(() => {})
    }
    return created
  },

  updateTodo(id: string, patch: Partial<Todo>) {
    const idx = state.todos.findIndex((t) => t.id === id)
    if (idx < 0) return
    let updated = { ...state.todos[idx], ...patch }
    if (patch.status === "done") {
      updated.completedAt = updated.completedAt ?? new Date().toISOString()
    } else if (patch.status) {
      updated.completedAt = undefined
    }
    state.todos = state.todos.map((t, i) => (i === idx ? updated : t))
    syncCalendar()

    // 后端统一走 complete 端点处理 done/pending
    const p = todoPayload(patch)
    if (p.status === "done" || p.status === "pending") {
      apiCompleteTodo(id).then((server: any) => {
        state.todos = state.todos.map((t) => (t.id === id ? { ...t, ...toTodo(server) } : t))
        emitChange()
        syncCalendar()
      }).catch(() => {})
    } else {
      apiUpdateTodo(id, p).then(() => { emitChange(); syncCalendar() }).catch(() => {})
    }
  },

  deleteTodo(id: string) {
    const idx = state.todos.findIndex((t) => t.id === id)
    if (idx >= 0) {
      state.todos = state.todos.filter((t) => t.id !== id)
      syncCalendar()
    }
    apiDeleteTodo(id).catch(() => {})
  },
}

// 已解锁（历史会话）且有 token：
// - 闲置超时（超过 10 分钟无操作）→ 直接登出回登录页，启动即登录窗口，不闪主界面
// - 否则启动即校验 token 并后台加载数据
if (state.isUnlocked && getToken()) {
  if (isIdleExpired()) {
    store.lock()
  } else {
    void store.init()
  }
}