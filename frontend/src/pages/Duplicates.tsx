import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api, formatBytes, formatDate, type CleanChoices, type Drive, type DupAction, type DupFilter, type DupMember, type DupSet,
  type DupSummary, type ImageItem, type Person, type SimilarGroup,
} from '../api'
import { Icon } from '../components/Icon'
import { Viewer } from '../components/Viewer'
import { useJob } from '../hooks/job'

const PAGE = 50

/** Mirrors the server's plan_set, so choices show instantly; the server re-checks everything when cleaning. */
function actionsFor(set: DupSet, c: CleanChoices): Map<number, DupAction> {
  if (c.remove_all_sets?.includes(set.hash)) return new Map(set.members.map((m) => [m.id, m.online ? 'trash' : 'offline']))
  const keeperId = c.keepers[set.hash] ?? set.keeper_id
  const keeper = set.members.find((m) => m.id === keeperId) ?? set.members[0]
  const out = new Map<number, DupAction>()
  for (const m of set.members) {
    let a: DupAction
    if (m.id === keeper.id) a = 'keep'
    else if (c.keep_ids.includes(m.id)) a = 'keep_also'
    else if (m.volume_id !== keeper.volume_id) a = c.include_ids.includes(m.id) && m.online ? 'trash' : 'other_drive'
    else if (!m.online) a = 'offline'
    else a = 'trash'
    out.set(m.id, a)
  }
  return out
}

const toItem = (m: DupMember): ImageItem => ({
  id: m.id, path: m.path, folder: m.folder, filename: m.filename, ext: m.filename.slice(m.filename.lastIndexOf('.')).toLowerCase(),
  size: m.size, width: null, height: null, taken_at: m.taken_at, date_source: null, thumb: m.thumb, error: null, missing: 0,
  category: null, face_count: 0, camera_model: null, volume_id: m.volume_id, offline: m.online ? 0 : 1, drive: m.drive,
})

export function Duplicates() {
  const [tab, setTab] = useState<'exact' | 'similar'>('exact')
  return (
    <div className="page dupes-page">
      <header className="page-head">
        <h1>Duplicates</h1>
        <div className="seg" role="tablist">
          <button role="tab" aria-selected={tab === 'exact'} className={tab === 'exact' ? 'on' : ''} onClick={() => setTab('exact')}>Exact copies</button>
          <button role="tab" aria-selected={tab === 'similar'} className={tab === 'similar' ? 'on' : ''} onClick={() => setTab('similar')}>Similar photos</button>
        </div>
      </header>
      {tab === 'exact' ? <ExactCopies /> : <SimilarPhotos />}
    </div>
  )
}

// ---- exact copies -----------------------------------------------------------------------------------

type Selection = { all: false; hashes: Set<string> } | { all: true; except: Set<string> }
const NONE: Selection = { all: false, hashes: new Set() }

const isSelected = (sel: Selection, h: string) => (sel.all ? !sel.except.has(h) : sel.hashes.has(h))

function ExactCopies() {
  const { version, job, refreshJob } = useJob()
  const [summary, setSummary] = useState<DupSummary | null>(null)
  const [sets, setSets] = useState<DupSet[]>([])
  const [choices, setChoices] = useState<CleanChoices>({ keep_folder: null, keepers: {}, skip_sets: [], keep_ids: [], include_ids: [], remove_all_sets: [] })
  const [filter, setFilter] = useState<DupFilter>({ sort: 'space' })
  const [selection, setSelection] = useState<Selection>(NONE)
  const [preview, setPreview] = useState<{ selected: number; reclaimable_bytes: number } | null>(null)
  const [confirm, setConfirm] = useState<{ only?: string; removeAll?: boolean } | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [viewer, setViewer] = useState<{ items: ImageItem[]; index: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const loading = useRef(false)
  const running = job?.state === 'running'
  const lastCleanup = job && job.task === 'cleaning' && job.state !== 'running' ? job : null

  // The request for the current selection: "every set matching the filter except…" or "just these sets".
  const request = useCallback((only?: string, removeAll = false): CleanChoices => {
    const base = { ...choices, ...filter, remove_all: removeAll }
    if (only) return { ...base, only_sets: [only] }
    return selection.all
      ? { ...base, skip_sets: [...(choices.skip_sets ?? []), ...selection.except] }
      : { ...base, only_sets: [...selection.hashes] }
  }, [choices, filter, selection])

  const filterKey = JSON.stringify(filter)
  useEffect(() => {
    api.dupSummary(choices.keep_folder, filter).then(setSummary)
    api.dupSets(0, PAGE, choices.keep_folder, filter).then(setSets)
  }, [choices.keep_folder, filterKey, version])  // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = useCallback(async () => {
    if (loading.current || !summary || sets.length >= summary.sets) return
    loading.current = true
    const more = await api.dupSets(sets.length, PAGE, choices.keep_folder, filter).finally(() => { loading.current = false })
    setSets((s) => [...s, ...more.filter((m) => !s.some((x) => x.hash === m.hash))])
  }, [sets.length, summary, choices.keep_folder, filter])

  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const obs = new IntersectionObserver(([e]) => e.isIntersecting && loadMore(), { rootMargin: '800px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [loadMore])

  useEffect(() => {
    const t = setTimeout(() => api.dupPreview(request()).then(setPreview).catch(() => {}), 250)
    return () => clearTimeout(t)
  }, [request, version])

  const toggleCopy = (key: 'keep_ids' | 'include_ids', id: number) =>
    setChoices((c) => ({ ...c, [key]: c[key].includes(id) ? c[key].filter((x) => x !== id) : [...c[key], id] }))
  const setKeeper = (hash: string, id: number) =>
    setChoices((c) => ({ ...c, keepers: { ...c.keepers, [hash]: id }, keep_ids: c.keep_ids.filter((x) => x !== id) }))
  const select = (hash: string, on: boolean) => setSelection((s) => {
    const set = new Set(s.all ? s.except : s.hashes)
    if (s.all ? !on : on) set.add(hash)
    else set.delete(hash)
    return s.all ? { all: true, except: set } : { all: false, hashes: set }
  })
  const selectedCount = summary ? (selection.all ? summary.sets - selection.except.size : selection.hashes.size) : 0

  const toggleRemoveAll = (hash: string) => setChoices((c) => {
    const list = c.remove_all_sets ?? []
    return { ...c, remove_all_sets: list.includes(hash) ? list.filter((h) => h !== hash) : [...list, hash] }
  })

  const clean = async (only?: string, removeAll = false) => {
    setConfirm(null)
    setError(null)
    try {
      await api.dupClean(request(only, removeAll))
      if (!only) setSelection(NONE)
      refreshJob()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  if (!summary) return <p className="muted">Loading…</p>
  const filtered = Object.entries(filter).some(([k, v]) => k !== 'sort' && v)
  if (!summary.sets && !filtered) {
    return <div className="empty"><Icon name="check" size={32} /><p>No duplicate files. Every picture is stored once.</p></div>
  }

  return (
    <>
      <section className="dupe-summary card">
        <div className="savings">
          <div>
            <span className="muted small">{filtered ? 'For these filters, you can save up to' : 'In total, you can save up to'}</span>
            <strong className="savings-total">{formatBytes(summary.total_extra_bytes)}</strong>
            <span className="muted small">by keeping one copy of each of {plural(summary.sets, 'picture')}{' '}
              ({plural(summary.copies, 'extra copy', 'extra copies')})</span>
          </div>
          <ul className="savings-parts">
            <li><strong>{formatBytes(summary.reclaimable_bytes)}</strong><span>can be freed now</span></li>
            {summary.offline > 0 && (
              <li><strong>{formatBytes(summary.offline_bytes)}</strong><span>when {summary.offline_drives.join(', ') || 'a drive'} is connected</span></li>
            )}
            {summary.other_drive > 0 && (
              <li><strong>{formatBytes(summary.other_drive_bytes)}</strong><span>in backups on other drives (you decide)</span></li>
            )}
          </ul>
        </div>
        <label className="keep-rule">
          <span>Suggest keeping copies in</span>
          <select value={choices.keep_folder ?? ''} aria-label="Preferred folder"
            onChange={(e) => setChoices({ keep_folder: e.target.value || null, keepers: {}, skip_sets: [], keep_ids: [], include_ids: [] })}>
            <option value="">Automatic (the original-looking copy)</option>
            {summary.folders.map((f) => <option key={f.folder} value={f.folder}>{f.folder} ({f.count})</option>)}
          </select>
        </label>
        <ul className="dupe-notes small">
          <li><Icon name="check" size={14} /> Copies are checked byte for byte against the one you keep, then moved to the
            {isWindows ? ' Recycle Bin' : ' Trash'}, so you can restore them. Names and tags move to the copy you keep.</li>
          {summary.other_drive > 0 && (
            <li><Icon name="drive" size={14} /> {summary.other_drive.toLocaleString()} copies are on a different drive from the one
              kept. They're usually backups, so they stay unless you tick them.</li>
          )}
          {summary.offline > 0 && (
            <li><Icon name="info" size={14} /> {summary.offline.toLocaleString()} copies are on {summary.offline_drives.join(', ') || 'a drive'},
              which isn't connected. Connect it to clean those too.</li>
          )}
        </ul>
      </section>

      <DupFilters filter={filter} folders={summary.folders}
        onChange={(f) => { setFilter(f); setSelection(NONE) /* a new filter starts a new selection */ }} />

      {lastCleanup && <CleanupResult job={lastCleanup} />}
      {error && <p className="error">{error}</p>}
      {!summary.sets && <p className="empty muted">No duplicates match these filters.</p>}

      <div className="dupe-toolbar">
        <label className="check">
          <input type="checkbox" checked={selection.all && selection.except.size === 0}
            ref={(el) => { if (el) el.indeterminate = selectedCount > 0 && !(selection.all && selection.except.size === 0) }}
            onChange={(e) => setSelection(e.target.checked ? { all: true, except: new Set() } : NONE)} />
          Select all {summary.sets.toLocaleString()}{filtered ? ' matching' : ''}
        </label>
        <span className="muted small">or tick pictures one by one</span>
        <button className="push" onClick={() => setReviewing(true)}><Icon name="left" className="mirror" /> Review one by one</button>
      </div>

      <ul className="dupe-sets">
        {sets.map((s) => (
          <SetCard key={s.hash} set={s} choices={choices} selected={isSelected(selection, s.hash)} busy={running}
            onSelect={(on) => select(s.hash, on)} onKeep={(id) => setKeeper(s.hash, id)} onToggle={toggleCopy}
            onRemoveAll={() => toggleRemoveAll(s.hash)} onClean={() => setConfirm({ only: s.hash })}
            onView={(i) => setViewer({ items: s.members.map(toItem), index: i })} />
        ))}
      </ul>
      <div ref={sentinel} className="sentinel" />

      <footer className="dupe-footer">
        <span>
          {selectedCount
            ? <><strong>{selectedCount.toLocaleString()}</strong> {selectedCount === 1 ? 'picture' : 'pictures'} selected · {preview?.selected.toLocaleString() ?? '…'} copies · {formatBytes(preview?.reclaimable_bytes ?? 0)}</>
            : <span className="muted">Select pictures to clean several at once</span>}
        </span>
        <div className="btn-row">
          <button className="danger-link" disabled={running || !selectedCount} onClick={() => setConfirm({ removeAll: true })}
            title="Keep no copy of the selected pictures">
            Remove every copy…
          </button>
          <button className="primary" disabled={running || !selectedCount || !preview?.selected} onClick={() => setConfirm({})}>
            <Icon name="trash" /> Move {preview?.selected ? preview.selected.toLocaleString() : ''} copies to Trash
          </button>
        </div>
      </footer>

      {confirm && (
        <ConfirmCleanup only={confirm.only} request={request(confirm.only, confirm.removeAll)}
          onCancel={() => setConfirm(null)} onConfirm={() => clean(confirm.only, confirm.removeAll)} />
      )}
      {reviewing && (
        <ReviewOneByOne sets={sets} total={summary.sets} loadMore={loadMore} choices={choices}
          isSelected={(h) => isSelected(selection, h)} onDecide={(h, on) => select(h, on)}
          onKeep={setKeeper} onToggle={toggleCopy} onClose={() => setReviewing(false)} />
      )}
      {viewer && (
        <Viewer items={viewer.items} total={viewer.items.length} index={viewer.index} loadMore={() => {}}
          onIndex={(i) => setViewer((v) => v && { ...v, index: i })} onClose={() => setViewer(null)} />
      )}
    </>
  )
}

const isWindows = navigator.platform.toLowerCase().includes('win')
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

const ACTION_LABEL: Record<DupAction, string> = {
  keep: 'Keep', keep_also: 'Keep too', trash: 'Move to Trash', other_drive: 'Backup on another drive', offline: 'Drive not connected',
}

function SetCard({ set, choices, selected, busy, onSelect, onKeep, onToggle, onRemoveAll, onClean, onView }: {
  set: DupSet; choices: CleanChoices; selected: boolean; busy: boolean
  onSelect: (on: boolean) => void; onKeep: (id: number) => void; onToggle: (k: 'keep_ids' | 'include_ids', id: number) => void
  onRemoveAll: () => void; onClean: () => void; onView: (index: number) => void
}) {
  const actions = actionsFor(set, choices)
  const removeAll = !!choices.remove_all_sets?.includes(set.hash)
  const trashing = set.members.filter((m) => actions.get(m.id) === 'trash').length
  const first = set.members[0]
  return (
    <li className={`dupe-set card ${selected ? 'selected' : ''} ${removeAll ? 'remove-all' : ''}`}>
      <div className="dupe-head">
        <label className="check">
          <input type="checkbox" checked={selected} onChange={(e) => onSelect(e.target.checked)} aria-label={`Select ${first.filename}`} />
          <strong className="ellipsis">{first.filename}</strong>
        </label>
        <span className="muted small">{set.members.length} identical copies · {formatBytes(set.size)} each</span>
        <label className="check small push danger-check" title="Keep no copy of this picture">
          <input type="checkbox" checked={removeAll} onChange={onRemoveAll} /> Keep none
        </label>
        <button disabled={busy || !trashing} onClick={onClean}
          title={trashing ? 'Move the copies marked below to the Trash now' : 'Nothing marked to move'}>
          <Icon name="trash" size={15} /> {removeAll ? `Remove all ${trashing}` : `Clean this one${trashing ? ` (${trashing})` : ''}`}
        </button>
      </div>
      <ul className="copy-cards">
        {set.members.map((m, i) => (
          <CopyCard key={m.id} m={m} n={i + 1} action={actions.get(m.id)!} onView={() => onView(i)} locked={removeAll}
            onKeep={() => { if (removeAll) onRemoveAll(); onKeep(m.id) }} onToggle={onToggle}
            included={choices.include_ids.includes(m.id)} />
        ))}
      </ul>
    </li>
  )
}

function CopyCard({ m, n, action, included, locked = false, onKeep, onToggle, onView }: {
  m: DupMember; n: number; action: DupAction; included: boolean; locked?: boolean
  onKeep: () => void; onToggle: (k: 'keep_ids' | 'include_ids', id: number) => void; onView: () => void
}) {
  const canTrash = action === 'trash' || action === 'keep_also' || (action === 'other_drive' && !!m.online)
  return (
    <li className={`copy-card ${action}`}>
      <button className="copy-thumb" onClick={onView} aria-label={`View ${m.path}`}>
        {m.thumb ? <img src={api.thumbUrl(m.id)} alt="" loading="lazy" /> : <Icon name="photo" />}
        <span className="copy-n">{n}</span>
        <span className={`copy-badge ${action}`}>{ACTION_LABEL[action]}</span>
      </button>
      <div className="copy-info">
        <strong className="ellipsis" title={m.filename}>{m.filename}</strong>
        <span className="path small" title={m.folder}><bdi>{m.folder}</bdi></span>
        <span className="small muted">
          {formatBytes(m.size)}{m.width && m.height ? ` · ${m.width}×${m.height}` : ''} · modified {formatDate(new Date(m.mtime * 1000).toISOString(), false)}
          {m.drive ? ` · ${m.drive}` : ''}
        </span>
      </div>
      <div className="copy-actions">
        {action === 'keep'
          ? <span className="keep-tag"><Icon name="check" size={14} /> Keeping this one</span>
          : <button onClick={onKeep} disabled={!m.online}>Keep this one</button>}
        {action !== 'keep' && action !== 'offline' && (
          <label className="check small">
            <input type="checkbox" checked={action === 'trash'} disabled={!canTrash || locked}
              onChange={() => onToggle(action === 'other_drive' || included ? 'include_ids' : 'keep_ids', m.id)} />
            Move to Trash
          </label>
        )}
      </div>
    </li>
  )
}

function ReviewOneByOne({ sets, total, loadMore, choices, isSelected, onDecide, onKeep, onToggle, onClose }: {
  sets: DupSet[]; total: number; loadMore: () => void; choices: CleanChoices
  isSelected: (h: string) => boolean; onDecide: (h: string, on: boolean) => void
  onKeep: (h: string, id: number) => void; onToggle: (k: 'keep_ids' | 'include_ids', id: number) => void; onClose: () => void
}) {
  const [i, setI] = useState(0)
  const set = sets[i]
  const go = useCallback((d: number) => setI((x) => Math.max(0, Math.min(sets.length - 1, x + d))), [sets.length])

  useEffect(() => { if (i >= sets.length - 5) loadMore() }, [i, sets.length, loadMore])
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!set) return
      const n = Number(e.key)
      if (n >= 1 && n <= set.members.length) onKeep(set.hash, set.members[n - 1].id)
      else if (e.key === 'Enter') { onDecide(set.hash, true); go(1) }
      else if (e.key.toLowerCase() === 's' || e.key === 'ArrowRight') { onDecide(set.hash, false); go(1) }
      else if (e.key === 'ArrowLeft') go(-1)
      else if (e.key === 'Escape') onClose()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [set, go, onKeep, onDecide, onClose])

  if (!set) return null
  const actions = actionsFor(set, choices)
  return (
    <div className="modal-backdrop">
      <div className="review card" role="dialog" aria-modal="true" aria-label="Review duplicates one by one">
        <header className="review-bar">
          <strong>{i + 1} of {total.toLocaleString()}</strong>
          <span className="muted small">Keys: <kbd>1</kbd>–<kbd>{Math.min(9, set.members.length)}</kbd> keep that copy ·
            <kbd>Enter</kbd> clean this one · <kbd>S</kbd> leave it · <kbd>←</kbd> back · <kbd>Esc</kbd> done</span>
          <button className="icon-btn push" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </header>
        <p className="review-title"><strong>{set.members[0].filename}</strong> <span className="muted">· {set.members.length} identical copies · {formatBytes(set.size)} each</span>
          {isSelected(set.hash) && <span className="keep-tag"> · will be cleaned</span>}</p>
        <ul className="copy-cards large">
          {set.members.map((m, n) => (
            <CopyCard key={m.id} m={m} n={n + 1} action={actions.get(m.id)!} onView={() => {}}
              onKeep={() => onKeep(set.hash, m.id)} onToggle={onToggle} included={choices.include_ids.includes(m.id)} />
          ))}
        </ul>
        <div className="btn-row end">
          <button onClick={() => go(-1)} disabled={i === 0}><Icon name="left" /> Back</button>
          <button onClick={() => { onDecide(set.hash, false); go(1) }}>Leave it (S)</button>
          <button className="primary" onClick={() => { onDecide(set.hash, true); go(1) }}>
            <Icon name="check" /> Clean this one (Enter)
          </button>
        </div>
        <p className="muted small">Your decisions are collected; nothing moves until you press <strong>Move … copies to Trash</strong> on the page.</p>
      </div>
    </div>
  )
}

const SMART: { label: string; filter: DupFilter }[] = [
  { label: 'Biggest files (5 MB+)', filter: { min_size: 5_000_000 } },
  { label: 'Screenshots', filter: { category: 'screenshot' } },
  { label: 'Documents', filter: { category: 'document' } },
  { label: 'Photos with people', filter: { category: 'people' } },
]

/** Narrow and order the duplicates, so the biggest or easiest wins come first. */
function DupFilters({ filter, onChange, folders }: {
  filter: DupFilter; onChange: (f: DupFilter) => void; folders: { folder: string; count: number }[]
}) {
  const [persons, setPersons] = useState<Person[]>([])
  const [drives, setDrives] = useState<Drive[]>([])
  const [roots, setRoots] = useState<string[]>([])
  useEffect(() => {
    api.persons('name').then(setPersons)
    api.drives().then((d) => setDrives(d.filter((x) => x.status === 'tracked')))
    api.roots().then((r) => setRoots(r.map((x) => x.path)))
  }, [])
  const set = (patch: DupFilter) => onChange({ ...filter, ...patch })
  const downloads = folders.find((f) => /[\\/]downloads?$/i.test(f.folder))?.folder
  const smart = downloads ? [...SMART, { label: 'Downloads', filter: { folder: downloads } }] : SMART
  const active = (f: DupFilter) => Object.entries(f).every(([k, v]) => filter[k as keyof DupFilter] === v)
  const sources = [...new Set([...roots, ...folders.slice(0, 15).map((f) => f.folder)])]
  return (
    <section className="dupe-filters">
      <div className="chips">
        <span className="muted small">Quick picks:</span>
        {smart.map((s) => (
          <button key={s.label} className={`chip ${active(s.filter) ? 'on' : ''}`}
            onClick={() => onChange(active(s.filter) ? { sort: filter.sort } : { sort: filter.sort, ...s.filter })}>{s.label}</button>
        ))}
        {drives.map((d) => (
          <button key={d.id} className={`chip ${filter.drive === d.id ? 'on' : ''}`}
            onClick={() => set({ drive: filter.drive === d.id ? null : d.id })}><Icon name="drive" size={12} /> {d.label}</button>
        ))}
      </div>
      <div className="filter-row">
        <select aria-label="Source folder" value={filter.folder ?? ''} onChange={(e) => set({ folder: e.target.value || null })} className="folder-select">
          <option value="">All sources</option>
          {sources.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
        <select aria-label="Person" value={filter.person ?? ''} onChange={(e) => set({ person: e.target.value ? Number(e.target.value) : null })}>
          <option value="">Anyone</option>
          {persons.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select aria-label="Type" value={filter.category ?? ''} onChange={(e) => set({ category: (e.target.value || null) as DupFilter['category'] })}>
          <option value="">All types</option>
          <option value="photo">Photos</option><option value="people">With people</option>
          <option value="document">Documents</option><option value="screenshot">Screenshots</option><option value="graphic">Graphics</option>
        </select>
        <select aria-label="Size" value={filter.min_size ?? 0} onChange={(e) => set({ min_size: Number(e.target.value) })}>
          <option value={0}>Any size</option><option value={1_000_000}>1 MB+</option>
          <option value={5_000_000}>5 MB+</option><option value={20_000_000}>20 MB+</option>
        </select>
        <select aria-label="Order" value={filter.sort ?? 'space'} onChange={(e) => set({ sort: e.target.value as DupFilter['sort'] })}>
          <option value="space">Most space first</option><option value="copies">Most copies first</option>
          <option value="size">Largest files first</option><option value="newest">Newest first</option><option value="oldest">Oldest first</option>
        </select>
        {Object.entries(filter).some(([k, v]) => k !== 'sort' && v) &&
          <button className="link" onClick={() => onChange({ sort: filter.sort })}>Clear filters</button>}
      </div>
    </section>
  )
}

function ConfirmCleanup({ only, request, onConfirm, onCancel }: {
  only?: string; request: CleanChoices; onConfirm: () => void; onCancel: () => void
}) {
  const [p, setP] = useState<{ selected: number; reclaimable_bytes: number; sets: number; remove_all_sets: number } | null>(null)
  useEffect(() => { api.dupPreview(request).then(setP) }, [request])
  if (!p) return null
  const keepNone = request.remove_all || p.remove_all_sets > 0
  return (
    <ConfirmDialog title={`Move ${p.selected.toLocaleString()} ${p.selected === 1 ? 'copy' : 'copies'} to the Trash?`}
      confirmLabel="Move to Trash" onCancel={onCancel} onConfirm={onConfirm}>
      <p>This frees about <strong>{formatBytes(p.reclaimable_bytes)}</strong>.{' '}
        {request.remove_all
          ? <><strong>No copy</strong> of the {p.sets.toLocaleString()} selected {p.sets === 1 ? 'picture' : 'pictures'} will be kept.</>
          : only ? (keepNone ? <><strong>No copy</strong> of this picture will be kept.</> : 'The copy marked "Keep" stays where it is.')
            : 'For every selected picture, the copy marked "Keep" stays where it is.'}</p>
      {keepNone && <p className="warn small">Names and tags on pictures you keep no copy of are removed with them.
        Copies on unplugged drives aren't affected.</p>}
      <p className="muted small">
        {request.remove_all || (only && keepNone) ? '' : <>Before moving a copy, PixSift checks it byte for byte against the copy
          you keep and skips anything that isn't identical. </>}
        You can restore files from the {isWindows ? 'Recycle Bin' : 'Trash'} until you empty it.</p>
    </ConfirmDialog>
  )
}

function CleanupResult({ job }: { job: NonNullable<ReturnType<typeof useJob>['job']> }) {
  return (
    <section className={`card cleanup-result ${job.task_skipped ? 'warn' : ''}`} role="status">
      <strong><Icon name="check" /> Moved {job.task_done.toLocaleString()} {job.task_done === 1 ? 'file' : 'files'} to the Trash
        · freed {formatBytes(job.freed_bytes)}</strong>
      {job.task_skipped > 0 && (
        <details>
          <summary>{job.task_skipped.toLocaleString()} skipped for safety</summary>
          <ul className="small">{job.notes.map((n) => <li key={n} className="path">{n}</li>)}</ul>
        </details>
      )}
    </section>
  )
}

function ConfirmDialog({ title, children, confirmLabel, onConfirm, onCancel }: {
  title: string; children: React.ReactNode; confirmLabel: string; onConfirm: () => void; onCancel: () => void
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onCancel])
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal card" role="alertdialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        {children}
        <div className="btn-row end">
          <button onClick={onCancel} autoFocus>Cancel</button>
          <button className="primary" onClick={onConfirm}><Icon name="trash" /> {confirmLabel}</button>
        </div>
      </div>
    </div>
  )
}

// ---- similar photos -----------------------------------------------------------------------------------

function SimilarPhotos() {
  const { version, job, refreshJob } = useJob()
  const [groups, setGroups] = useState<SimilarGroup[] | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [confirming, setConfirming] = useState(false)
  const [viewer, setViewer] = useState<{ items: ImageItem[]; index: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const running = job?.state === 'running'

  useEffect(() => { api.similar(0, 200).then(setGroups) }, [version])

  const toggle = (id: number) => setSelected((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id)
    else n.add(id)
    return n
  })
  const bytes = useMemo(() => (groups ?? []).flatMap((g) => g.members).filter((m) => selected.has(m.id))
    .reduce((t, m) => t + m.size, 0), [groups, selected])

  const run = (p: Promise<unknown>) => { setError(null); p.then(refreshJob).catch((e: Error) => setError(e.message)) }
  const wholeGroups = (groups ?? []).filter((g) => g.members.every((m) => selected.has(m.id))).length

  return (
    <>
      <section className="card">
        <p>Finds pictures that look nearly the same but aren't identical files: resized or edited versions, and burst shots.
          Nothing is selected for you; tick only what you want to remove.</p>
        <div className="btn-row">
          <button className="primary" disabled={running} onClick={() => run(api.findSimilar())}>
            <Icon name="search" /> {groups?.length ? 'Search again' : 'Find similar photos'}
          </button>
          {running && job?.phase === 'similar' && <span className="muted small">Comparing pictures… {job.task_total ? `${Math.round(job.task_done / job.task_total * 100)}%` : ''}</span>}
        </div>
        {error && <p className="error">{error}</p>}
      </section>

      {groups && groups.length === 0 && !running && <p className="muted">No similar photos found yet. Run a search above.</p>}
      <ul className="similar-groups">
        {groups?.map((g) => (
          <li key={g.group} className="card">
            <div className="dupe-head">
              <span className="muted small">{g.members.length} similar pictures</span>
              {g.members.every((m) => selected.has(m.id))
                ? <span className="warn small push">None of these will be kept</span>
                : <button className="link small push" onClick={() => setSelected((s) => new Set([...s, ...g.members.map((m) => m.id)]))}>
                    Remove the whole group…</button>}
            </div>
            <ul className="similar-row">
              {g.members.map((m, i) => (
                <li key={m.id} className={selected.has(m.id) ? 'marked' : ''}>
                  <button className="tile" onClick={() => setViewer({ items: g.members.map(toItem), index: i })} title={m.path}>
                    {m.thumb ? <img src={api.thumbUrl(m.id)} alt={m.filename} loading="lazy" /> : <Icon name="photo" />}
                  </button>
                  <label className="check small">
                    <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)} />
                    Remove
                  </label>
                  <span className="small muted ellipsis" title={m.path}>{m.filename} · {formatBytes(m.size)}</span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>

      {selected.size > 0 && (
        <footer className="dupe-footer">
          <span><strong>{selected.size}</strong> selected · {formatBytes(bytes)}</span>
          <button className="primary" disabled={running} onClick={() => setConfirming(true)}><Icon name="trash" /> Move to Trash</button>
        </footer>
      )}
      {confirming && (
        <ConfirmDialog title={`Move ${selected.size} ${selected.size === 1 ? 'picture' : 'pictures'} to the Trash?`}
          confirmLabel="Move to Trash" onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); run(api.trashSimilar([...selected], wholeGroups > 0).then(() => setSelected(new Set()))) }}>
          <p>These aren't identical files, so please check you've kept the version you want. You can restore them from the Trash.</p>
          {wholeGroups > 0 && <p className="warn small"><strong>No picture</strong> of {wholeGroups} {wholeGroups === 1 ? 'group' : 'groups'} will be kept.</p>}
        </ConfirmDialog>
      )}
      {viewer && (
        <Viewer items={viewer.items} total={viewer.items.length} index={viewer.index} loadMore={() => {}}
          onIndex={(i) => setViewer((v) => v && { ...v, index: i })} onClose={() => setViewer(null)} />
      )}
    </>
  )
}
