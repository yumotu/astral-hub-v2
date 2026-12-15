import { useEffect, useState } from 'react'
import { id, type TileCatalog, type TileId } from './localApi'

export type Tile = { id: TileId; width: number; height: number }
type Snapshot = { raw: string | null; tiles: Tile[]; warning: string }
type Draft = { base: string | null; tiles: Tile[] }
export function move<T>(items: T[], from: number, to: number) {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= items.length ||
    to >= items.length
  )
    return items
  const copy = items.slice()
  copy.splice(to, 0, ...copy.splice(from, 1))
  return copy
}

// This preference stays on this browser. The host's chat ID identifies both account and instance.
export function useTileLayout(
  catalog: TileCatalog,
  chat: string,
  mobile: boolean,
) {
  const device = mobile ? 'mobile' : 'desktop'
  const slot = 'workbench.tiles.' + chat + '.' + device
  const columns = catalog.columns[device]
  const initial = (key: TileId): Tile => ({
    id: key,
    width: Math.min(columns, catalog.modules[key].width),
    height: catalog.modules[key].height,
  })
  const defaults = () => catalog.defaults.map(initial)
  function firstVisit() {
    // Optional rehearsal link. Never overwrite an existing local arrangement.
    if (new URLSearchParams(location.search).get('layout') !== 'office')
      return defaults()
    const order = [
      'mail_inbox',
      'mail_unread',
      'calendar_today',
      'calendar_next',
    ]
    const ids = Object.keys(catalog.modules) as TileId[]
    const samples = order.flatMap((metric) =>
      ids.filter((k) => catalog.modules[k].extension?.metric === metric),
    )
    return [...samples.map(initial), ...defaults()]
  }
  function parse(raw: string | null): Tile[] | undefined {
    if (!raw) return
    try {
      const { version, tiles } = JSON.parse(raw)
      if (
        version !== catalog.version ||
        !Array.isArray(tiles) ||
        tiles.length > 6 + 12 * 6
      )
        return
      const seen = new Set()
      const clean: Tile[] = []
      for (const { id, width, height } of tiles) {
        // A removed installation has a unique namespace. Discard its references
        // without resetting the rest of the user's saved arrangement.
        if (
          typeof id === 'string' &&
          id.startsWith('app:') &&
          !Object.prototype.hasOwnProperty.call(catalog.modules, id)
        )
          continue
        if (
          typeof id !== 'string' ||
          !Object.prototype.hasOwnProperty.call(catalog.modules, id) ||
          seen.has(id) ||
          !Number.isInteger(width) ||
          width < 1 ||
          width > columns ||
          !catalog.heights.includes(height)
        )
          return
        clean.push({ id: id as TileId, width, height })
        seen.add(id)
      }
      return clean
    } catch {
      return
    }
  }
  function read(): Snapshot {
    try {
      const raw = localStorage.getItem(slot)
      if (raw === null) return { raw, tiles: firstVisit(), warning: '' }
      const valid = parse(raw)
      if (valid) return { raw, tiles: valid, warning: '' }
      const previous = parse(localStorage.getItem(slot + '.previous'))
      return {
        raw,
        tiles: previous ?? defaults(),
        warning: previous
          ? '布局记录异常，已显示上一次有效布局。'
          : '布局记录异常，已显示默认布局。',
      }
    } catch {
      return {
        raw: null,
        tiles: defaults(),
        warning: '本机存储不可用，正在使用默认布局。',
      }
    }
  }
  const [saved, setSaved] = useState(read)
  const [draft, edit] = useState<Draft>()
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  useEffect(() => {
    function sync() {
      setSaved(read())
    }
    function changed(e: StorageEvent) {
      if (e.key === slot || e.key === null) sync()
    }
    window.addEventListener('storage', changed)
    window.addEventListener('pageshow', sync)
    sync()
    return () => {
      window.removeEventListener('storage', changed)
      window.removeEventListener('pageshow', sync)
    }
  }, [slot, catalog.version, catalog.revision])
  function start() {
    report('')
    edit({ base: saved.raw, tiles: saved.tiles })
  }
  function change(tiles: Tile[]) {
    edit((current) => ({ base: current ? current.base : saved.raw, tiles }))
  }
  function cancel() {
    setSaved(read())
    edit(undefined)
    report('')
  }
  async function save() {
    if (!draft || busy) return
    wait(true)
    try {
      return await navigator.locks.request(slot, () => {
        if (localStorage.getItem(slot) !== draft.base) {
          setSaved(read())
          return
        }
        const raw = JSON.stringify({
          version: catalog.version,
          revision: id(),
          tiles: visible(draft.tiles),
        })
        const valid = parse(raw)
        if (!valid) throw new Error('layout')
        if (draft.base && parse(draft.base))
          localStorage.setItem(slot + '.previous', draft.base)
        localStorage.setItem(slot, raw)
        setSaved({ raw, tiles: valid, warning: '' })
        report('')
        edit(undefined)
        return true
      })
    } catch {
      report('布局未保存，请检查本机存储后重试，或取消编辑。')
    } finally {
      wait(false)
    }
  }
  const visible = (items: Tile[]) => items.filter((t) => catalog.modules[t.id])
  const stale = !!draft && draft.base !== saved.raw
  return {
    columns,
    initial,
    tiles: visible(draft?.tiles ?? saved.tiles),
    editing: !!draft,
    busy,
    stale,
    warning: stale
      ? '另一窗口已更新布局，请取消编辑后重新调整。'
      : error || saved.warning,
    start,
    save,
    cancel,
    change,
    reset: () => change(defaults()),
  }
}
