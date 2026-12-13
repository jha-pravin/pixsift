import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api, formatBytes, formatDate, type CleanChoices, type DupAction, type DupMember, type DupSet, type DupSummary,
  type ImageItem, type SimilarGroup,
} from '../api'
import { Icon } from '../components/Icon'
import { Viewer } from '../components/Viewer'
import { useJob } from '../hooks/job'

const PAGE = 50

/** Mirrors the server's plan_set, so choices show instantly; the server re-checks everything when cleaning. */
function actionsFor(set: DupSet, c: CleanChoices): Map<number, DupAction> {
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

function ExactCopies() {
  const { version, job, refreshJob } = useJob()
  const [summary, setSummary] = useState<DupSummary | null>(null)
  const [sets, setSets] = useState<DupSet[]>([])
  const [choices, setChoices] = useState<CleanChoices>({ keep_folder: null, keepers: {}, skip_sets: [], keep_ids: [], include_ids: [] })
  const [preview, setPreview] = useState<{ selected: number; reclaimable_bytes: number } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [viewer, setViewer] = useState<{ items: ImageItem[]; index: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const loading = useRef(false)
  const running = job?.state === 'running'
  const lastCleanup = job && job.task === 'cleaning' && job.state !== 'running' ? job : null

  // Reload everything when the folder rule changes or after a job (e.g. a clean-up) finishes.
  useEffect(() => {
    api.dupSummary(choices.keep_folder).then(setSummary)
    api.dupSets(0, PAGE, choices.keep_folder).then(setSets)
  }, [choices.keep_folder, version])

  const loadMore = useCallback(async () => {
    if (loading.current || !summary || sets.length >= summary.sets) return
    loading.current = true
    const more = await api.dupSets(sets.length, PAGE, choices.keep_folder).finally(() => { loading.current = false })
    setSets((s) => [...s, ...more.filter((m) => !s.some((x) => x.hash === m.hash))])
  }, [sets.length, summary, choices.keep_folder])

  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const obs = new IntersectionObserver(([e]) => e.isIntersecting && loadMore(), { rootMargin: '800px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [loadMore])

  // Exact totals for the current choices (debounced).
  useEffect(() => {
    const t = setTimeout(() => api.dupPreview(choices).then(setPreview).catch(() => {}), 300)
    return () => clearTimeout(t)
  }, [choices, version])

  const toggle = (key: 'keep_ids' | 'include_ids' | 'skip_sets', value: number | string) =>
    setChoices((c) => {
      const list = c[key] as (number | string)[]
      return { ...c, [key]: list.includes(value) ? list.filter((x) => x !== value) : [...list, value] }
    })
  const setKeeper = (hash: string, id: number) =>
    setChoices((c) => ({ ...c, keepers: { ...c.keepers, [hash]: id }, keep_ids: c.keep_ids.filter((x) => x !== id) }))

  const clean = async () => {
    setConfirming(false)
    setError(null)
    try {
      await api.dupClean(choices)
      refreshJob()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  if (!summary) return <p className="muted">Loading…</p>
  if (!summary.sets) {
    return <div className="empty"><Icon name="check" size={32} /><p>No duplicate files. Every picture is stored once.</p></div>
  }

  return (
    <>
      <section className="dupe-summary card">
        <ul className="stat-row left">
          <li><strong>{summary.sets.toLocaleString()}</strong><span>pictures with copies</span></li>
          <li><strong>{summary.copies.toLocaleString()}</strong><span>extra copies</span></li>
          <li><strong>{formatBytes(summary.reclaimable_bytes)}</strong><span>can be freed now</span></li>
        </ul>
        <label className="keep-rule">
          <span>Prefer keeping copies in</span>
          <select value={choices.keep_folder ?? ''} aria-label="Preferred folder"
            onChange={(e) => setChoices({ keep_folder: e.target.value || null, keepers: {}, skip_sets: [], keep_ids: [], include_ids: [] })}>
            <option value="">Automatic (the original-looking copy)</option>
            {summary.folders.map((f) => <option key={f.folder} value={f.folder}>{f.folder} ({f.count})</option>)}
          </select>
        </label>
        <ul className="dupe-notes small">
          <li><Icon name="check" size={14} /> Each copy is checked byte for byte against the one you keep, then moved to the
            {navigator.platform.toLowerCase().includes('win') ? ' Recycle Bin' : ' Trash'}, so you can restore it. Names and tags move to the copy you keep.</li>
          {summary.other_drive > 0 && (
            <li><Icon name="drive" size={14} /> {summary.other_drive.toLocaleString()} copies are on a different drive from the one
              kept. They're usually backups, so they're left alone unless you tick them.</li>
          )}
          {summary.offline > 0 && (
            <li><Icon name="info" size={14} /> {summary.offline.toLocaleString()} copies are on {summary.offline_drives.join(', ') || 'a drive'},
              which isn't connected. Connect it to clean those too.</li>
          )}
        </ul>
      </section>

      {lastCleanup && <CleanupResult job={lastCleanup} />}
      {error && <p className="error">{error}</p>}

      <ul className="dupe-sets">
        {sets.map((s) => {
          const skipped = choices.skip_sets.includes(s.hash)
          const actions = actionsFor(s, choices)
          const first = s.members.find((m) => m.thumb) ?? s.members[0]
          return (
            <li key={s.hash} className={`dupe-set card ${skipped ? 'skipped' : ''}`}>
              <button className="dupe-thumb" onClick={() => setViewer({ items: s.members.map(toItem), index: 0 })}
                aria-label={`View ${first.filename}`}>
                {first.thumb ? <img src={api.thumbUrl(first.id)} alt="" loading="lazy" /> : <Icon name="photo" />}
              </button>
              <div className="dupe-body">
                <div className="dupe-head">
                  <strong className="ellipsis">{first.filename}</strong>
                  <span className="muted small">{s.members.length} copies · {formatBytes(s.size)} each · {formatDate(first.taken_at, false)}</span>
                  <label className="check small push">
                    <input type="checkbox" checked={skipped} onChange={() => toggle('skip_sets', s.hash)} /> Leave all
                  </label>
                </div>
                <ul className="copies">
                  {[...s.members].sort((x, y) => Number(actions.get(y.id) === 'keep') - Number(actions.get(x.id) === 'keep')).map((m) => {
                    const a = skipped ? 'keep_also' : actions.get(m.id)!
                    return (
                      <li key={m.id} className={`copy ${a}`}>
                        <label className="keep-radio" title="Keep this copy">
                          <input type="radio" name={`keep-${s.hash}`} checked={a === 'keep'} disabled={skipped}
                            onChange={() => setKeeper(s.hash, m.id)} aria-label={`Keep ${m.path}`} />
                          {a === 'keep' ? <span className="keep-tag">Keep</span> : null}
                        </label>
                        <span className="path small" title={m.path}><bdi>{m.path}</bdi></span>
                        <span className="copy-state small">
                          {a === 'trash' && (
                            <label className="check"><input type="checkbox" checked
                              onChange={() => toggle(choices.include_ids.includes(m.id) ? 'include_ids' : 'keep_ids', m.id)} />
                              Move to Trash</label>
                          )}
                          {a === 'keep_also' && !skipped && (
                            <label className="check"><input type="checkbox" checked={false} onChange={() => toggle('keep_ids', m.id)} />
                              Move to Trash</label>
                          )}
                          {a === 'other_drive' && (
                            <label className="check" title="On another drive: usually a backup">
                              <input type="checkbox" checked={false} disabled={!m.online} onChange={() => toggle('include_ids', m.id)} />
                              {m.drive ? `On ${m.drive}` : 'Other drive'} (backup?)</label>
                          )}
                          {a === 'offline' && <span className="muted">{m.drive ?? 'Drive'} not connected</span>}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </li>
          )
        })}
      </ul>
      <div ref={sentinel} className="sentinel" />

      <footer className="dupe-footer">
        <span>{preview ? <><strong>{preview.selected.toLocaleString()}</strong> copies selected · {formatBytes(preview.reclaimable_bytes)}</> : '…'}</span>
        <button className="primary" disabled={running || !preview?.selected} onClick={() => setConfirming(true)}>
          <Icon name="trash" /> Move {preview?.selected.toLocaleString() ?? ''} copies to Trash
        </button>
      </footer>

      {confirming && preview && (
        <ConfirmDialog
          title={`Move ${preview.selected.toLocaleString()} copies to the Trash?`}
          onCancel={() => setConfirming(false)} onConfirm={clean} confirmLabel="Move to Trash">
          <p>This frees about <strong>{formatBytes(preview.reclaimable_bytes)}</strong>. For every set, one copy stays where it is.</p>
          <p className="muted small">Before moving a copy, PixSift checks it byte for byte against the copy you keep and skips
            anything that isn't identical. You can restore files from the Trash until you empty it.</p>
        </ConfirmDialog>
      )}
      {viewer && (
        <Viewer items={viewer.items} total={viewer.items.length} index={viewer.index} loadMore={() => {}}
          onIndex={(i) => setViewer((v) => v && { ...v, index: i })} onClose={() => setViewer(null)} />
      )}
    </>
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

  return (
    <>
      <section className="card">
        <p>Finds pictures that look nearly the same but aren't identical files: resized or edited versions, and burst shots.
          Nothing is selected for you; tick only what you want to remove. At least one picture of each group always stays.</p>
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
            <span className="muted small">{g.members.length} similar pictures</span>
            <ul className="similar-row">
              {g.members.map((m, i) => (
                <li key={m.id} className={selected.has(m.id) ? 'marked' : ''}>
                  <button className="tile" onClick={() => setViewer({ items: g.members.map(toItem), index: i })} title={m.path}>
                    {m.thumb ? <img src={api.thumbUrl(m.id)} alt={m.filename} loading="lazy" /> : <Icon name="photo" />}
                  </button>
                  <label className="check small">
                    <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)}
                      disabled={!selected.has(m.id) && g.members.filter((x) => !selected.has(x.id)).length <= 1} />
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
          onConfirm={() => { setConfirming(false); run(api.trashSimilar([...selected]).then(() => setSelected(new Set()))) }}>
          <p>These aren't identical files, so please check you've kept the version you want. You can restore them from the Trash.</p>
        </ConfirmDialog>
      )}
      {viewer && (
        <Viewer items={viewer.items} total={viewer.items.length} index={viewer.index} loadMore={() => {}}
          onIndex={(i) => setViewer((v) => v && { ...v, index: i })} onClose={() => setViewer(null)} />
      )}
    </>
  )
}
