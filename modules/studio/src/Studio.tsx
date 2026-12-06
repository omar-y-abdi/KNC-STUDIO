import type { ResourceDestination } from '@bladeblend/content-contracts/cms-resource-assignment'
import { captureResourceLayouts, resourceLayoutsChanged } from './captureResourceLayouts'
import { LayoutProvenance } from './layoutProvenance'
import { createSitePage } from '@bladeblend/content-contracts/site-page'
import type { JSX } from 'preact'
import { FunctionsHttpError } from '@supabase/supabase-js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import {
  cmsFontFaceCss,
  isCreatedPagePath,
  isMenuPage,
  isSitePage,
  validateDocument,
  type CmsAsset,
  type CmsDocument,
  type CmsLang,
  type CmsMode,
  type CmsPage,
  type CmsRevision,
  type CmsState,
} from '@bladeblend/content-contracts/cms'
import {
  ensureCorePages,
  withCorePages,
  prepareCorePageSource,
  isInventedSite,
  canOpenStoredPages,
  retainCorePageLayouts,
  needsCorePageSource,
  CORE_PAGE_IDS,
} from './corePages'
import { CmsDraft, mergeCmsDocuments, restoreRevision, serialize } from './draft'
import {
  normalizeCapturedPreviewCss,
  normalizeDocument,
  unresolvedMarqueeZoom,
} from './normalizeDocument'
import { cmsApi } from './api'
import { CmsEditor, type EditorHandle } from './Editor'
import { CmsEditorBoundary } from './EditorBoundary'
import { CmsModal } from './Modal'
import { CmsIcon } from './Icon'
import { compactWorkspace, useResponsivePanels, type CmsPanel } from './useResponsivePanels'
import { ThemePanel } from './ThemePanel'
import { CmsWorkspaceView } from './WorkspaceView'
import { HistoryPanel } from './HistoryPanel'
import { CmsResources } from './Resources'
import { BusinessPanel, EmailPanel } from './DomainPanels'
import { cmsBackups, JournalFull, type BackupSession, type TabBackup } from './backup'
import { SUPABASE_URL } from '@bladeblend/public-web/backend-config'
import { CmsTextarea } from './Textarea'
import { ConfirmDialog } from '@bladeblend/staff-admin/confirmation'
import './studio.css'
import { pageScenes, type CmsScene } from '@bladeblend/public-web/preview'

const BACKUP_FAILED =
  'Lokal backup kunde inte sparas. Utkastet finns i studion; exportera innan du lämnar.'
const JOURNAL_FULL =
  'Utkastet är för stort för den snabba reservkopian. Vänta en sekund efter senaste ändringen innan du laddar om eller stänger fliken.'
const OFFER_CHANGED = 'Utkastet har ändrats eller öppnats i en annan flik. Listan är uppdaterad.'

// A resource change that takes a file off the page ("Dölj från sidan").
const resourceRemoved = (before: CmsDocument, after: CmsDocument): boolean =>
  after.gallery.length < before.gallery.length ||
  Object.keys(after.photos).length < Object.keys(before.photos).length ||
  (Boolean(before.settings['homepage_logo_path']) && !after.settings['homepage_logo_path'])

/** Completes the core pages only where a document lacks them, then normalizes it. */
const completeCorePages = (document: CmsDocument): CmsDocument =>
  normalizeDocument(needsCorePageSource(document) ? ensureCorePages(document) : document)

function downloadDraft(document: CmsDocument): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(document, null, 2)], {
      type: 'application/json',
    }),
  )
  const link = window.document.createElement('a')
  link.href = url
  link.download = 'knc-cms-draft.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 500)
}

export function CmsStudio({ onExit }: { onExit: () => void }): JSX.Element {
  const [draft, setDraft] = useState<CmsDraft | null>(null)
  const currentDraft = useRef(draft)
  currentDraft.current = draft
  const [selectedPage, setSelectedPage] = useState<string>(CORE_PAGE_IDS[0])
  const [lang, setLang] = useState<CmsLang>('sv')
  const [mode, setMode] = useState<CmsMode>('light')
  const [device, setDevice] = useState<'Desktop' | 'Mobile'>(() =>
    compactWorkspace() ? 'Mobile' : 'Desktop',
  )
  const [narrowDesktop, setNarrowDesktop] = useState(false)
  const [zoom, setZoom] = useState(80)
  const [compare, setCompare] = useState(false)
  const [locked, setLocked] = useState(false)
  const [scene, setScene] = useState<CmsScene>('default')
  useLayoutEffect(() => setScene('default'), [selectedPage])
  // The locked preview's validated document, and the draft document it was validated from.
  const [preview, setPreview] = useState<{ source: CmsDocument; document: CmsDocument } | null>(
    null,
  )
  const [tab, setTab] = useState<'design' | 'layers' | 'blocks'>('design')
  const [mobilePanel, setMobilePanel] = useState<CmsPanel>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [requestBusy, setBusy] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const restoreInProgress = useRef(false)
  const [resourceBusy, setResourceBusy] = useState(false)
  const resourceCapture = useRef<AbortController | null>(null)
  const busy = requestBusy || resourceBusy
  // The resource data each document's Home/About layouts were captured for. Undo and redo bring
  // it back with the document.
  const layouts = useRef(new LayoutProvenance())
  useEffect(() => () => resourceCapture.current?.abort(), [])
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourceFailure, setSourceFailure] = useState<string | null>(null)
  const [sourceAttempt, setSourceAttempt] = useState(0)
  const [conflict, setConflict] = useState<{ remote: CmsState; base: CmsDocument | null } | null>(
    null,
  )
  const currentConflict = useRef(conflict)
  currentConflict.current = conflict
  const [, setVersion] = useState(0)
  const [dialog, setDialog] = useState<
    'theme' | 'history' | 'resources' | 'business' | 'email' | 'new-page' | 'backup' | null
  >(null)
  const [history, setHistory] = useState<CmsRevision[]>([])
  const backups = useRef<BackupSession | null>(null)
  const [offers, setOffers] = useState<TabBackup[]>([])
  const [resources, setResources] = useState<CmsAsset[]>([])
  const [resourceDestination, setResourceDestination] = useState<ResourceDestination | null>(null)
  const [newName, setNewName] = useState('Ny sida')
  const [pageQuery, setPageQuery] = useState('')
  const [newPath, setNewPath] = useState('/hemsida')
  // The created page whose deletion waits for the owner's confirmation.
  const [deleting, setDeleting] = useState<string | null>(null)
  const editor = useRef<EditorHandle | null>(null)
  const shell = useRef<HTMLDivElement>(null)
  const panelOpener = useRef<HTMLElement>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const compact = useResponsivePanels(
    shell,
    mobilePanel,
    () => setMobilePanel(null),
    Boolean(draft),
    panelOpener,
  )
  const drawerOpen = compact && mobilePanel !== null
  const libraryModal = compact && mobilePanel === 'library'

  const refresh = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const session = await cmsBackups().catch(() => null)
      backups.current = session
      const loaded = await cmsApi.state()
      const stored = canOpenStoredPages(loaded.document)
      if (stored) retainCorePageLayouts(loaded.document)
      else await prepareCorePageSource(loaded.document)
      const document = normalizeDocument(stored ? loaded.document : withCorePages(loaded.document))
      const seeded = JSON.stringify(document) !== JSON.stringify(loaded.document)
      const backup = session ? await session.own() : null
      const next = new CmsDraft(document, loaded.revision, loaded.fingerprint, loaded.document)
      setConflict(null)
      if (backup && session && isInventedSite(backup.document)) {
        await session.setAside()
        setNotice('Det äldre mallutkastet har bevarats lokalt men används inte som din webbplats.')
      }
      if (
        backup &&
        !isInventedSite(backup.document) &&
        JSON.stringify(backup.document) !== JSON.stringify(document)
      ) {
        const local = normalizeDocument(withCorePages(backup.document))
        const sameHead =
          backup.revision === loaded.revision && backup.fingerprint === loaded.fingerprint
        const merged =
          !sameHead && backup.base
            ? mergeCmsDocuments(backup.base, local, loaded.document)
            : { document: local, conflicts: sameHead ? [] : [{ path: '' }] }
        // The server snapshot stays authoritative: migrate the result so adding a core page
        // cannot look like a concurrent server edit to the pages array.
        const recovered = normalizeDocument(withCorePages(merged.document))
        next.change(recovered)
        if (next.document === recovered) {
          if (backup.layoutsStale) layouts.current.unknown(next.document)
          else if (!sameHead && backup.base)
            layouts.current.merged(next.document, [
              { document: local, stale: false },
              { document, stale: false },
            ])
        }
        if (merged.conflicts.length) {
          next.base = structuredClone(backup.base ?? loaded.document)
          next.revision = backup.revision ?? -1
          next.fingerprint = backup.fingerprint ?? ''
          setConflict({ remote: loaded, base: backup.base ?? null })
          setError(
            'Det lokala utkastet och servern har olika ändringar. Välj hur konflikten ska lösas före publicering.',
          )
        } else {
          setNotice(
            `Ett lokalt utkast från ${new Date(backup.savedAt).toLocaleString('sv-SE')} återställdes.`,
          )
        }
      }
      setDraft(next)
      setOffers(session ? await session.offers() : [])
      if (!session) setError(BACKUP_FAILED)
      if (seeded && !backup)
        setNotice(
          'Originalwebbplatsen har lästs in som ett opublicerat utkast. Granska före publicering.',
        )
      setResources(loaded.assets)
      setVersion((value) => value + 1)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Studion kunde inte öppnas.')
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void refresh()
  }, [])

  useEffect(() => {
    // A recovered backup may already have complete scenes while its unedited server baseline
    // still needs the same migration. Compare it only after preparing that baseline too.
    const source =
      !restoring && draft
        ? needsCorePageSource(draft.uneditedDocument)
          ? draft.uneditedDocument
          : draft.document
        : null
    if (!draft || !source || !needsCorePageSource(source)) {
      setSourceLoading(false)
      setSourceFailure(null)
      return
    }
    let stopped = false
    setSourceLoading(true)
    setSourceFailure(null)
    // The owner can edit the existing page while optional source scenes load.
    // Never replace that work with the document which started this request.
    void prepareCorePageSource(source)
      .then(() => {
        if (stopped || restoreInProgress.current || currentDraft.current !== draft) return
        editor.current?.flush()
        // Recaptured strip markers make legacy zoom convertible only now. The upgrade is a
        // migration of every retained snapshot, never an undoable step back to the old markup.
        // Preparing only the baseline must not reserialize already-complete authored snapshots.
        draft.migrate(completeCorePages, (previous, next) =>
          layouts.current.follow(previous, next, draft.base),
        )
        setVersion((value) => value + 1)
      })
      .catch((reason: unknown) => {
        if (!stopped && !restoreInProgress.current)
          setSourceFailure(
            reason instanceof Error ? reason.message : 'Nya redigeringsvyer kunde inte förberedas.',
          )
      })
      .finally(() => {
        if (!stopped) setSourceLoading(false)
      })
    return () => {
      stopped = true
    }
  }, [draft, sourceAttempt, restoring])

  // A locked preview follows every change of the draft's document (Undo, Redo, Återställ, an
  // import, a merge, a restored tab), validated as locking validates it. Until that validation
  // answers, the preview keeps the previous validated document whole. If it fails, Studio unlocks.
  const lockedDocument = locked ? (draft?.document ?? null) : null
  useEffect(() => {
    if (!lockedDocument || !preview || serialize(preview.source) === serialize(lockedDocument))
      return
    let stopped = false
    void cmsApi
      .validate(lockedDocument)
      .then((checked) => {
        if (!stopped) setPreview({ source: lockedDocument, document: checked.document })
      })
      .catch((reason: unknown) => {
        if (stopped) return
        setLocked(false)
        setError(reason instanceof Error ? reason.message : 'Förhandsvisningen kunde inte öppnas.')
      })
    return () => {
      stopped = true
    }
  }, [lockedDocument, preview])

  const reportBackup = (reason: unknown): void =>
    setError(reason instanceof JournalFull ? JOURNAL_FULL : BACKUP_FAILED)
  // The draft state last scheduled, so a lifecycle handler schedules only what is new.
  const scheduled = useRef<{
    document: CmsDocument
    unedited: CmsDocument | null
    conflict: unknown
  } | null>(null)
  // Reads refs only: the lifecycle handlers below call it without a render in between.
  const scheduleBackup = (): void => {
    const active = currentDraft.current
    const conflicted = currentConflict.current
    if (!active) return
    if (
      scheduled.current?.document === active.document &&
      scheduled.current.unedited === active.uneditedDocument &&
      scheduled.current.conflict === conflicted
    )
      return
    scheduled.current = {
      document: active.document,
      unedited: active.uneditedDocument,
      conflict: conflicted,
    }
    const base = conflicted ? (conflicted.base ?? undefined) : active.base
    backups.current?.schedule(
      active.hasEdits || conflicted
        ? {
            document: active.document,
            revision: active.revision,
            fingerprint: active.fingerprint,
            ...(base ? { base } : {}),
            ...(layoutsStale(active) ? { layoutsStale: true } : {}),
          }
        : null,
      reportBackup,
    )
  }
  useLayoutEffect(() => {
    // A new revision (after Publicera) is new backup state even for the same document.
    scheduled.current = null
    scheduleBackup()
  }, [draft?.document, draft?.uneditedDocument, draft?.revision, draft?.fingerprint, conflict])
  useEffect(() => {
    // A reloaded, closed or backgrounded tab must not lose the last edits: the canvas holds them
    // for 180 ms and the backup for 500 ms. The editor hands them over synchronously; the backup
    // journals the write synchronously, because the page may end before IndexedDB commits it. A
    // hidden page usually lives on until IndexedDB commits, e.g. before a tab is closed on a phone.
    const persist = (): void => {
      editor.current?.flush()
      scheduleBackup()
      void backups.current?.suspend().catch(reportBackup)
    }
    const hidden = (): void => {
      if (window.document.visibilityState === 'hidden') persist()
    }
    // WebKit can close without showing a prompt if this handler takes too long. Decide from cheap
    // pending flags, never by exporting a production-size canvas or starting backup work here.
    // Cancel lets normal capture/backup finish; Leave may discard the latest unsaved work.
    const leaving = (event: BeforeUnloadEvent): void => {
      const session = backups.current
      if (
        !editor.current?.pending() &&
        !(session ? session.unsaved() : currentDraft.current?.hasEdits)
      )
        return
      event.preventDefault()
      // Some engines prompt only for a non-empty value; none shows this text.
      event.returnValue = 'unsaved'
    }
    window.addEventListener('beforeunload', leaving)
    window.addEventListener('pagehide', persist)
    window.document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('beforeunload', leaving)
      window.removeEventListener('pagehide', persist)
      window.document.removeEventListener('visibilitychange', hidden)
      void backups.current?.flush().catch(reportBackup)
    }
  }, [])
  const unresolvedZoom = useMemo(
    () => (draft ? unresolvedMarqueeZoom(draft.document) : []),
    [draft?.document],
  )

  const commitDraft = (
    update: CmsDocument | ((current: CmsDocument) => CmsDocument),
    group = '',
  ): void => {
    const active = currentDraft.current
    if (!active) return
    const previous = active.document
    const next = typeof update === 'function' ? update(previous) : update
    active.change(next, group)
    // The layouts stay those of the previous document until a capture replaces them.
    layouts.current.follow(previous, active.document, active.base)
    setVersion((value) => value + 1)
  }
  // The Worker serves the stored Home/About snapshot as first paint: it must match the data.
  const layoutsStale = (active: CmsDraft): boolean =>
    layouts.current.stale(active.document, active.base)
  /** Captures Home/About for the draft's resource data and completes the current transaction. */
  const captureLayouts = async (
    active: CmsDraft,
  ): Promise<{ captured: true } | { captured: false; reason: string }> => {
    if (resourceCapture.current) throw new Error('En resursplacering uppdateras redan.')
    const source = active.document
    const controller = new AbortController()
    resourceCapture.current = controller
    setResourceBusy(true)
    try {
      const pages = await captureResourceLayouts(source, controller.signal)
      controller.signal.throwIfAborted()
      editor.current?.flush()
      // Edits made meanwhile keep the layouts stale; Publicera captures them again.
      if (currentDraft.current !== active || active.document !== source)
        return { captured: false, reason: 'Sidan ändrades under uppdateringen.' }
      const next = structuredClone(source)
      next.presentation.pages = next.presentation.pages.map(
        (page) => pages.find((item) => item.id === page.id) ?? page,
      )
      validateDocument(next)
      // Resource data and its editable layout form one undoable draft transaction.
      active.amend(next)
      layouts.current.captured(next)
      setVersion((value) => value + 1)
      return { captured: true }
    } catch (reason) {
      if (controller.signal.aborted) throw reason
      return {
        captured: false,
        reason: reason instanceof Error ? reason.message : 'Förhandsvisningen kunde inte skapas.',
      }
    } finally {
      resourceCapture.current = null
      setResourceBusy(false)
    }
  }
  const commitResourceDraft = async (
    update: CmsDocument | ((current: CmsDocument) => CmsDocument),
  ): Promise<void> => {
    editor.current?.flush()
    const active = currentDraft.current
    if (!active) throw new Error('Studions utkast finns inte längre.')
    const before = active.document
    const next = typeof update === 'function' ? update(structuredClone(before)) : update
    if (!resourceLayoutsChanged(before, next)) {
      commitDraft(next, 'resources')
      return
    }
    if (resourceCapture.current) throw new Error('En resursplacering uppdateras redan.')
    validateDocument(next)
    // Commit the data first: a failed capture must never take back an assignment.
    commitDraft(next, 'resources')
    const capture = await captureLayouts(active)
    if (!capture.captured)
      setNotice(
        resourceRemoved(before, next)
          ? 'Filen är borttagen från sidan. Förhandsvisningen uppdateras när du publicerar.'
          : 'Filen är tilldelad. Förhandsvisningen uppdateras när du publicerar.',
      )
  }
  const replacePages = (pages: CmsPage[]): void => {
    // Snapshots are never mutated, so unchanged parts are shared instead of cloned per keystroke.
    commitDraft(
      (current) => ({
        ...current,
        presentation: {
          ...current.presentation,
          pages: current.presentation.pages.map(
            (page) => pages.find((update) => update.id === page.id) ?? page,
          ),
        },
      }),
      `page:${selectedPage}:${lang}:${mode}`,
    )
  }
  const publish = async (): Promise<void> => {
    if (!draft || conflict || busy) return
    editor.current?.flush()
    setError(null)
    if (layoutsStale(draft)) {
      const capture = await captureLayouts(draft)
      if (!capture.captured)
        return setError(
          `Inget publicerades: startsidan och Om oss kunde inte uppdateras med de nya resurserna (${capture.reason.replace(/\.$/, '')}). Utkastet finns kvar; försök igen.`,
        )
    }
    setBusy(true)
    try {
      // Export removes preview HTML for both themes. Repair the untouched sheet before saving,
      // so adopting the response cannot leave an already published edit dirty again.
      const previous = draft.document
      const normalized = normalizeCapturedPreviewCss(previous)
      if (normalized !== previous) {
        draft.amend(normalized)
        layouts.current.follow(previous, normalized, draft.base)
      }
      const request = draft.beginSave()
      // cms-studio validates and sanitizes the document as part of publication.
      const result = await cmsApi.publish(
        request.document,
        request.baseRevision,
        request.baseFingerprint,
        request.requestId,
      )
      editor.current?.flush()
      const local = { document: draft.document, stale: layoutsStale(draft) }
      draft.acknowledge(
        result.document,
        result.revision,
        result.fingerprint,
        normalizeDocument(result.document),
      )
      // Edits made during the request are merged into the published document.
      layouts.current.merged(draft.document, [local, { document: result.document, stale: false }])
      setNotice(null)
      setVersion((value) => value + 1)
    } catch (reason) {
      const message =
        reason instanceof Error
          ? reason.message
          : 'Publiceringen misslyckades. Utkastet finns kvar.'
      if (reason instanceof FunctionsHttpError && reason.context.status === 409) {
        try {
          const remote = await cmsApi.state()
          editor.current?.flush()
          const merged = mergeCmsDocuments(draft.base, draft.document, remote.document)
          // Upgrade after merging against the raw server head. A missing core page is a local
          // migration, not a competing server edit to the atomic pages array.
          const adopted = normalizeDocument(withCorePages(merged.document))
          const next = new CmsDraft(
            normalizeDocument(withCorePages(remote.document)),
            remote.revision,
            remote.fingerprint,
            remote.document,
          )
          next.change(adopted)
          // Track the draft's actual snapshot, whether cloned or replaced by the merge.
          layouts.current.merged(next.document, [
            { document: draft.document, stale: layoutsStale(draft) },
            { document: remote.document, stale: false },
          ])
          if (merged.conflicts.length) {
            next.base = structuredClone(draft.base)
            next.revision = draft.revision
            next.fingerprint = draft.fingerprint
            setConflict({ remote, base: draft.base })
          }
          setDraft(next)
          setVersion((value) => value + 1)
          setError(
            merged.conflicts.length
              ? `Konflikt. Oberoende ändringar slogs ihop; ${merged.conflicts.length} område(n) kräver kontroll före ny publicering.`
              : 'Servern hade nya ändringar. De slogs ihop med ditt utkast; granska och publicera igen.',
          )
        } catch {
          setError(message)
        }
      } else setError(message)
    } finally {
      setBusy(false)
    }
  }
  const revertDraft = (): void => {
    if (!draft) return

    editor.current?.flush()
    setError(null)
    if (conflict) {
      const next = new CmsDraft(
        conflict.remote.document,
        conflict.remote.revision,
        conflict.remote.fingerprint,
        conflict.remote.document,
      )
      next.migrate(completeCorePages, (previous, migrated) =>
        layouts.current.follow(previous, migrated, next.base),
      )
      setDraft(next)
      setConflict(null)
    } else {
      draft.revert()
    }
    setVersion((v) => v + 1)
  }
  const resolveConflict = (resolution: 'local' | 'remote'): void => {
    if (!draft || !conflict) return
    editor.current?.flush()
    const remote = conflict.remote.document
    const merged = conflict.base
      ? mergeCmsDocuments(conflict.base, draft.document, remote, resolution).document
      : resolution === 'local'
        ? draft.document
        : remote
    const resolved = normalizeDocument(withCorePages(merged))
    layouts.current.merged(resolved, [
      { document: draft.document, stale: layoutsStale(draft) },
      { document: conflict.remote.document, stale: false },
    ])
    // Undo must reach the migrated remote, never its raw legacy zoom; the raw remote stays base.
    const next = new CmsDraft(
      normalizeDocument(withCorePages(remote)),
      conflict.remote.revision,
      conflict.remote.fingerprint,
      conflict.remote.document,
    )
    next.change(resolved)
    setDraft(next)
    setConflict(null)
    setNotice('Konflikten är löst i utkastet. Granska före publicering.')
    setError(null)
    setVersion((value) => value + 1)
  }
  const openHistory = async (): Promise<void> => {
    setLocked(false)
    editor.current?.flush()
    setBusy(true)
    setError(null)
    setDialog('history')
    try {
      setHistory(await cmsApi.history())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Historiken kunde inte läsas.')
    } finally {
      setBusy(false)
    }
  }

  // Automatic migrations can be recreated; author edits must be resolved before replacement.
  const restoreOffer = async (offer: TabBackup): Promise<void> => {
    const session = backups.current
    if (!session || busy || restoreInProgress.current) return
    editor.current?.flush()
    if (currentDraft.current?.hasEdits || currentConflict.current) return
    // Adoption moves the offered record before refresh reads it. Keep the receiving document
    // non-interactive throughout both steps, so accepted edits cannot be replaced by that read.
    // Block background source adoption synchronously, before any IndexedDB/Web Lock await.
    restoreInProgress.current = true
    setRestoring(true)
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if ((await session.adopt(offer)) === 'stale') {
        setNotice(OFFER_CHANGED)
        setOffers(await session.offers())
        return
      }
      // The adopted record is now this tab's only recovery copy. If loading fails, keep the
      // retry screen instead of an old editor whose next edit would overwrite that record.
      setDraft(null)
      setDialog(null)
      await refresh()
    } catch {
      setError('Utkastet kunde inte hämtas till den här fliken. Det finns kvar i listan.')
    } finally {
      restoreInProgress.current = false
      setRestoring(false)
      setBusy(false)
    }
  }
  const settleOffer = async (offer: TabBackup, exported: boolean): Promise<void> => {
    const session = backups.current
    if (!session) return
    // Download within the click; the draft is deleted only while it is still this version.
    if (exported) downloadDraft(offer.document)
    try {
      if ((await session.discard(offer)) === 'stale') setNotice(OFFER_CHANGED)
      setOffers(await session.offers())
    } catch {
      setError('Utkastet kunde inte tas bort ur listan. Försök igen.')
    }
  }

  if (!draft || restoring)
    return (
      <div class="knc-cms-studio">
        <div class="cms-loading" aria-busy={busy}>
          <span class="cms-brand-mark">BNB</span>
          <h1>
            {restoring
              ? 'Återställer utkast…'
              : error
                ? 'Studion kunde inte öppnas'
                : 'Laddar Studio…'}
          </h1>
          <p role={error && !restoring ? 'alert' : 'status'}>
            {restoring
              ? 'Hämtar utkastet. Redigeringen öppnas igen när återställningen är klar.'
              : (error ?? 'Hämtar ditt utkast och förbereder webbplatsen för redigering.')}
          </p>
          {error && !restoring && (
            <button
              class="cms-primary"
              type="button"
              disabled={busy}
              onClick={() => void refresh()}
            >
              Försök igen
            </button>
          )}
          <button type="button" disabled={restoring} onClick={onExit}>
            Tillbaka till Admin
          </button>
        </div>
      </div>
    )
  const document = draft.document
  const page =
    document.presentation.pages.find((item) => item.id === selectedPage) ??
    document.presentation.pages[0]
  if (!page) throw new Error('CMS project has no pages')
  const fontCss = cmsFontFaceCss(document.presentation.fonts, SUPABASE_URL ?? '')
  // About is composed into the homepage, so its path opens the homepage.
  const pageAt = (path: string): CmsPage | undefined =>
    document.presentation.pages.find((item) => item.path === (path === '/about' ? '/' : path))

  const importDraft = async (file: File): Promise<void> => {
    try {
      editor.current?.flush()
      const parsed = JSON.parse(await file.text()) as unknown
      const checked = await cmsApi.validate(parsed as CmsDocument)
      const next = normalizeDocument(ensureCorePages(checked.document))
      commitDraft(next)
      // An imported file says nothing about the resource data its layouts were made for.
      if (currentDraft.current?.document === next) layouts.current.unknown(next)
      setSelectedPage(next.presentation.pages[0]?.id ?? CORE_PAGE_IDS[0])
      setError(null)
      setNotice('JSON-utkastet importerades och är ännu inte publicerat.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'JSON-utkastet kunde inte importeras.')
    }
  }

  const createPage = (): void => {
    editor.current?.flush()
    if (newName.trim().length > 80) return setError('Namnet får vara högst 80 tecken.')
    const path = newPath.trim().replace(/\/+$/, '')
    if (
      !isCreatedPagePath(path) ||
      draft.document.presentation.pages.some((item) => item.path === path)
    )
      return setError('Ange en unik, giltig adress som /hemsida.')
    const id = crypto.randomUUID()
    try {
      const created = createSitePage({
        id,
        path,
        name: { sv: newName.trim() || 'Ny sida', en: newName.trim() || 'New page' },
      })
      const next = structuredClone(draft.document)
      next.presentation.pages.push(created)
      validateDocument(next)
      commitDraft(next)
    } catch (reason) {
      return setError(
        `Sidan kunde inte skapas${reason instanceof Error ? `: ${reason.message.replace(/\.$/, '')}` : ''}. Inget har ändrats; försök igen.`,
      )
    }
    setSelectedPage(id)
    setNewName('Ny sida')
    setNewPath('/hemsida')
    setDialog(null)
    setMobilePanel(null)
  }
  const editPageMetadata = (update: (page: CmsPage) => void): void => {
    editor.current?.flush()
    // The flush can replace this render's page with the latest canvas body. Metadata and header
    // changes must build on that snapshot, including when a new menu shape reloads the canvas.
    const current = currentDraft.current?.document.presentation.pages.find(
      (item) => item.id === page.id,
    )
    if (!current) return
    const next = structuredClone(current)
    update(next)
    replacePages([next])
  }
  const editMeta = (key: 'name' | 'title' | 'description', value: string): void =>
    editPageMetadata((next) => {
      next[key][lang] = value
    })

  const pageSettings = (
    <div class="cms-page-meta" inert={locked}>
      <label>
        Namn
        <input value={page.name[lang]} onInput={(e) => editMeta('name', e.currentTarget.value)} />
      </label>
      <label>
        Adress
        <input value={page.path} disabled />
      </label>
      <label>
        Titel / SEO
        <input value={page.title[lang]} onInput={(e) => editMeta('title', e.currentTarget.value)} />
      </label>
      <label>
        Beskrivning
        <CmsTextarea
          value={page.description[lang]}
          onInput={(e) => editMeta('description', e.currentTarget.value)}
        />
      </label>
      {/* Only these pages can appear in the menu, so only they offer the choice. */}
      {isMenuPage(page) && (
        <label>
          <span>
            <input
              type="checkbox"
              checked={page.inMenu}
              onChange={(e) => {
                const checked = e.currentTarget.checked
                editPageMetadata((next) => {
                  next.inMenu = checked
                })
              }}
            />{' '}
            Visa i meny
          </span>
        </label>
      )}
      {/* Fixed routes are protected by path, whatever identity an earlier Studio gave them. */}
      {isSitePage(page) && (
        <div class="cms-actions-row">
          <button
            type="button"
            onClick={() => {
              editor.current?.flush()
              const current = draft.document.presentation.pages.find((item) => item.id === page.id)
              if (!current) return
              const copy = structuredClone(current)
              copy.id = crypto.randomUUID()
              copy.path = `${current.path}-kopia`
              while (draft.document.presentation.pages.some((item) => item.path === copy.path))
                copy.path += '-kopia'
              copy.name = { sv: `${current.name.sv} kopia`, en: `${current.name.en} copy` }
              const next = structuredClone(draft.document)
              next.presentation.pages.push(copy)
              commitDraft(next)
              setSelectedPage(copy.id)
            }}
          >
            Duplicera
          </button>
          <button
            type="button"
            onClick={() => {
              editor.current?.flush()
              setDeleting(page.id)
            }}
          >
            Ta bort
          </button>
        </div>
      )}
      {deleting === page.id && (
        <ConfirmDialog
          dark={mode === 'dark'}
          title={`Ta bort ${page.name[lang] || page.path}?`}
          body="Sidan tas bort ur utkastet och ur menyn på alla andra sidor. Den försvinner från webbplatsen när du publicerar. Du kan ångra borttagningen före publicering."
          confirmLabel="Ta bort sidan"
          cancelLabel="Avbryt"
          danger
          busy={false}
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            if (!isSitePage(page)) return
            const next = structuredClone(draft.document)
            next.presentation.pages = next.presentation.pages.filter((item) => item.id !== page.id)
            setDeleting(null)
            commitDraft(next)
            setSelectedPage(CORE_PAGE_IDS[0])
          }}
        />
      )}
    </div>
  )
  const workspaceView = dialog && !['new-page', 'backup'].includes(dialog) ? dialog : null

  return (
    <div
      ref={shell}
      class="knc-cms-studio"
      data-mode={mode}
      data-workspace-view={workspaceView ?? 'page'}
      data-library-open={mobilePanel === 'library'}
      data-inspector-open={mobilePanel === 'inspector'}
    >
      <header class="cms-topbar" inert={drawerOpen}>
        <button
          class="cms-brand"
          type="button"
          title="Tillbaka till Admin"
          onClick={() => {
            editor.current?.flush()
            // Exit can unmount before the next layout effect sees this final canvas edit.
            scheduleBackup()
            onExit()
          }}
        >
          <span class="cms-brand-mark">BNB</span>
          <span>
            STUDIO<span class="cms-brand-dot">.</span>
          </span>
        </button>
        <span class="cms-document-label">
          <i />
          Din webbplats
        </span>
        <div class="cms-topbar-spacer" />
        <span class="cms-status" role="status">
          {busy
            ? 'Arbetar…'
            : draft.dirty
              ? 'Opublicerade ändringar'
              : `Publicerad · rev ${draft.revision}`}
        </span>
        <div class="cms-variants">
          <div class="cms-segment" role="group" aria-label="Språk">
            {(['sv', 'en'] as const).map((value) => (
              <button
                type="button"
                aria-pressed={lang === value}
                onClick={() => {
                  editor.current?.flush()
                  setLang(value)
                }}
              >
                {value.toUpperCase()}
              </button>
            ))}
          </div>
          <div class="cms-segment" role="group" aria-label="Tema">
            {(['light', 'dark'] as const).map((value) => (
              <button
                type="button"
                aria-pressed={mode === value}
                onClick={() => {
                  editor.current?.flush()
                  setMode(value)
                }}
              >
                {value === 'light' ? 'Ljus' : 'Mörk'}
              </button>
            ))}
          </div>
        </div>
        <a class="cms-visit-site" href="/" target="_blank" rel="noopener noreferrer">
          Visa webbplats <CmsIcon name="external" />
        </a>
        <button
          type="button"
          class="cms-publish cms-primary"
          aria-label="Publicera"
          disabled={busy || Boolean(conflict) || !draft.dirty}
          onClick={() => void publish()}
        >
          <CmsIcon name="check" />
          <span>{busy ? 'Arbetar…' : 'Publicera'}</span>
        </button>
      </header>
      {notice && !error && (
        <div class="cms-notice cms-notice-info" role="status" inert={drawerOpen}>
          <CmsIcon name="info" />
          <span>{notice}</span>
          <button type="button" aria-label="Stäng meddelande" onClick={() => setNotice(null)}>
            <CmsIcon name="close" />
          </button>
        </div>
      )}
      {unresolvedZoom.length > 0 && (
        <div class="cms-notice" role="alert" inert={drawerOpen}>
          <CmsIcon name="info" />
          <span>
            Barberarremsan i Om oss har en äldre zoom ({unresolvedZoom.join(', ')}) som inte kan
            räknas om till kortbredd och lämnar tomrum i karusellen på mobilen. Välj remsan och
            varje kort i mobilvyn, skriv zoom under Avancerad CSS med tomt värde och tryck Tillämpa.
            Ändra sedan storleken igen.
          </span>
        </div>
      )}
      {error && dialog !== 'new-page' && dialog !== 'backup' && (
        <div class="cms-notice" role="alert" inert={drawerOpen}>
          <CmsIcon name="info" />
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            Stäng
          </button>
        </div>
      )}
      {conflict && (
        <div class="cms-notice cms-conflict-notice" role="alert" inert={drawerOpen}>
          <span>Publicering är blockerad tills konflikten är löst.</span>
          <button type="button" onClick={() => resolveConflict('local')}>
            Behåll mina konfliktändringar
          </button>
          <button type="button" onClick={() => resolveConflict('remote')}>
            Använd serverns konfliktändringar
          </button>
        </div>
      )}
      {offers.length > 0 && dialog !== 'backup' && (
        <div class="cms-notice cms-notice-info" role="status" inert={drawerOpen}>
          <CmsIcon name="backup" />
          <span>
            {offers.length === 1
              ? 'Ett opublicerat utkast från en stängd flik finns kvar.'
              : `${offers.length} opublicerade utkast från stängda flikar finns kvar.`}
          </span>
          <button
            type="button"
            onClick={() => {
              editor.current?.flush()
              setDialog('backup')
            }}
          >
            Visa utkast
          </button>
        </div>
      )}
      {sourceFailure && (
        <div class="cms-notice" role="alert" inert={drawerOpen}>
          <CmsIcon name="info" />
          <span>
            Fler redigeringsvyer kunde inte förberedas. Dina befintliga sidor går fortfarande att
            redigera. {sourceFailure}
          </span>
          <button type="button" onClick={() => setSourceAttempt((value) => value + 1)}>
            Försök igen
          </button>
        </div>
      )}
      <div class="cms-workspace">
        <aside
          id="cms-library"
          class="cms-library"
          aria-label="Sidor och resurser"
          role={libraryModal ? 'dialog' : undefined}
          aria-modal={libraryModal ? true : undefined}
          tabIndex={-1}
          inert={compact && mobilePanel === 'inspector'}
        >
          <div class="cms-library-heading">
            <h2>Din webbplats</h2>
            <button
              type="button"
              class="cms-panel-close"
              aria-label="Stäng panel"
              onClick={() => setMobilePanel(null)}
            >
              <CmsIcon name="close" />
            </button>
          </div>
          <div class="cms-library-tabs" role="group" aria-label="Bibliotek">
            <button type="button" aria-pressed={!workspaceView} onClick={() => setDialog(null)}>
              Sidor
            </button>
            <button
              type="button"
              aria-pressed={workspaceView === 'resources'}
              onClick={() => {
                editor.current?.flush()
                setResourceDestination(null)
                setDialog('resources')
                setMobilePanel(null)
              }}
            >
              Resurser
            </button>
          </div>
          <input
            class="cms-page-search"
            type="search"
            aria-label="Sök sidor"
            placeholder="Hitta en sida…"
            value={pageQuery}
            onInput={(event) => setPageQuery(event.currentTarget.value)}
          />
          <nav class="cms-page-list" aria-label="Sidor">
            {document.presentation.pages
              .filter((item) => item.path !== '/about')
              .filter((item) =>
                `${item.name[lang]} ${item.path}`
                  .toLocaleLowerCase()
                  .includes(pageQuery.toLocaleLowerCase()),
              )
              .map((item) => (
                <>
                  {item.path === '/privacy' && (
                    <div class="cms-library-group">Informationssidor</div>
                  )}
                  <button
                    type="button"
                    class={item.id === page.id && !workspaceView ? 'is-active' : ''}
                    aria-current={item.id === page.id && !workspaceView ? 'page' : undefined}
                    onClick={() => {
                      editor.current?.flush()
                      setSelectedPage(item.id)
                      setDialog(null)
                      setMobilePanel(null)
                    }}
                  >
                    <CmsIcon name={item.path === '/' ? 'home' : 'page'} />
                    <span>{item.name[lang] || item.path}</span>
                    <i />
                  </button>
                </>
              ))}
            {!document.presentation.pages.some((item) =>
              `${item.name[lang]} ${item.path}`.toLowerCase().includes(pageQuery.toLowerCase()),
            ) && (
              <div class="cms-search-empty" role="status">
                <CmsIcon name="search" />
                <strong>Ingen sida hittades</strong>
                <p>Prova ett annat namn eller en adress.</p>
                <button type="button" onClick={() => setPageQuery('')}>
                  Rensa sökning
                </button>
              </div>
            )}
          </nav>
          <div class="cms-sidebar-bottom">
            <button
              type="button"
              class="cms-add-page"
              aria-label="Skapa ny sida"
              disabled={locked}
              onClick={() => {
                editor.current?.flush()
                setError(null)
                setDialog('new-page')
              }}
            >
              <CmsIcon name="plus" /> Ny sida
            </button>
            <button
              type="button"
              class={workspaceView === 'theme' ? 'is-active' : ''}
              aria-label="Webbplatsens stil"
              onClick={() => {
                editor.current?.flush()
                setMobilePanel(null)
                setDialog('theme')
                setLocked(false)
              }}
            >
              <CmsIcon name="palette" />
              <span>Webbplatsens stil</span>
            </button>
            <button
              type="button"
              class={workspaceView === 'business' ? 'is-active' : ''}
              onClick={(event) => {
                event.currentTarget.focus()
                editor.current?.flush()
                setMobilePanel(null)
                setDialog('business')
                setLocked(false)
              }}
            >
              <CmsIcon name="business" /> Företag & SEO
            </button>
            <button
              type="button"
              class={workspaceView === 'email' ? 'is-active' : ''}
              onClick={(event) => {
                event.currentTarget.focus()
                editor.current?.flush()
                setMobilePanel(null)
                setDialog('email')
                setLocked(false)
              }}
            >
              <CmsIcon name="mail" /> Mejl
            </button>
            <button
              type="button"
              onClick={() => {
                editor.current?.flush()
                setDialog('backup')
                setMobilePanel(null)
              }}
            >
              <CmsIcon name="backup" /> Utkast & backup
            </button>
          </div>
        </aside>
        <main class="cms-canvas-shell" inert={libraryModal}>
          <div class="cms-canvas-toolbar" inert={drawerOpen || Boolean(workspaceView)}>
            <div class="cms-canvas-breadcrumb">
              <strong>{page.name[lang]}</strong>
              <span>{page.path}</span>
            </div>
            <div class="cms-device-controls">
              <div class="cms-segment">
                {(['Desktop', 'Mobile'] as const).map((value) => (
                  <button
                    type="button"
                    aria-label={value === 'Desktop' ? 'Dator' : 'Mobil'}
                    title={value === 'Desktop' ? 'Dator · 1440 px' : 'Mobil · 390 px'}
                    aria-pressed={device === value && !compare}
                    onClick={() => {
                      editor.current?.flush()
                      setNarrowDesktop(false)
                      setDevice(value)
                    }}
                  >
                    <CmsIcon name={value === 'Desktop' ? 'desktop' : 'mobile'} />
                    <span>{value === 'Desktop' ? 'Dator' : 'Mobil'}</span>
                  </button>
                ))}
              </div>
              {device === 'Desktop' && (
                <button
                  type="button"
                  aria-pressed={narrowDesktop && !locked}
                  disabled={locked}
                  title="Dator · 820 px"
                  onClick={() => {
                    editor.current?.flush()
                    setNarrowDesktop((value) => !value)
                  }}
                >
                  Smal dator
                </button>
              )}
              <button
                type="button"
                aria-pressed={compare}
                disabled={locked}
                onClick={() => {
                  editor.current?.flush()
                  setCompare((value) => !value)
                }}
              >
                <CmsIcon name="compare" />
                <span>Jämför</span>
              </button>
            </div>
            <div class="cms-zoom-controls">
              <button
                type="button"
                disabled={locked}
                aria-label="Zooma ut"
                onClick={() => setZoom(Math.max(30, zoom - 10))}
              >
                <CmsIcon name="minus" />
              </button>
              <span>{locked ? 'Förhandsvisning' : `${zoom}%`}</span>
              <button
                type="button"
                disabled={locked}
                aria-label="Zooma in"
                onClick={() => setZoom(Math.min(120, zoom + 10))}
              >
                <CmsIcon name="plus" />
              </button>
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  const nextZoom = editor.current?.fit()
                  if (nextZoom !== undefined) setZoom(nextZoom)
                }}
                aria-label="Anpassa vyn"
                title="Anpassa vyn till arbetsytan"
              >
                <CmsIcon name="fit" />
              </button>
            </div>
          </div>
          {pageScenes(page.path).length > 0 && (
            <div class="cms-scene-bar" inert={drawerOpen || Boolean(workspaceView)}>
              <label>
                Visa i editorn{' '}
                <select
                  aria-label="Visa i editorn"
                  value={scene}
                  onChange={(event) => {
                    editor.current?.flush()
                    setScene(event.currentTarget.value as CmsScene)
                  }}
                >
                  {pageScenes(page.path).map((item) => (
                    <option
                      key={item.id}
                      value={item.id}
                      disabled={
                        item.id !== 'default' &&
                        !page.content[lang].html.includes(`data-knc-surface="${item.id}"`)
                      }
                    >
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              {scene !== 'default' && <span>Exempeldata · inga bokningar eller mejl skickas</span>}
              {sourceLoading && <span role="status">Förbereder fler redigeringsvyer…</span>}
            </div>
          )}
          <div
            class="cms-editor-wrap"
            inert={Boolean(workspaceView)}
            aria-hidden={workspaceView ? true : undefined}
          >
            <CmsEditorBoundary contextKey={`${page.id}:${lang}:${mode}`}>
              <CmsEditor
                active={!workspaceView && !locked}
                scene={scene}
                onClosePanel={() => setMobilePanel(null)}
                inspectorModal={compact && mobilePanel === 'inspector'}
                pageSettings={pageSettings}
                page={page}
                lang={lang}
                mode={mode}
                device={device}
                narrowDesktop={narrowDesktop}
                compare={compare}
                zoom={zoom}
                locked={locked}
                preview={preview?.document ?? null}
                presentation={document.presentation}
                draft={document}
                onOpenResources={(destination) => {
                  editor.current?.flush()
                  setResourceDestination(destination)
                  setMobilePanel(null)
                  setDialog('resources')
                }}
                onOpenPage={(path) => {
                  editor.current?.flush()
                  setSelectedPage(pageAt(path)?.id ?? CORE_PAGE_IDS[0])
                }}
                onNavigate={(path, nextLang, nextMode) => {
                  const next = pageAt(path)
                  if (!next) return
                  editor.current?.flush()
                  setSelectedPage(next.id)
                  setLang(nextLang)
                  setMode(nextMode)
                }}
                assets={resources}
                fontCss={fontCss}
                tab={tab}
                onTab={setTab}
                onZoom={setZoom}
                onChange={replacePages}
                onReady={(value) => {
                  editor.current = value
                }}
                onError={setError}
              />
            </CmsEditorBoundary>
          </div>
          {workspaceView && (
            <CmsWorkspaceView kind={workspaceView} onClose={() => setDialog(null)}>
              {dialog === 'theme' ? (
                <ThemePanel
                  mode={mode}
                  onMode={setMode}
                  document={draft.document}
                  onChange={(next) => commitDraft(next)}
                  lang={lang}
                  fontCss={fontCss}
                />
              ) : dialog === 'business' ? (
                <BusinessPanel document={draft.document} onChange={(next) => commitDraft(next)} />
              ) : dialog === 'email' ? (
                <EmailPanel
                  assets={resources}
                  document={draft.document}
                  lang={lang}
                  onChange={(next) => commitDraft(next)}
                />
              ) : dialog === 'history' ? (
                <HistoryPanel
                  history={history}
                  revision={draft.revision}
                  lang={lang}
                  mode={mode}
                  device={device}
                  onError={setError}
                  onRestore={(old) => {
                    const active = currentDraft.current
                    if (!active) return
                    const restored = restoreRevision(old, active.document)
                    const before = active.document
                    commitDraft(completeCorePages(restored.document))
                    // The restored layouts are the old revision's, made for its resource data.
                    if (active.document !== before) layouts.current.captured(active.document, old)
                    if (restored.reconciled)
                      setNotice(
                        'Personalen har ändrats sedan den versionen. Barberare som slutat togs bort och nya behölls som de är nu.',
                      )
                    setDialog(null)
                  }}
                />
              ) : (
                <CmsResources
                  {...(resourceDestination ? { initialDestination: resourceDestination } : {})}
                  onAssigned={() => {
                    if (
                      resourceDestination?.purpose === 'profile' ||
                      resourceDestination?.purpose === 'logo'
                    )
                      setDialog(null)
                  }}
                  assets={resources}
                  document={draft.document}
                  onAssets={setResources}
                  onDocument={commitResourceDraft}
                  onError={setError}
                />
              )}
            </CmsWorkspaceView>
          )}
        </main>
        <button
          type="button"
          class="cms-backdrop"
          aria-hidden="true"
          tabIndex={-1}
          onClick={() => setMobilePanel(null)}
        />
      </div>

      <footer class="cms-bottom" aria-label="Redigeringsverktyg" inert={drawerOpen}>
        <nav class="cms-mobile-tools" aria-label="Mobilverktyg">
          <button
            type="button"
            aria-expanded={mobilePanel === 'library'}
            aria-controls="cms-library"
            onClick={(event) => {
              panelOpener.current = event.currentTarget
              setMobilePanel((value) => (value === 'library' ? null : 'library'))
            }}
          >
            <CmsIcon name="page" />
            <span>Sidor</span>
          </button>
          <button
            type="button"
            aria-expanded={mobilePanel === 'inspector'}
            aria-controls="cms-inspector"
            disabled={Boolean(workspaceView) || locked}
            onClick={(event) => {
              panelOpener.current = event.currentTarget
              setMobilePanel((value) => (value === 'inspector' ? null : 'inspector'))
            }}
          >
            <CmsIcon name="sliders" />
            <span>Design</span>
          </button>
        </nav>
        <button
          type="button"
          onClick={() => {
            editor.current?.flush()
            if (draft.undo()) setVersion((v) => v + 1)
          }}
        >
          <CmsIcon name="undo" />
          <span>Ångra</span>
        </button>
        <button
          type="button"
          onClick={() => {
            editor.current?.flush()
            if (draft.redo()) setVersion((v) => v + 1)
          }}
        >
          <CmsIcon name="redo" />
          <span>Gör om</span>
        </button>

        <button type="button" disabled={!draft.hasEdits} class="cms-revert" onClick={revertDraft}>
          <CmsIcon name="history" />
          <span>Återställ</span>
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.focus()
            void openHistory()
          }}
        >
          <CmsIcon name="history" />
          <span>Historik</span>
        </button>
        <button
          type="button"
          aria-pressed={locked}
          disabled={busy}
          onClick={async () => {
            editor.current?.flush()
            if (locked) {
              setLocked(false)
              return
            }
            const candidate = draft.document
            setBusy(true)
            setError(null)
            try {
              const checked = await cmsApi.validate(candidate)
              if (candidate !== draft.document) {
                setError('Utkastet ändrades medan förhandsvisningen laddades. Öppna den igen.')
                return
              }
              setPreview({ source: candidate, document: checked.document })
              setLocked(true)
            } catch (reason) {
              setError(
                reason instanceof Error ? reason.message : 'Förhandsvisningen kunde inte öppnas.',
              )
            } finally {
              setBusy(false)
            }
          }}
        >
          <CmsIcon name={locked ? 'edit' : 'eye'} />
          <span>{locked ? 'Lås upp' : 'Lås vy'}</span>
        </button>
      </footer>
      {(dialog === 'new-page' || dialog === 'backup') && (
        <CmsModal
          onClose={() => setDialog(null)}
          title={dialog === 'new-page' ? 'Ny sida' : 'Utkast & backup'}
          footer={
            <>
              <button type="button" onClick={() => setDialog(null)}>
                Avbryt
              </button>
              {dialog === 'new-page' && (
                <button type="button" class="cms-primary" onClick={createPage}>
                  Skapa sida
                </button>
              )}
            </>
          }
        >
          {error && (
            <div class="cms-notice" role="alert">
              {error}
              <button type="button" onClick={() => setError(null)}>
                Stäng meddelande
              </button>
            </div>
          )}
          {dialog === 'new-page' ? (
            <div class="cms-domain-panel">
              <h2>En ny del av webbplatsen</h2>
              <p>
                Sidan får webbplatsens sidhuvud med logotyp och meny. Sidhuvudet följer alltid
                startsidan; du redigerar sidans innehåll under det.
              </p>
              <label>
                Sidnamn
                <input
                  autoFocus
                  maxLength={80}
                  value={newName}
                  onInput={(event) => setNewName(event.currentTarget.value)}
                />
              </label>
              <label>
                Adress
                <input
                  maxLength={100}
                  value={newPath}
                  onInput={(event) => setNewPath(event.currentTarget.value)}
                  placeholder="/exempel"
                />
              </label>
            </div>
          ) : (
            <div class="cms-backup-panel">
              <h2>Ditt utkast, sparat hos dig.</h2>
              <p>
                Opublicerade ändringar återställs automatiskt på den här enheten. Exportera en kopia
                innan du byter dator. Publicerade versioner finns i Historik.
              </p>
              <div class="cms-actions-row">
                <button
                  class="cms-mobile-revert"
                  type="button"
                  disabled={!draft.hasEdits}
                  onClick={() => {
                    revertDraft()
                    setDialog(null)
                  }}
                >
                  Återställ
                </button>
                <button
                  type="button"
                  onClick={() => {
                    editor.current?.flush()
                    downloadDraft(draft.document)
                  }}
                >
                  Export
                </button>
                <button
                  type="button"
                  class="cms-import-button"
                  onClick={() => importInput.current?.click()}
                >
                  Import
                </button>
                <input
                  ref={importInput}
                  type="file"
                  accept="application/json,.json"
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    if (file) void importDraft(file)
                    event.currentTarget.value = ''
                  }}
                />
              </div>
              {offers.length > 0 && (
                <section class="cms-backup-offers" aria-label="Utkast från stängda flikar">
                  <h3>Utkast från stängda flikar</h3>
                  {(draft.hasEdits || conflict) && (
                    <p>
                      Publicera eller återställ ändringarna i den här fliken innan du fortsätter med
                      ett annat utkast. Vill du behålla en kopia, välj Export och sedan Återställ.
                    </p>
                  )}
                  <ul>
                    {offers.map((offer) => {
                      const template = isInventedSite(offer.document)
                      const label = `${template ? 'Äldre mallutkast' : 'Utkast'} från ${new Date(offer.savedAt).toLocaleString('sv-SE')}`
                      return (
                        <li key={offer.tab} class="cms-actions-row" aria-label={label}>
                          <span>{label}</span>
                          {!template && (
                            <button
                              type="button"
                              disabled={busy || draft.hasEdits || Boolean(conflict)}
                              onClick={() => void restoreOffer(offer)}
                            >
                              Fortsätt här
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void settleOffer(offer, true)}
                          >
                            Exportera
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void settleOffer(offer, false)}
                          >
                            Kasta
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )}
            </div>
          )}
        </CmsModal>
      )}
    </div>
  )
}
