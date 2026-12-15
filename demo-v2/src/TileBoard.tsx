import {
  useState,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  type CSSProperties,
  type PointerEvent,
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  GripVertical,
  LayoutGrid,
  MoveDiagonal2,
  Plus,
  Package,
  Mail,
  CalendarDays,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { AppLibrary, AppTile, appStatus, type AppControls } from './AppLibrary'
import type {
  State,
  TileCatalog,
  TileId,
  BuiltinId,
  Extension,
} from './localApi'
import { OfficeTile, officeSummary } from './OfficeTiles'
import { useTileLayout, move, type Tile } from './tileLayout'
import {
  icons,
  summary,
  TileContent,
  ModuleBoundary,
  type OpenTile,
} from './TileContent'

function tileIcon(ext: Extension | undefined, id: TileId) {
  if (!ext) return icons[id as BuiltinId]
  return ext.app === 'mail'
    ? Mail
    : ext.app === 'calendar'
      ? CalendarDays
      : Package
}
const sizes = ['紧凑', '标准', '加高']
const clamp = (n: number, max: number) => Math.max(1, Math.min(n, max))
type Drag = {
  pointer: number
  from: number
  to: number
  action: 'resize' | 'move'
  x: number
  y: number
  original: Tile[]
  step: number
}

export function TileBoard({
  data,
  catalog,
  mobile,
  visible,
  open,
  labels,
  appsCurrent,
  online,
  manage,
}: AppControls & {
  data: State
  catalog: TileCatalog
  mobile: boolean
  visible: boolean
  open: OpenTile
  labels: Record<string, string>
  appsCurrent: (app: string) => boolean
}) {
  const layout = useTileLayout(catalog, data.chat, mobile)
  const { tiles, change, editing, columns } = layout
  const model = useMemo(() => summary(data), [data])
  const [book, selectBook] = useState('work')
  const [selectedApp, selectApp] = useState('')
  const [library, show] = useState(false)
  const [position, insert] = useState(-1)
  const [folded, fold] = useState<TileId[]>([])
  const [notice, say] = useState('')
  const [drag, track] = useState<Drag>()
  const grid = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLDivElement>(null)
  const edgeScroll = useRef<number>()
  function stopScroll() {
    if (edgeScroll.current !== undefined)
      cancelAnimationFrame(edgeScroll.current)
    edgeScroll.current = undefined
  }
  useEffect(() => stopScroll, [])
  // A peer can uninstall a module mid-gesture, invalidating all later tile indices.
  useLayoutEffect(() => {
    if (drag && drag.original.some((tile, i) => tile.id !== tiles[i]?.id)) {
      stopScroll()
      track(undefined)
    }
  }, [drag, tiles])
  const longPress = useRef<number>()
  const restore = useRef<{ top: number; focus?: HTMLElement }>()
  const [preview, mark] = useState(false)
  const available = (Object.keys(catalog.modules) as TileId[]).filter(
    (id) =>
      catalog.modules[id].extension?.status !== 'disabled' &&
      !tiles.some((t) => t.id === id),
  )
  const limit = (n: number) =>
    clamp(
      n,
      Math.min(
        columns,
        Number(getComputedStyle(grid.current!).getPropertyValue('--columns')) ||
          1,
      ),
    )
  function stopPress() {
    window.clearTimeout(longPress.current)
  }
  useEffect(() => stopPress, [])
  useLayoutEffect(() => {
    if (visible && restore.current && pane.current) {
      pane.current.scrollTop = restore.current.top
      restore.current.focus?.focus({ preventScroll: true })
      restore.current = undefined
    }
  }, [visible])
  function visit(...args: Parameters<OpenTile>) {
    restore.current = {
      top: pane.current?.scrollTop ?? 0,
      focus: document.activeElement as HTMLElement,
    }
    open(...args)
  }
  function begin(withLibrary = false) {
    if (!editing) layout.start()
    show(withLibrary)
    insert(-1)
    say('')
    if (withLibrary) pane.current?.scrollTo(0, 0)
  }
  function inspect(app: string) {
    selectApp(app)
    begin(true)
  }
  function close() {
    show(false)
    mark(false)
    say('')
    stopScroll()
    track(undefined)
    layout.cancel()
  }
  function modify(next: Tile[], message = '') {
    change(next)
    say(message)
    mark(false)
  }
  function resize(i: number, patch: Partial<Omit<Tile, 'id'>>) {
    modify(tiles.map((tile, j) => (j === i ? { ...tile, ...patch } : tile)))
  }
  function reorder(from: number, to: number) {
    if (from === to) return
    const key = tiles[from].id
    modify(
      move(tiles, from, to),
      catalog.modules[key].name + ' 已移至第 ' + (to + 1) + ' 位',
    )
    requestAnimationFrame(() =>
      grid.current
        ?.querySelector<HTMLElement>('[data-tile="' + key + '"]')
        ?.scrollIntoView({ block: 'nearest' }),
    )
  }
  function add(id: TileId) {
    const list = tiles.slice()
    list.splice(
      position < 0 ? tiles.length : Math.min(position, tiles.length),
      0,
      layout.initial(id),
    )
    modify(list, '已添加' + catalog.modules[id].name)
    show(false)
    insert(-1)
    requestAnimationFrame(() =>
      grid.current
        ?.querySelector<HTMLElement>('[data-tile="' + id + '"]')
        ?.scrollIntoView({ block: 'nearest' }),
    )
  }
  function down(
    e: PointerEvent<HTMLButtonElement>,
    i: number,
    action: Drag['action'],
  ) {
    if (!e.isPrimary || e.button !== 0 || !grid.current || drag) return
    e.currentTarget.setPointerCapture(e.pointerId)
    track({
      pointer: e.pointerId,
      from: i,
      to: i,
      x: e.clientX,
      y: e.clientY,
      original: tiles,
      action,
      step: (grid.current.clientWidth + 16) / limit(columns),
    })
  }
  function motion(e: PointerEvent) {
    if (!drag || drag.pointer !== e.pointerId || !pane.current || !grid.current)
      return
    const { from, x, y, original, action } = drag
    if (action === 'resize') {
      const before = original[from]
      const width =
        limit(columns) > 1
          ? limit(before.width + Math.round((e.clientX - x) / drag.step))
          : before.width
      const height = clamp(
        before.height + Math.round((e.clientY - y) / 74),
        catalog.heights.length,
      )
      if (width !== tiles[from].width || height !== tiles[from].height)
        resize(from, { width, height })
      return
    }
    stopScroll()
    const px = e.clientX,
      py = e.clientY
    // Continue scrolling while a touch is held near the boundary of a long layout.
    function hover() {
      const area = pane.current
      if (!area) return
      const edge = area.getBoundingClientRect()
      const delta = py > edge.bottom - 38 ? 10 : py < edge.top + 38 ? -10 : 0
      const before = area.scrollTop
      area.scrollTop += delta
      const to = targetAt(px, py)
      track((current) =>
        current && current.to !== to ? { ...current, to } : current,
      )
      if (before !== area.scrollTop)
        edgeScroll.current = requestAnimationFrame(hover)
    }
    hover()
  }
  function targetAt(x: number, y: number) {
    const hovered = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>('[data-tile]')
    return hovered && grid.current?.contains(hovered)
      ? Number(hovered.dataset.order)
      : -1
  }
  function end(e: PointerEvent, cancel = false) {
    if (!drag || drag.pointer !== e.pointerId) return
    stopScroll()
    if (cancel) change(drag.original)
    else if (drag.action === 'move') {
      const to = targetAt(e.clientX, e.clientY)
      if (to >= 0) reorder(drag.from, to)
    }
    track(undefined)
  }
  return (
    <div hidden={!visible} className="tile-shell column">
      <div className="tile-toolbar">
        {editing ? (
          <>
            <div className="tb-group">
              <button
                className="tb-secondary"
                aria-expanded={library}
                onClick={() => begin(!library)}
              >
                <Plus />
                添加模块
              </button>
              <button
                className="reset-tiles"
                onClick={() => {
                  layout.reset()
                  mark(true)
                  show(false)
                  say('')
                  pane.current?.scrollTo(0, 0)
                }}
              >
                <RotateCcw />
                恢复默认
              </button>
            </div>
            <div className="tb-group">
              <button disabled={layout.busy} onClick={close}>
                取消
              </button>
              <button
                className="primary"
                disabled={layout.busy || layout.stale || !!drag}
                onClick={async () => {
                  show(false)
                  if (await layout.save()) {
                    if (preview) fold([])
                    else
                      fold((current) =>
                        current.filter((k) => tiles.some((t) => t.id === k)),
                      )
                    mark(false)
                  }
                }}
              >
                <Check />
                保存布局
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="tile-totals">
              <span />
              {model.active.length} 项进行中 <i /> {model.approvals.length}{' '}
              项待审批
            </div>
            <div className="tb-group">
              <button className="tb-secondary" onClick={() => begin(true)}>
                <Plus />
                添加模块
              </button>
              <button className="primary" onClick={() => begin()}>
                <SlidersHorizontal />
                编辑布局
              </button>
            </div>
          </>
        )}
      </div>
      {layout.warning && (
        <div className="tile-warning" role="alert">
          {layout.warning}
        </div>
      )}
      <div className="scroll tile-canvas" ref={pane}>
        {editing && (
          <div className="edit-tip" role="status">
            {preview
              ? '默认布局预览，保存后生效。'
              : notice ||
                (mobile
                  ? '拖动手柄调整顺序，或用箭头移动。'
                  : '拖动手柄排序，拖动右下角调整尺寸。')}{' '}
            <span>仅影响本机{mobile ? '手机' : '桌面'}布局</span>
          </div>
        )}
        {editing && library && (
          <section className="tile-library" aria-label="模块库">
            <div className="between">
              <h3>
                <LayoutGrid />
                模块库
              </h3>
              {available.length > 0 && (
                <label>
                  放到{' '}
                  <select
                    aria-label="添加位置"
                    value={position}
                    onChange={(e) => insert(Number(e.target.value))}
                  >
                    <option value={-1}>末尾</option>
                    {tiles.map(({ id }, i) => (
                      <option key={id} value={i}>
                        {catalog.modules[id].name}之前
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button aria-label="关闭模块库" onClick={() => show(false)}>
                <X />
              </button>
            </div>
            {catalog.apps && (
              <AppLibrary
                catalog={catalog}
                chat={data.chat}
                online={online}
                manage={manage}
                selected={selectedApp}
                select={selectApp}
              />
            )}
            {!available.length ? (
              <p>可用模块已全部添加。</p>
            ) : (
              <div className="module-options">
                {available.map((id) => {
                  const m = catalog.modules[id],
                    Icon = tileIcon(m.extension, id)
                  return (
                    <button
                      key={id}
                      aria-label={'添加' + m.name}
                      onClick={() => add(id)}
                    >
                      <Icon />
                      <span>
                        {m.name}
                        <small>
                          {m.extension && m.extension.name + ' · '}
                          {layout.initial(id).width} 列 · {sizes[m.height - 1]}
                        </small>
                      </span>
                      <Plus />
                    </button>
                  )
                })}
              </div>
            )}
          </section>
        )}
        {!tiles.length && (
          <div className="tile-zero">
            <LayoutGrid />
            <h2>工作台还没有磁贴</h2>
            <p>添加常用模块，或恢复默认布局。已有任务仍可查看。</p>
            <button className="tb-secondary" onClick={() => begin(true)}>
              打开模块库
            </button>
            {!editing && (
              <button
                onClick={() => {
                  begin()
                  layout.reset()
                  mark(true)
                }}
              >
                恢复默认
              </button>
            )}
            <button onClick={() => visit('tasks')}>
              全部任务 <ArrowUpRight />
            </button>
          </div>
        )}
        <div
          className="tile-grid"
          ref={grid}
          onPointerMove={motion}
          onPointerUp={(e) => end(e)}
          onPointerCancel={(e) => end(e, true)}
        >
          {tiles.map(({ id, width, height }, i) => {
            const { name, extension } = catalog.modules[id]
            const builtin = id as BuiltinId
            const Icon = tileIcon(extension, id)
            const availableNow =
              online && !!extension && appsCurrent(extension.app)
            const count = extension
              ? availableNow && extension.office
                ? officeSummary(extension, book, data.now)
                : appStatus(extension, availableNow)
              : model.counts[builtin]
            const collapsed = !editing && folded.includes(id)
            const target =
              id === 'projects'
                ? 'projects'
                : id === 'usage'
                  ? 'usage'
                  : id === 'shares'
                    ? 'shares'
                    : 'tasks'
            const active =
              drag?.action === 'move' && drag.to === i && drag.from !== i
            return (
              <section
                className={
                  'work-tile' +
                  (editing ? ' editing' : '') +
                  (collapsed ? ' collapsed' : '') +
                  (active ? ' drop-here' : '')
                }
                key={id}
                data-tile={id}
                data-order={i}
                data-height={height}
                aria-label={name}
                style={
                  { '--width': width, '--height': height } as CSSProperties
                }
              >
                <div className="tile-head">
                  {editing && (
                    <button
                      className="tile-handle"
                      aria-label={'拖动' + name}
                      onPointerDown={(e) => down(e, i, 'move')}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowUp' || e.key === 'ArrowDown')
                          e.preventDefault()
                        if (e.key === 'ArrowUp' && i > 0) reorder(i, i - 1)
                        if (e.key === 'ArrowDown' && i < tiles.length - 1)
                          reorder(i, i + 1)
                      }}
                    >
                      <GripVertical />
                    </button>
                  )}
                  <h3
                    onPointerDown={(e) => {
                      if (mobile && !editing && e.isPrimary) {
                        stopPress()
                        longPress.current = window.setTimeout(
                          () => begin(),
                          500,
                        )
                      }
                    }}
                    onPointerUp={stopPress}
                    onPointerCancel={stopPress}
                    onPointerLeave={stopPress}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    <span className="tile-icon">
                      <Icon />
                    </span>
                    {name}
                  </h3>
                  {!editing ? (
                    <>
                      <button
                        className="fold-tile"
                        aria-label={(collapsed ? '展开' : '收起') + name}
                        aria-expanded={!collapsed}
                        onClick={() =>
                          fold(
                            collapsed
                              ? folded.filter((k) => k !== id)
                              : [...folded, id],
                          )
                        }
                      >
                        {collapsed ? <ChevronDown /> : <ChevronUp />}
                      </button>
                      <button
                        disabled={id === 'usage' && !data.routing}
                        aria-label={(extension ? '管理模块' : '打开') + name}
                        onClick={() =>
                          extension
                            ? inspect(extension.app)
                            : visit(
                                target,
                                id === 'approvals'
                                  ? model.approvals[0]?.task_id
                                  : id === 'results'
                                    ? model.results[0]?.task_id
                                    : undefined,
                              )
                        }
                      >
                        <ArrowUpRight />
                      </button>
                    </>
                  ) : (
                    <button
                      aria-label={'移除' + name}
                      onClick={() => {
                        modify(
                          tiles.filter((t) => t.id !== id),
                          '已移除' + name + '，保存后生效。',
                        )
                        insert(-1)
                      }}
                    >
                      <X />
                    </button>
                  )}
                </div>
                {collapsed ? (
                  <div className="tile-folded">{count}</div>
                ) : (
                  <>
                    <div
                      className="tile-body"
                      ref={(el) => {
                        if (el) el.inert = editing
                      }}
                    >
                      {editing && height === 1 ? (
                        <div className="tile-preview">{count}</div>
                      ) : (
                        <ModuleBoundary>
                          {extension ? (
                            availableNow && extension.office ? (
                              <OfficeTile
                                tile={extension}
                                chat={data.chat}
                                revision={catalog.revision!}
                                book={book}
                                selectBook={selectBook}
                                manage={manage}
                                inspect={() => inspect(extension.app)}
                                now={data.now}
                              />
                            ) : (
                              <AppTile
                                tile={extension}
                                online={availableNow}
                                inspect={() => inspect(extension.app)}
                              />
                            )
                          ) : (
                            <TileContent
                              kind={builtin}
                              data={data}
                              model={model}
                              open={visit}
                              labels={labels}
                            />
                          )}
                        </ModuleBoundary>
                      )}
                    </div>
                    {editing && (
                      <div className="tile-adjust">
                        <button
                          aria-label={'上移' + name}
                          disabled={!i}
                          onClick={() => reorder(i, i - 1)}
                        >
                          <ArrowUp />
                        </button>
                        <button
                          aria-label={'下移' + name}
                          disabled={i === tiles.length - 1}
                          onClick={() => reorder(i, i + 1)}
                        >
                          <ArrowDown />
                        </button>
                        {!mobile && (
                          <select
                            aria-label={name + '宽度'}
                            value={width}
                            onChange={(e) =>
                              resize(i, { width: Number(e.target.value) })
                            }
                          >
                            {Array.from({ length: columns }, (_, n) => (
                              <option key={n} value={n + 1}>
                                {n + 1} 列
                              </option>
                            ))}
                          </select>
                        )}
                        <select
                          aria-label={name + '高度'}
                          value={height}
                          onChange={(e) =>
                            resize(i, { height: Number(e.target.value) })
                          }
                        >
                          {catalog.heights.map((n) => (
                            <option key={n} value={n}>
                              {sizes[n - 1]}
                            </option>
                          ))}
                        </select>
                        {!mobile && (
                          <button
                            className="tile-size"
                            aria-label={'拖动调整' + name + '尺寸'}
                            onPointerDown={(e) => down(e, i, 'resize')}
                          >
                            <MoveDiagonal2 />
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
                {active && <div className="tile-target">移至第 {i + 1} 位</div>}
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
