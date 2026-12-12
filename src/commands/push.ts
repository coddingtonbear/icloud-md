import { randomBytes, randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveFolderAccount } from "../auth/folderAuth.js";
import { planFolderCreates } from "../notes/folderCreate.js";
import { buildFolderCreateFields } from "../notes/encodeFolderRecord.js";
import type { IcloudSession } from "../session.js";
import type { SyncNotice } from "../progress.js";
import {
  createFolderRecord,
  createNoteRecord,
  createZoneRecord,
  lookupRecords,
  noteZone,
  updateNoteRecord,
  updateRecords,
  type CloudKitRecord,
  type NoteZone,
  type RecordUpdate,
} from "../cloudkit/databaseClient.js";
import { readBaseCopy, writeBaseCopy } from "../notes/baseCopy.js";
import { writeCloneState, type CloneState, type CloneStateNoteEntry, type TitleMode } from "../notes/cloneState.js";
import { migrationReporter, openVault } from "../notes/vaultMigrations.js";
import { pendingRenameTarget, settlePendingRenames } from "../notes/pendingRename.js";
import {
  NOTE_ID_KEY,
  NOTE_TITLE_KEY,
  readNoteId,
  readNoteTitle,
  readNoteTitleKey,
  setNoteId,
  type NoteTitleKey,
} from "../notes/noteIdFrontmatter.js";
import { carriedTitleSpelling, representabilityProblem, titleIsRepresentable } from "../notes/titleFilename.js";
import { resolveNoteIds } from "../notes/noteIdPairing.js";
import { listUntrackedMarkdownFiles } from "../notes/untrackedFiles.js";
import { classifyNoteRecord, storesTextAsAsset, TEXT_AS_ASSET_REASON, type NoteDecodeResult } from "../notes/decodeNoteRecord.js";
import { CorruptStateFileError, NotClonedDirectoryError, NotesUnavailableError } from "../errors.js";
import { buildNoteCreateFields, buildNoteMoveFields, buildNoteTrashFields, buildNoteUpdateFields } from "../notes/encodeNoteRecord.js";
import { noteDirOf, stateDirIndex, type StateDirInfo } from "../notes/folderLayout.js";
import { lineAbove, planEmbedRepresentations } from "../notes/embedPushEdit.js";
import { isEnoent } from "../fsUtil.js";
import { hasConflictMarkers, mergeNoteVersions } from "../notes/mergeConflict.js";
import { decodeNoteEmbedSlots, hasAttachmentReference, isTableUti, OBJECT_REPLACEMENT_CHARACTER, TABLE_UTI, type EmbedSlot } from "../notes/noteAttachments.js";
import { findMarkdownTableBlocks } from "../notes/markdownTable.js";
import { attachNewTableEmbeds, buildNewTableDocument, tableAttachmentCreateFields } from "../notes/tableCreate.js";
import { hasEmbedMarker, hasUnknownContentMarker } from "../notes/unknownContent.js";
import { readLocalNote } from "../notes/localFileState.js";
import { recordEpoch } from "../notes/noteEpoch.js";
import { applyNoteFileTimes, modificationDateOf } from "../notes/noteTimestamps.js";
import { countUnchangedNotes, serializePlanEntry, stripFilePrefix, type PlanEntry, type SerializedPlanEntry } from "../notes/pushPlan.js";
import { decodeNoteFormat, formatsRoundTripEqual, type FormatParagraph } from "../notes/noteFormat.js";
import { compressNoteDocument, decodeNoteBodyText, decodeNoteString, decompressNoteDocument } from "../notes/noteText.js";
import { joinFrontmatter, splitFrontmatter } from "../notes/frontmatter.js";
import { parseNoteMarkdown, type ParseNoteMarkdownResult } from "../notes/parseNoteMarkdown.js";
import { readsBackFaithfully } from "../notes/renderNoteMarkdown.js";
import {
  restoreTitleParagraphText,
  splitTitleParagraph,
  titleFromNoteFileName,
  titleParagraphFromFilename,
} from "../notes/noteTitleParagraph.js";
import { reconcileNoteFormat } from "../notes/formatReconcile.js";
import { prepareTableAttachmentUpdate } from "../notes/tablePushEdit.js";
import { historyRecordNames } from "../notes/trackedFile.js";
import { recordVersion } from "../notes/versionHistory.js";
import { applyLocalNoteDeletion, isInTrash, isPurged, rememberTrashedNote } from "./delete.js";
import {
  applyTextEdit,
  buildInitialNoteDocument,
  computeSplices,
  encodeNoteDocument,
  noteDocumentRoundTrips,
  parseNoteDocument,
  validateDocumentInvariants,
} from "../notes/noteDocument.js";

const PRIVATE_NOTES_ZONE = { zoneName: "Notes" };

/**
 * Why an edit to this tracked shared note can't be pushed, or undefined
 * when it can. Notes *inside* a shared folder are editable when the share's
 * stored permission allows it (unknown permission - e.g. state written
 * before the permission field existed - is attempted and left to the
 * server, whose rejection is benign); individually-shared notes loose in a
 * sharer's home stay read-only - probably the same wire shape, but unproven,
 * and their per-note share permission isn't tracked. Exported for `revert`,
 * which is the same kind of remote write and applies the same policy.
 */
export function sharedNoteWriteRefusal(state: CloneState, entry: CloneStateNoteEntry): string | undefined {
  if (entry.sharedZoneOwner === undefined) {
    return undefined;
  }
  const folder = entry.folderRecordName !== undefined ? state.folders?.[entry.folderRecordName] : undefined;
  if (folder === undefined || folder.sharedZoneOwner !== entry.sharedZoneOwner) {
    return "individually-shared notes can't be edited yet - only notes inside a shared folder can";
  }
  if (folder.permission === "READ_ONLY") {
    return "this shared folder is read-only for you - the server would reject the edit";
  }
  return undefined;
}

export interface PushOptions {
  /** Report what would be pushed without sending anything or touching state. */
  dryRun?: boolean;
  /** Routes any headless-recovery login status messages; defaults to staying silent (see `resolveFolderAccount`). */
  onLoginStatus?: (message: string) => void;
  /** Turn Markdown pipe tables in an edited note into real Notes tables, when
   * the note has no existing table they could be edits of (see tableCreate.ts). */
  createTables?: boolean;
  /** Delete a Notes table whose Markdown table was removed from the note
   * (marks its Attachment `Deleted: 1`, as Apple's client does). */
  deleteTables?: boolean;
}

/** A planned entry plus (for a real, non-dry-run push) what actually
 * happened when it executed - `outcome` is absent for a dry run, since
 * nothing executes, and absent for a plan entry with no `execute` (already
 * refused/conflicting at plan time). */
export interface PushEntryResult extends SerializedPlanEntry {
  outcome?: ExecuteOutcome;
}

export interface PushResult {
  dryRun: boolean;
  /** Count of entries whose `resolution` was "ready" and whose `execute`
   * reported success - absent for a dry run. */
  pushed?: number;
  entries: PushEntryResult[];
  /** Tracked notes the plan left untouched - the "N other notes match the
   * last pull." figure on the dry-run preview screen. */
  unchanged: number;
  /** Plan-level warnings that aren't about one entry - see
   * `BuildPushPlanResult.notices`. */
  notices: SyncNotice[];
}

interface PushCandidate {
  recordName: string;
  entry: CloneStateNoteEntry;
  /** The note body only - the local-only frontmatter envelope (if any) has
   * already been split off and is carried separately in `frontmatter`. */
  localText: string;
  /** The local-only frontmatter envelope stripped from the working file,
   * re-attached verbatim if a remote-merge rewrites the file (see the
   * `mergeNoteVersions` path below). Empty string when the file has none. */
  frontmatter: string;
  /** `apple-note-title` from that envelope, in a filename-as-title vault:
   * the title the file asks this note to have. Undefined whenever the file
   * states none, which is the common case - the file name says it instead -
   * except when the file has just dropped a key the last sync recorded:
   * then it's the file name's title, which the removal asks for. */
  requestedTitle?: string | undefined;
  /** What state records as `frontmatterTitle` once the title is settled:
   * the `apple-note-title` the file actually carries, so a removed key leaves
   * nothing behind to be read as a request again - or, for a key that can't
   * be read, what state already said. See `titleKeyIntent`. */
  statedTitle?: string | undefined;
  /** The body matches the base copy - this is a candidate solely because its
   * `apple-note-title` isn't the one state recorded, so the plan may settle
   * it against the live title alone (and refuse a shared note only if a
   * retitle is genuinely being requested). */
  titleOnly: boolean;
}

interface PushSummary {
  conflicts: string[];
  refused: string[];
}

type OkNoteRecordResult = Extract<NoteDecodeResult, { status: "ok" }>;

/** What one candidate resolves to before any network write: the record
 * update(s) to submit atomically, plus which of them is the Note record's
 * own text (if any) - needed after a successful push to update local
 * state/file-time metadata the same way the plain-text-only path always did. */
/**
 * Phase two of creating a note that has Markdown tables: the edit path's own
 * table creation, run against the record the create just returned. Same gates,
 * same order as an edit (Attachment records first, then the note update).
 */
async function addTablesToCreatedNote(
  session: IcloudSession,
  ckdatabasewsUrl: string,
  dsid: string,
  zone: NoteZone,
  targetDir: string,
  record: CloudKitRecord,
  entry: CloneStateNoteEntry,
  localText: string,
  replicaId: Uint8Array,
  modificationDateMs: number,
  titleMode: TitleMode,
): Promise<{ ok: true; recordChangeTag: string } | { ok: false; reason: string }> {
  const summary: PushSummary = { conflicts: [], refused: [] };
  const prepared = await prepareUpdate(
    session,
    ckdatabasewsUrl,
    dsid,
    zone,
    targetDir,
    record,
    entry,
    localText,
    new Set(),
    replicaId,
    modificationDateMs,
    titleMode,
    summary,
    undefined,
    { create: true, delete: false },
  );
  if (!prepared || !prepared.creates?.length || !prepared.noteTextUpdated) {
    return { ok: false, reason: summary.refused[0] ?? summary.conflicts[0] ?? "no table to place" };
  }
  for (const create of prepared.creates) {
    const created = await createZoneRecord(create.recordType, session, ckdatabasewsUrl, dsid, zone.database, zone.zoneID, create.recordName, create.fields);
    if (!created.ok) {
      return { ok: false, reason: `server refused a table: ${created.serverErrorCode}` };
    }
  }
  const results = await updateRecords(session, ckdatabasewsUrl, dsid, zone.database, zone.zoneID, prepared.updates);
  const noteResult = results[0];
  if (!noteResult?.ok || results.some((r) => !r.ok)) {
    return { ok: false, reason: "server rejected the note update that places the tables" };
  }
  return { ok: true, recordChangeTag: noteResult.record.recordChangeTag ?? "" };
}

/** How many real Notes tables `pull` tracks for a note. */
function trackedTableCount(state: CloneState, recordName: string): number {
  return Object.values(state.tableAttachments ?? {}).filter((table) => table.noteRecordName === recordName).length;
}

function tableRemark(prepared: PreparedCandidate): string | undefined {
  const created = prepared.creates?.length ?? 0;
  const deleted = prepared.updates.filter((u) => u.recordType === "Attachment" && u.fields.Deleted !== undefined).length;
  const parts = [created ? `creates ${created} table(s)` : "", deleted ? `deletes ${deleted} table(s)` : ""].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/** A record to create before a candidate's updates (a new table's Attachment). */
interface RecordCreate {
  recordName: string;
  recordType: string;
  fields: Record<string, { value: unknown }>;
}

interface PreparedCandidate {
  /** Created first, one by one, before `updates` - so the note never points
   * at an attachment that doesn't exist yet. */
  creates?: RecordCreate[] | undefined;
  updates: RecordUpdate[];
  noteTextUpdated: boolean;
  /** The new title this update carries, when an `apple-note-title` asked for
   * one the note didn't already have - what the plan entry's remark reports.
   * Undefined for the ordinary content update, which changes no title. */
  retitledTo?: string | undefined;
}

/** What actually happened when an `ExecutablePlanEntry.execute` ran: whether
 * the write succeeded, and a human-readable description of the outcome (a
 * success message, or the server's rejection detail) - the CLI layer renders
 * this rather than `execute` printing it directly, so `push` stays usable as
 * a library and `--json` can report it structurally. */
export interface ExecuteOutcome {
  succeeded: boolean;
  message: string;
}

/** A `PlanEntry` plus (for anything `buildPushPlan` can actually act on) the
 * closure that does so. `status` only ever reads the `PlanEntry` fields;
 * `push` additionally invokes `execute` for every entry that has one. The
 * closure's return value is the *actual* outcome (a live write can still be
 * rejected after planning said "ready") - callers must use it rather than
 * the entry's `resolution` to decide whether something genuinely happened. */
export interface ExecutablePlanEntry extends PlanEntry {
  execute?: () => Promise<ExecuteOutcome>;
}

export interface BuildPushPlanResult {
  state: CloneState;
  entries: ExecutablePlanEntry[];
  /** Things worth telling the user that aren't about one plan entry - e.g. a
   * file carrying an id from some other vault, which pushes fine as a new
   * note but shouldn't do so silently. */
  notices: SyncNotice[];
}

/**
 * Classifies every locally-relevant file into a create/update/delete plan
 * entry, running every live (network) check the way `push --dry-run` always
 * has - staleness, round-trip, attachment safety - without submitting any
 * write. Shared by `runPush` (which additionally executes the `ready`
 * entries) and `runStatus` (which only renders), so the two can't drift
 * apart - see the "Push becomes the full reconciler" project notes.
 *
 * Login/network access is skipped entirely when there's nothing that needs
 * it (no tracked note is missing, modified, or asking for a new title via
 * `apple-note-title`, and no untracked file passed the local creation
 * gates). A title request needs the network even when the body is clean:
 * whether it differs from the note's current title is only answerable
 * against the live record.
 */
export async function buildPushPlan(
  targetDir: string,
  options: {
    onLoginStatus?: ((message: string) => void) | undefined;
    createTables?: boolean | undefined;
    deleteTables?: boolean | undefined;
  } = {},
): Promise<BuildPushPlanResult> {
  const state = await openVault(targetDir, migrationReporter(options.onLoginStatus));
  if (!state) {
    throw new NotClonedDirectoryError(targetDir);
  }

  // Before any path is read as evidence of anything: a file a
  // `--defer-renames` consumer has already moved is not a mystery move to be
  // pushed back to iCloud as a retitle, it is a rename this vault asked for.
  // Settling first turns it into an ordinary tracked note sitting at its
  // tracked path, so none of the machinery below has to know about it. Push
  // never *performs* a deferred rename - that is the consumer's job, and
  // `pull` is the escape hatch when nobody does it.
  //
  // `planningMutatedState` means the plan rewrote tracked state and so must
  // be persisted even by callers that never execute anything (`status`, an
  // all-conflict `push`): settling here, and the eager remote-merge path
  // advancing recordChangeTags below. Leaving a tag stale while the base
  // copy and file had already been rewritten is what silently stranded local
  // edits (dev log 2026-07-29).
  let planningMutatedState = (await settlePendingRenames(targetDir, state.notes, { perform: false, titleMode: state.titleMode })).changed;

  const entries: ExecutablePlanEntry[] = [];
  const dirIndex = stateDirIndex(state);
  // In a filename-as-title vault every working file holds the note's *body*
  // only, so every path from local markdown to a note document has to put the
  // title paragraph back before the text is spliced or the formatting
  // reconciled - see `restoreStrippedTitle` (the update and embed paths),
  // the create path's own reconstruction, and `prepareRetitle` for the
  // rename that changes a title rather than restoring one.
  const titleMode = state.titleMode === "filename" ? "filename" : "in-body";
  // Every working file in this vault holds the note's body alone, so its
  // frontmatter envelope has to be split with that in mind - a body there can
  // legitimately begin with a blank line or a `---` thematic break.
  const filenameAsTitle = titleMode === "filename";
  const notices: SyncNotice[] = [];

  // Renames still outstanding, listed before everything else because they're
  // the one thing in this plan the *reader* has to do. They are shown rather
  // than acted on, and rather than refused: the stale name is harmless to
  // push (a tracked note's title always comes from the live record), so
  // blocking its content from syncing would cost something and protect
  // nothing. A note can appear here and again below as a real change; that's
  // two true statements about one file, not a double count.
  for (const entry of Object.values(state.notes)) {
    const target = pendingRenameTarget(entry);
    if (target === undefined) {
      continue;
    }
    entries.push({
      kind: "rename",
      file: entry.file,
      pendingRename: target,
      resolution: "conflict",
      reason: 'rename deferred by a previous pull and not yet performed - rename it, or run "pull" to have icloud-md do it',
    });
  }

  const untracked: {
    file: string;
    localText: string;
    noteId?: string | undefined;
    /** `apple-note-title`, present only on a note whose title a file name
     * can't hold - where it outranks the name as the note's real title. */
    noteTitle?: string | undefined;
    /** The same key read strictly enough to tell a removal from a key that
     * can't be read - what a move needs to honor a dropped title. */
    noteTitleKey: NoteTitleKey;
  }[] = [];
  const markdownFiles = await listUntrackedMarkdownFiles(targetDir, state.notes, state.attachments);
  // `attachments/` is reserved for attachment files, so a note put there is
  // never pushed - but it shouldn't look, from status or push, as though it
  // had been. One notice for all of them: some tools keep markdown there on
  // purpose (Excalidraw drawings, say), and a line per file would bury
  // everything else `status` has to say.
  const strays = markdownFiles.inAttachmentDirs;
  if (strays.length > 0) {
    notices.push({
      level: "warn",
      message:
        `${strays.length === 1 ? "1 markdown file is" : `${strays.length} markdown files are`} inside an ` +
        `"attachments" directory, which holds attachment files only, so ${strays.length === 1 ? "it isn't" : "they aren't"} ` +
        `pushed - move a note to another folder to sync it: ${strays.join(", ")}`,
    });
  }
  for (const file of markdownFiles.files) {
    // Body only for the note itself: an untracked file's local-only
    // frontmatter never reaches parse/create or move-matching (which
    // compares against body-only base copies). The envelope is still read
    // here, because in an id-recording vault it carries the one thing that
    // says which note this file *is*.
    const { frontmatter, body } = splitFrontmatter(await readFile(path.join(targetDir, file), "utf-8"), { filenameAsTitle });
    untracked.push({
      file,
      localText: body,
      noteId: readNoteId(frontmatter),
      noteTitle: readNoteTitle(frontmatter),
      noteTitleKey: readNoteTitleKey(frontmatter),
    });
  }
  const titleKeys = new Map(untracked.map((entry) => [entry.file, entry.noteTitleKey]));
  const noteIds = new Map(untracked.map((entry) => [entry.file, entry.noteId]));
  // Every name a note file holds or held, for telling a name pull numbered
  // from one that only ends in a number - see `mayBeNumberedName`.
  const takenFiles = new Set(
    [...Object.values(state.notes).map((entry) => entry.file), ...markdownFiles.files].map((file) => file.toLowerCase()),
  );
  const nameMayBeNumbered = (file: string): boolean => mayBeNumberedName(file, takenFiles);
  // A moved/renamed file is matched by id below, and only the entry above
  // knows what its envelope said.
  const recordedTitles = new Map(
    untracked.filter((entry) => entry.noteTitle !== undefined).map((entry) => [entry.file, entry.noteTitle as string]),
  );

  const updateCandidates: PushCandidate[] = [];
  const missingCandidates: { recordName: string; entry: CloneStateNoteEntry }[] = [];

  for (const [recordName, entry] of Object.entries(state.notes)) {
    // One read for both questions: whether the body differs from the base
    // copy, and what the local-only frontmatter envelope says. Every check,
    // parse, merge, and base-copy comparison below operates on the body, and
    // `frontmatter` is re-attached only if a remote-merge rewrites the file.
    const local = await readLocalNote(targetDir, entry, recordName, titleMode);
    if (local.status === "missing") {
      missingCandidates.push({ recordName, entry });
      continue;
    }
    const { frontmatter, body: localText } = local;

    // A title the file states outright, which under filename-as-title is the
    // one thing a file can say about itself that its *body* cannot. It makes
    // a note a candidate even when the body is clean, because a frontmatter
    // edit is deliberately invisible to the base-copy comparison - unless the
    // key still says what the last sync recorded (`frontmatterTitle`), which
    // is the key `pull` itself wrote for a title no file name can carry, not
    // an edit at all. Whether an unrecognized key actually differs from the
    // note's current title is settled against the live record further down,
    // which is the only non-lossy comparison there is. In an in-body vault
    // the title is the first line and the key would be a second source of
    // truth, so it isn't read at all. A removed key is a request too - see
    // `titleKeyIntent`.
    const titleKey = titleKeyIntent(readNoteTitleKey(frontmatter), entry, entry.file, { filenameAsTitle, nameMayBeNumbered });
    const { requestedTitle, recordedTitle: statedTitle } = titleKey;
    if (titleKey.notice !== undefined) {
      notices.push({ level: "warn", message: titleKey.notice });
    }
    // With --create-tables, a note whose Markdown has more tables than the note has real
    // tables still carries some as text in Notes (written before tables were created, or
    // by another tool): it's a candidate even when unedited, so those tables convert.
    const tablesStillText =
      options.createTables === true && local.status === "clean" && entry.sharedZoneOwner === undefined
        ? findMarkdownTableBlocks(localText).length - trackedTableCount(state, recordName)
        : 0;
    const titleOnly = local.status === "clean" && tablesStillText <= 0;
    if (titleOnly && statedTitle === entry.frontmatterTitle) {
      continue;
    }

    // A title-only candidate whose state predates `frontmatterTitle` is
    // ambiguous - the key may be pull's own record of the title, not a
    // retitle request - and so is a removed key, which may ask for the title
    // the note already has. Either way its shared-note refusal waits for the
    // live-record comparison below rather than condemning a clean note here
    // forever.
    const sharedRefusal = sharedNoteWriteRefusal(state, entry);
    if (sharedRefusal !== undefined && !(titleOnly && (entry.frontmatterTitle === undefined || statedTitle === undefined))) {
      entries.push({ kind: "update", file: entry.file, resolution: "refused", reason: sharedRefusal });
      continue;
    }
    if (hasConflictMarkers(localText)) {
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "conflict",
        reason: "still contains diff3 conflict markers - resolve them before pushing",
      });
      continue;
    }
    // An empty file means different things in the two vault shapes: in-body
    // it's a note with nothing left at all, but under filename-as-title it's
    // the ordinary title-only note (the title is in the name), so the note
    // that gets built is not empty and there is nothing to refuse.
    if (localText === "" && titleMode !== "filename") {
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "refused",
        reason: "pushing a fully emptied note isn't supported yet - edit it in Notes instead",
      });
      continue;
    }
    if (hasUnknownContentMarker(localText)) {
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "refused",
        reason:
          "this note contains content this tool can't parse and can never be pushed - " +
          `run "icloud-md restore ${entry.file}" to discard your local edit.`,
      });
      continue;
    }
    // A note that doesn't already have a tracked attachment but whose text
    // now contains an "attachments/..." reference was hand-typed (or
    // copy-pasted), not produced by `clone`/`pull` - there's no real file to
    // upload behind it. A note that *does* already have a tracked attachment
    // is caught more specifically below, once we have the remote record to
    // point at. Table attachments aren't tracked in state.attachments at all
    // (see `attachmentSync.ts`), so this check never fires for them.
    const notePreviouslyHadAttachments = Object.values(state.attachments ?? {}).some(
      (attachment) => attachment.noteRecordName === recordName,
    );
    if (!notePreviouslyHadAttachments && hasAttachmentReference(localText)) {
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "refused",
        reason:
          'contains an "attachments/..." reference, but this tool can\'t upload new attachments - ' +
          `remove it, or run "icloud-md restore ${entry.file}" to discard the edit.`,
      });
      continue;
    }
    updateCandidates.push({ recordName, entry, localText, frontmatter, requestedTitle, statedTitle, titleOnly });
  }

  // --- Local-move pairing: a missing tracked file plus an untracked one
  // may be the same note, moved by hand. Everything paired here becomes a
  // Folder-reference move instead of the delete + create the two halves
  // would otherwise read as.
  // Shared notes pair too, but only so their move can be *refused* whole -
  // left unpaired, a renamed shared-note file would decay into a refused
  // delete plus a create that duplicates the note into the shared folder.
  const movePairs: Array<{ recordName: string; entry: CloneStateNoteEntry; toFile: string }> = [];
  const claimedByMove = new Set<string>();
  // Files whose id resolution says "not this vault's problem to pair" -
  // refused duplicates, which must plan as neither a move nor a create.
  const refusedByIdClaim = new Set<string>();
  // Notes whose id is claimed by several files at once. Their own tracked
  // file is missing (that's what makes the claim ambiguous), so without this
  // they would fall through to the delete half of the plan - refusing the
  // copies while sending the original to Recently Deleted, which is the
  // worst available outcome. Held back entirely until the user says which
  // copy is which.
  const ambiguousRecordNames = new Set<string>();

  // The pairing is exact, and the heuristics below only ever see files that
  // carry no usable id - a brand-new file the user made, or one whose
  // envelope was stripped by hand. See `noteIdPairing.ts`.
  {
    const missingByRecordName = new Map(missingCandidates.map((candidate) => [candidate.recordName, candidate]));
    const resolution = resolveNoteIds({
      untracked,
      trackedRecordNames: Object.keys(state.notes),
      isTrackedFilePresent: (recordName) => !missingByRecordName.has(recordName),
    });

    for (const move of resolution.moves) {
      const candidate = missingByRecordName.get(move.recordName);
      if (candidate) {
        movePairs.push({ recordName: move.recordName, entry: candidate.entry, toFile: move.file });
        claimedByMove.add(move.file);
      }
    }

    for (const claim of resolution.ambiguous) {
      const trackedFile = state.notes[claim.recordName]?.file;
      ambiguousRecordNames.add(claim.recordName);
      for (const file of claim.files) {
        refusedByIdClaim.add(file);
        entries.push({
          kind: "create",
          file,
          resolution: "refused",
          reason:
            `shares its "${NOTE_ID_KEY}" with ${claim.files.length - 1} other file(s) (${claim.files
              .filter((other) => other !== file)
              .join(", ")}), and the note's own file (${trackedFile ?? "unknown"}) is gone, so which one is the ` +
            `original can't be told apart - remove the "${NOTE_ID_KEY}" line from every copy but one, then push again. ` +
            "The note itself is left untouched in the meantime.",
        });
      }
    }

    for (const file of resolution.staleIds) {
      notices.push({
        level: "warn",
        message: `${file} carries an ${NOTE_ID_KEY} for a note this clone doesn't track - pushing it as a new note`,
      });
    }
  }

  {
    // The id-less fallback: exact base-copy content equality is the strong
    // signal (a moved-but-unedited note); a unique basename match catches a
    // moved-and-edited one, but only when it's unambiguous on both sides.
    const pairable = missingCandidates.filter((candidate) => !movePairs.some((pair) => pair.recordName === candidate.recordName));
    for (const candidate of pairable) {
      const base = await readBaseCopy(targetDir, candidate.recordName);
      if (base === undefined) {
        continue;
      }
      const match = untracked.find(
        (file) => !claimedByMove.has(file.file) && !refusedByIdClaim.has(file.file) && file.localText === base,
      );
      if (match) {
        movePairs.push({ recordName: candidate.recordName, entry: candidate.entry, toFile: match.file });
        claimedByMove.add(match.file);
      }
    }
    const unpaired = pairable.filter((candidate) => !movePairs.some((pair) => pair.recordName === candidate.recordName));
    for (const candidate of unpaired) {
      const baseName = path.posix.basename(candidate.entry.file);
      const files = untracked.filter(
        (file) =>
          !claimedByMove.has(file.file) && !refusedByIdClaim.has(file.file) && path.posix.basename(file.file) === baseName,
      );
      const rivals = unpaired.filter((other) => path.posix.basename(other.entry.file) === baseName);
      const file = files[0];
      if (files.length === 1 && rivals.length === 1 && file) {
        movePairs.push({ recordName: candidate.recordName, entry: candidate.entry, toFile: file.file });
        claimedByMove.add(file.file);
      }
    }
  }
  // A locally-deleted shared note is refused outright, before any network:
  // shared-note deletion isn't supported (Apple's own web client shows a
  // delete button for them but it doesn't work), and the old flow would
  // have looked the note up in the *private* db, found nothing, and
  // silently untracked it as "already deleted remotely".
  const unpairedMissing = missingCandidates.filter(
    (candidate) =>
      !movePairs.some((pair) => pair.recordName === candidate.recordName) &&
      !ambiguousRecordNames.has(candidate.recordName),
  );
  const deleteCandidates: typeof unpairedMissing = [];
  for (const candidate of unpairedMissing) {
    if (candidate.entry.sharedZoneOwner !== undefined) {
      entries.push({
        kind: "delete",
        file: candidate.entry.file,
        resolution: "refused",
        reason:
          "deleting notes shared by someone else isn't supported - " +
          `run "icloud-md restore ${candidate.entry.file}" to bring the file back`,
      });
      continue;
    }
    deleteCandidates.push(candidate);
  }

  // --- Folders the account doesn't have yet. A directory only becomes a
  // Notes folder because a note is going *into* it, so this is planned from
  // the notes wanting to move or be created, not from a walk of the disk.
  // Record names are generated client-side (as note creates already are),
  // which is what lets the note writes below reference a folder that doesn't
  // exist yet - the folder's own write is simply ordered ahead of them.
  const folderPlan = planFolderCreates({
    wantedDirs: [...movePairs.map((pair) => noteDirOf(pair.toFile)), ...untracked.map((file) => noteDirOf(file.file))],
    dirIndex,
  });
  const folderRefusals = new Map(folderPlan.refusals.map((refusal) => [refusal.dirPath, refusal.reason]));
  /** A directory's folder, whether the account already had it or this push is about to create it. */
  const resolveDir = (dir: string): StateDirInfo | undefined => {
    const existing = dirIndex.get(dir);
    if (existing) {
      return existing;
    }
    const planned = folderPlan.dirToRecordName.get(dir);
    return planned === undefined ? undefined : { kind: "folder", folderRecordName: planned };
  };

  // Classify each pair's target locally; only moves into a real own folder
  // ever need the network. Everything else resolves to a refusal right
  // here, so `status` can show it without a login.
  const readyMovePairs: Array<{
    recordName: string;
    entry: CloneStateNoteEntry;
    toFile: string;
    folderRecordName: string;
    /** Whether the file changed *directory*, as opposed to only changing
     * name - the half of a pair that has a remote counterpart, since a
     * note's folder is a real field and its file name is not. */
    relocated: boolean;
    /** The note's new title, when this pair renamed the file in a vault
     * where the file name *is* the title. Undefined for a pure relocation
     * (and for every in-body vault), where a file name means nothing
     * remotely and the move is metadata-only. */
    newTitle?: string | undefined;
    /** The retitle is asked for by a removed `apple-note-title`, so undoing
     * it means putting the key back, not renaming the file. */
    keyRemoved: boolean;
    /** `frontmatterTitle` for state once the move lands - the moved file's
     * `apple-note-title`, so a key dropped on the way isn't read as a
     * request again by the next plan. */
    recordedTitle: string | undefined;
  }> = [];
  for (const pair of movePairs) {
    const toDir = noteDirOf(pair.toFile);
    const relocated = toDir !== noteDirOf(pair.entry.file);
    const info = resolveDir(toDir);
    const base: ExecutablePlanEntry = { kind: "move", file: pair.toFile, previousFile: pair.entry.file, resolution: "refused" };

    if (pair.entry.sharedZoneOwner !== undefined) {
      entries.push({
        ...base,
        reason:
          "renaming or moving notes shared by someone else isn't supported yet - " +
          `move the file back to ${pair.entry.file}`,
      });
      continue;
    }
    if (toDir === "") {
      entries.push({
        ...base,
        reason: "moved to the top level of the clone, but every note lives in a folder - move it into a folder directory",
      });
      continue;
    }
    if (!info) {
      entries.push({
        ...base,
        reason:
          folderRefusals.get(toDir) ??
          `moved into "${toDir}/", which can't become one of the account's folders`,
      });
      continue;
    }
    if (info.kind === "sharerHome" || info.sharedZoneOwner !== undefined) {
      entries.push({ ...base, reason: "moved into a sharer's area - notes can't be moved into someone else's share" });
      continue;
    }
    // Only a change of *directory* has to relocate anything: attachments
    // live in an `attachments/` directory per folder, named after the
    // attachment rather than the note, so a rename in place leaves every
    // attachment file exactly where its note's links already point.
    const hasTrackedAttachments = Object.values(state.attachments ?? {}).some(
      (attachment) => attachment.noteRecordName === pair.recordName,
    );
    if (relocated && hasTrackedAttachments) {
      entries.push({
        ...base,
        reason:
          "this note has attachments, whose files can't be relocated safely yet - move it back " +
          "(or move the note in Notes and pull instead)",
      });
      continue;
    }
    // Under filename-as-title a rename is a retitle, and it has to be sent:
    // the file name is the only local record of the title, so leaving it
    // unsent would let the next pull quietly restore the old name.
    // Deliberately compared against the *state-recorded* path rather than a
    // title re-derived from the note, so that pull's collision uniquifier
    // (which is why a note can sit at "Foo 2.md" while being titled "Foo")
    // never leaks into a title.
    // The envelope travels with the file, so `apple-note-title` is still
    // the right answer after a move - see `titleExpressedByFile` and
    // `moveTitleIntent`.
    const titleIntent = moveTitleIntent(
      pair,
      { titleKey: titleKeys.get(pair.toFile) ?? { kind: "unmarked" }, noteId: noteIds.get(pair.toFile) },
      recordedTitles,
      { filenameAsTitle, nameMayBeNumbered },
    );
    if (titleIntent.notice !== undefined) {
      notices.push({ level: "warn", message: titleIntent.notice });
    }
    readyMovePairs.push({
      ...pair,
      folderRecordName: info.folderRecordName as string,
      relocated,
      newTitle: titleIntent.newTitle,
      keyRemoved: titleIntent.keyRemoved,
      recordedTitle: titleIntent.recordedTitle,
    });
  }

  // --- Classify the remaining untracked files by where they sit. Every
  // note must live in a folder directory the account actually has; an
  // untracked file passes the same local refusal gates a modified one does
  // - a brand-new file containing conflict markers or unparseable content
  // is just as unsendable as an edited one containing them.
  const createCandidates: { file: string; localText: string; folderRecordName: string; sharedZoneOwner?: string | undefined }[] = [];
  for (const { file, localText } of untracked) {
    if (claimedByMove.has(file) || refusedByIdClaim.has(file)) {
      continue;
    }
    const dir = noteDirOf(file);
    const info = resolveDir(dir);
    if (dir === "") {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason:
          "sits at the top level of the clone, outside any folder - every note lives in a folder, " +
          "so move it into one of the folder directories first",
      });
      continue;
    }
    if (!info) {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: folderRefusals.get(dir) ?? `sits in "${dir}/", which can't become one of the account's folders`,
      });
      continue;
    }
    if (info.kind === "sharerHome") {
      // Only the *top* of a sharer's home is refused: a note there would
      // need folder membership in the sharer's unreadable private tree. A
      // real shared folder below it is a supported create target.
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason:
          "sits loose at the top of a sharer's area - notes can only be created inside one of their shared folders",
      });
      continue;
    }
    if (info.sharedZoneOwner !== undefined && info.permission === "READ_ONLY") {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: "sits in a shared folder you only have read access to - the server would reject the create",
      });
      continue;
    }
    // Empty means "nothing to create" only in an in-body vault; under
    // filename-as-title the file name still carries a title, and an empty
    // body is how a one-line note looks on disk.
    if (localText === "" && titleMode !== "filename") {
      entries.push({ kind: "create", file, resolution: "refused", reason: "the file is empty - nothing to create" });
      continue;
    }
    if (hasConflictMarkers(localText)) {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: "still contains diff3 conflict markers - resolve them before pushing",
      });
      continue;
    }
    if (hasUnknownContentMarker(localText)) {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: "this file contains the unknown-content banner - remove it before pushing",
      });
      continue;
    }
    if (hasEmbedMarker(localText)) {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: "contains an embed marker, but this tool can't create embeds - remove it before pushing",
      });
      continue;
    }
    if (hasAttachmentReference(localText)) {
      entries.push({
        kind: "create",
        file,
        resolution: "refused",
        reason: 'contains an "attachments/..." reference, but this tool can\'t upload new attachments - remove it first.',
      });
      continue;
    }
    createCandidates.push({
      file,
      localText,
      folderRecordName: info.folderRecordName as string,
      sharedZoneOwner: info.sharedZoneOwner,
    });
  }

  if (
    updateCandidates.length === 0 &&
    deleteCandidates.length === 0 &&
    createCandidates.length === 0 &&
    readyMovePairs.length === 0
  ) {
    return { state, entries, notices };
  }

  const auth = await resolveFolderAccount(targetDir, state.account, { onStatus: options.onLoginStatus });
  if (!auth.ckdatabasewsUrl) {
    throw new NotesUnavailableError();
  }
  const { session, dsid } = auth;
  const ckdatabasewsUrl = auth.ckdatabasewsUrl;

  // --- Folder creates, ordered ahead of every note write that depends on
  // them. Only folders something *ready* actually needs are created: a
  // directory whose only note was refused (conflict markers, say) would
  // otherwise leave an empty folder behind in Notes.
  const neededDirs = new Set<string>([
    ...createCandidates.map((candidate) => noteDirOf(candidate.file)),
    ...readyMovePairs.map((pair) => noteDirOf(pair.toFile)),
  ]);
  const foldersToCreate = folderPlan.folders.filter((folder) =>
    [...neededDirs].some((dir) => dir === folder.dirPath || dir.startsWith(`${folder.dirPath}/`)),
  );

  // A folder whose create fails must not be followed by note writes that
  // reference it - the server would reject them with a bare reference error.
  const failedFolders = new Set<string>();
  const folderEntries: ExecutablePlanEntry[] = foldersToCreate.map((folder) => ({
    kind: "createFolder",
    file: folder.dirPath,
    folderTitle: folder.title,
    resolution: "ready",
    execute: async () => {
      if (folder.parentRecordName !== undefined && failedFolders.has(folder.parentRecordName)) {
        failedFolders.add(folder.recordName);
        return { succeeded: false, message: `${folder.dirPath}/: skipped - its parent folder could not be created` };
      }

      const { fields, parentRecordName } = buildFolderCreateFields(folder.title, folder.parentRecordName);
      const zone = noteZone(undefined);
      const result = await createFolderRecord(
        session,
        ckdatabasewsUrl,
        dsid,
        zone.database,
        zone.zoneID,
        folder.recordName,
        fields,
        parentRecordName !== undefined ? { parentRecordName } : {},
      );
      if (!result.ok) {
        failedFolders.add(folder.recordName);
        return { succeeded: false, message: `${folder.dirPath}/: ${result.reason ?? result.serverErrorCode}` };
      }

      state.folders = {
        ...(state.folders ?? {}),
        [folder.recordName]: {
          name: folder.title,
          dirName: path.posix.basename(folder.dirPath),
          ...(folder.parentRecordName !== undefined ? { parentRecordName: folder.parentRecordName } : {}),
        },
      };
      return { succeeded: true, message: `Created folder ${folder.dirPath}/` };
    },
  }));
  entries.unshift(...folderEntries);

  // Fresh lookup of every candidate: both the staleness check and the
  // document we build the edit on top of come from the server's current
  // state, not from anything cached locally. One lookup per zone: own notes
  // in the private db, each sharer's notes in that sharer's shared-db zone
  // (delete and move candidates are own-only by the refusals above).
  const lookupGroups = new Map<string | undefined, string[]>();
  const addLookup = (sharedZoneOwner: string | undefined, recordName: string): void => {
    const group = lookupGroups.get(sharedZoneOwner) ?? [];
    group.push(recordName);
    lookupGroups.set(sharedZoneOwner, group);
  };
  for (const candidate of updateCandidates) {
    addLookup(candidate.entry.sharedZoneOwner, candidate.recordName);
  }
  for (const candidate of deleteCandidates) {
    addLookup(undefined, candidate.recordName);
  }
  for (const pair of readyMovePairs) {
    addLookup(undefined, pair.recordName);
  }
  const recordsByName = new Map<string, CloudKitRecord>();
  for (const [sharedZoneOwner, recordNames] of lookupGroups) {
    const zone = noteZone(sharedZoneOwner);
    const records = await lookupRecords(session, ckdatabasewsUrl, dsid, zone.database, zone.zoneID, recordNames);
    for (const record of records) {
      recordsByName.set(record.recordName, record);
    }
  }

  // Every write below builds CRDT operations, which need this clone's own
  // replica identity - moves included now that one can carry a retitle.
  const replicaId = state.replicaId ?? randomBytes(16).toString("base64");
  state.replicaId = replicaId;
  const replicaIdBytes = new Uint8Array(Buffer.from(replicaId, "base64"));
  if (replicaIdBytes.length !== 16) {
    throw new CorruptStateFileError("state.json has a malformed replicaId (expected 16 bytes, base64-encoded)");
  }

  // --- Local moves: push a Folder-reference update - the exact write shape
  // trash-move deletion already uses live, pointed at a real folder - plus,
  // in a filename-as-title vault, the note-text update that carries the new
  // title when the file was renamed rather than relocated.
  for (const pair of readyMovePairs) {
    const base: ExecutablePlanEntry = { kind: "move", file: pair.toFile, previousFile: pair.entry.file, resolution: "refused" };
    const record = recordsByName.get(pair.recordName);
    if (!record || record.deleted === true || isPurged(record) || isInTrash(record)) {
      entries.push({ ...base, resolution: "conflict", reason: 'no longer exists remotely - run "pull" to reconcile' });
      continue;
    }
    if ((record.recordChangeTag ?? "") !== pair.entry.recordChangeTag) {
      entries.push({ ...base, resolution: "conflict", reason: 'changed remotely since the last pull - run "pull" first' });
      continue;
    }
    if (storesTextAsAsset(record)) {
      // A move sends `TextDataAsset: {}` (see `buildNoteRelocationFields`),
      // never captured on a note that actually keeps its text there.
      entries.push({
        ...base,
        reason: `this note ${TEXT_AS_ASSET_REASON}, so it can't be moved from here - rename the file back to ${pair.entry.file}, or move the note in Notes instead`,
      });
      continue;
    }

    // Built during planning, like every other write, so `status` shows a
    // retitle that can't be applied as a refusal instead of discovering it
    // mid-push. Undefined when the pair is a plain relocation.
    let retitle: { payloadBase64: string; plainText: string } | undefined;
    if (pair.newTitle !== undefined) {
      const prepared = prepareRetitle(record, pair, replicaIdBytes, titleMode);
      if (!prepared.ok) {
        entries.push({ ...base, resolution: prepared.resolution, reason: prepared.reason });
        continue;
      }
      retitle = prepared.retitle;
    }

    const folderRecordName = pair.folderRecordName;
    entries.push({
      ...base,
      resolution: "ready",
      execute: async () => {
        if (failedFolders.has(folderRecordName)) {
          return { succeeded: false, message: `${pair.toFile}: skipped - the folder it moved into could not be created` };
        }
        const modify = async (
          fields: Record<string, { value: unknown }>,
          recordChangeTag: string,
        ): Promise<CloudKitRecord | { failure: string }> => {
          const result = await updateNoteRecord(session, ckdatabasewsUrl, dsid, "private", PRIVATE_NOTES_ZONE, {
            recordName: pair.recordName,
            recordChangeTag,
            fields,
            parentRecordName: record.parentRecordName,
          });
          if (!result.ok) {
            const detail = result.reason ? ` (${result.reason})` : "";
            return { failure: `${result.serverErrorCode}${detail}` };
          }
          return result.record;
        };

        // The relocation goes first when there are two writes: it leaves the
        // note findable in the folder the user put it in, and a retitle that
        // then fails is re-planned (and re-sent) by the next push, since
        // tracked state only advances once both halves are through. The
        // reverse order would strand a note under its new title in its old
        // folder, which reads like the tool did nothing.
        let current = record;
        if (pair.relocated || retitle === undefined) {
          const moved = await modify(buildNoteMoveFields(current, folderRecordName, Date.now()), current.recordChangeTag ?? "");
          if ("failure" in moved) {
            return { succeeded: false, message: `${pair.toFile}: server rejected the move: ${moved.failure}` };
          }
          current = moved;
        }
        if (retitle !== undefined) {
          // Freshly against whatever the record now is: a preceding
          // relocation both advanced the change tag and is what the echoed
          // Folder reference has to come from.
          const fields = buildNoteUpdateFields(current, retitle.payloadBase64, retitle.plainText, Date.now());
          const retitled = await modify(fields, current.recordChangeTag ?? "");
          if ("failure" in retitled) {
            return { succeeded: false, message: `${pair.toFile}: server rejected the retitle: ${retitled.failure}` };
          }
          current = retitled;
        }

        state.notes[pair.recordName] = {
          ...pair.entry,
          file: pair.toFile,
          frontmatterTitle: pair.recordedTitle,
          folderRecordName,
          recordChangeTag: current.recordChangeTag ?? "",
          modificationDate: modificationDateOf(current) || Date.now(),
        };
        await applyNoteFileTimes(path.join(targetDir, pair.toFile), current);
        const what = retitle === undefined ? "Moved" : pair.relocated ? "Moved and retitled" : "Retitled";
        return { succeeded: true, message: `${what} ${pair.entry.file} -> ${pair.toFile}` };
      },
    });
  }

  for (const { recordName, entry } of deleteCandidates) {
    const record = recordsByName.get(recordName);
    if (!record || record.deleted === true || isPurged(record)) {
      entries.push({
        kind: "delete",
        file: entry.file,
        resolution: "ready",
        execute: async () => {
          await applyLocalNoteDeletion(targetDir, recordName, entry, state);
          delete state.trashed?.[recordName];
          return { succeeded: true, message: `${entry.file}: already deleted remotely - removed from tracking` };
        },
      });
      continue;
    }
    if (isInTrash(record)) {
      // Another client (or a previous run) already moved it to Recently
      // Deleted - nothing to send, just stop tracking it. Registered in the
      // trash registry so `delete --hard` can still reach it.
      entries.push({
        kind: "delete",
        file: entry.file,
        resolution: "ready",
        execute: async () => {
          await applyLocalNoteDeletion(targetDir, recordName, entry, state);
          rememberTrashedNote(state, recordName, entry.file);
          return { succeeded: true, message: `${entry.file}: already in Recently Deleted - removed from tracking` };
        },
      });
      continue;
    }
    if ((record.recordChangeTag ?? "") !== entry.recordChangeTag) {
      entries.push({
        kind: "delete",
        file: entry.file,
        resolution: "conflict",
        reason: 'changed remotely since the last pull - run "pull" first',
      });
      continue;
    }
    if (storesTextAsAsset(record)) {
      // Same unknown as a move: the trash-move sends `TextDataAsset: {}`.
      entries.push({
        kind: "delete",
        file: entry.file,
        resolution: "refused",
        reason: `this note ${TEXT_AS_ASSET_REASON}, so it can't be deleted from here - delete it in Notes, or run "icloud-md restore ${entry.file}" to bring the file back`,
      });
      continue;
    }
    entries.push({
      kind: "delete",
      file: entry.file,
      resolution: "ready",
      execute: async () => {
        // Apple's own deletion is a folder move to Trash, not a forceDelete
        // - see the 2026-07-16 lifecycle HAR analysis. Works regardless of
        // attachments, and stays recoverable in Recently Deleted (~30 days);
        // `delete --hard <file>` permanently deletes from there.
        const result = await updateNoteRecord(session, ckdatabasewsUrl, dsid, "private", PRIVATE_NOTES_ZONE, {
          recordName,
          recordChangeTag: record.recordChangeTag ?? "",
          fields: buildNoteTrashFields(record, Date.now()),
          parentRecordName: record.parentRecordName,
        });
        if (!result.ok) {
          const detail = result.reason ? ` (${result.reason})` : "";
          return { succeeded: false, message: `${entry.file}: server rejected the delete: ${result.serverErrorCode}${detail}` };
        }
        await applyLocalNoteDeletion(targetDir, recordName, entry, state);
        rememberTrashedNote(state, recordName, entry.file);
        return { succeeded: true, message: `Moved ${entry.file} to Recently Deleted` };
      },
    });
  }

  for (const { file, localText, folderRecordName, sharedZoneOwner } of createCandidates) {
    // The document is built and decode-verified during planning (not at
    // execute time) so `status` shows a build failure as a refusal, with
    // the same fidelity the update path's plan-time gates have. The local
    // markdown parses into plain text + formatting; the initial document
    // carries the text and the same reconciler `push` edits with applies
    // the formatting (Step 2 of the formatting plan).
    let payloadBase64: string;
    let plainText: string;
    try {
      const parsed = parseLocalMarkdown(localText);
      if (parsed.status !== "ok") {
        entries.push({ kind: "create", file, resolution: "refused", reason: parsed.reason });
        continue;
      }
      // A brand-new note has no remote paragraph to preserve, so under
      // filename-as-title its title can only come from the file name - and
      // does, in plain Title style. Everything downstream (the built
      // document, the verification, and `plainText`) has to see the
      // reconstructed note rather than the body it was parsed from.
      const desired =
        titleMode === "filename"
          ? restoreTitleParagraphText(titleParagraphFromFilename(titleExpressedByFile(file, recordedTitles)), parsed.paragraphs)
          : parsed;
      const doc = buildInitialNoteDocument(desired.text, replicaIdBytes);
      const reconciled = reconcileNoteFormat(doc, desired.paragraphs, replicaIdBytes);
      if (!reconciled.ok) {
        entries.push({ kind: "create", file, resolution: "refused", reason: reconciled.reason });
        continue;
      }
      const compressed = compressNoteDocument(encodeNoteDocument(doc));
      const rebuiltString = decodeNoteString(compressed);
      const rebuiltFormat = decodeNoteFormat(rebuiltString.string, rebuiltString.attributeRun);
      if (
        rebuiltString.string !== desired.text ||
        rebuiltFormat.status !== "ok" ||
        !formatsRoundTripEqual(rebuiltFormat.paragraphs, desired.paragraphs)
      ) {
        entries.push({
          kind: "create",
          file,
          resolution: "refused",
          reason: "built document failed decode verification - refusing to create",
        });
        continue;
      }
      payloadBase64 = compressed.toString("base64");
      plainText = desired.text;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      entries.push({ kind: "create", file, resolution: "refused", reason: message });
      continue;
    }

    const fileStat = await stat(path.join(targetDir, file));
    const modificationDateMs = Math.round(fileStat.mtimeMs);
    // Tables in a new note: checked now (each must build), created right after the note.
    let newTableCount = 0;
    if (options.createTables === true && sharedZoneOwner === undefined) {
      const blocks = findMarkdownTableBlocks(localText);
      try {
        for (const block of blocks) buildNewTableDocument(block.grid, replicaIdBytes);
        newTableCount = blocks.length;
      } catch (cause) {
        notices.push({ level: "warn", message: `${file}: its tables stay as text (${cause instanceof Error ? cause.message : String(cause)})` });
      }
    }
    entries.push({
      kind: "create",
      file,
      resolution: "ready",
      ...(newTableCount > 0 ? { remark: `creates ${newTableCount} table(s)` } : {}),
      execute: async () => {
        if (failedFolders.has(folderRecordName)) {
          return { succeeded: false, message: `${file}: skipped - the folder it belongs in could not be created` };
        }
        // Client-generated lowercase-UUID recordName, matching the captured
        // create (the live vault also has uppercase ones, so casing likely
        // doesn't matter - but lowercase is what the capture shows).
        const recordName = randomUUID();
        const zone = noteZone(sharedZoneOwner);
        const result = await createNoteRecord(
          session,
          ckdatabasewsUrl,
          dsid,
          zone.database,
          zone.zoneID,
          recordName,
          buildNoteCreateFields(payloadBase64, plainText, modificationDateMs, folderRecordName, sharedZoneOwner),
          // A shared-folder create byte-matches the 2026-07-17 capture: the
          // record-hierarchy parent at the folder is what makes the new
          // note a member of the folder's share. The private shape (no
          // parent) stays exactly as live-verified.
          sharedZoneOwner !== undefined ? { parentRecordName: folderRecordName, createShortGUID: true } : {},
        );
        if (!result.ok) {
          const detail = result.reason ? ` (${result.reason})` : "";
          return { succeeded: false, message: `${file}: server rejected the create: ${result.serverErrorCode}${detail}` };
        }
        // Mirror what pull's "added" branch establishes for a newly-seen
        // remote note: tracking entry, base copy, file times, and the
        // version/epoch capture of what just landed.
        state.notes[recordName] = {
          file,
          recordChangeTag: result.record.recordChangeTag ?? "",
          modificationDate: modificationDateOf(result.record) || modificationDateMs,
          folderRecordName,
          sharedZoneOwner,
        };
        await writeBaseCopy(targetDir, recordName, localText);
        // Stamp the note's new identity into the file it came from, so the
        // next rename resolves exactly instead of by heuristic. This is also
        // what re-homes a *copied* file: it arrived carrying the original's
        // id, and leaves carrying its own.
        const filePath = path.join(targetDir, file);
        const { frontmatter, body } = splitFrontmatter(await readFile(filePath, "utf-8"), { filenameAsTitle });
        await writeFile(filePath, joinFrontmatter(setNoteId(frontmatter, recordName), body), "utf-8");
        await applyNoteFileTimes(path.join(targetDir, file), result.record);
        const textValue = result.record.fields.TextDataEncrypted?.value;
        if (typeof textValue === "string") {
          await recordVersion(targetDir, {
            recordName,
            recordType: "Note",
            field: "TextDataEncrypted",
            recordChangeTag: result.record.recordChangeTag ?? "",
            valueBase64: textValue,
          });
        }
        await recordEpoch(targetDir, recordName, historyRecordNames(state, recordName));
        if (newTableCount === 0) {
          return { succeeded: true, message: `Created ${file}` };
        }
        // Tables, the way Apple's client adds one to a note it just made: the note first
        // (above), then each table's Attachment record, then the note update that places
        // them - the same path an edit takes. If that part fails, the note stays with its
        // tables as text, and the next edit converts them.
        const tablesAdded = await addTablesToCreatedNote(
          session,
          ckdatabasewsUrl,
          dsid,
          zone,
          targetDir,
          result.record,
          state.notes[recordName]!,
          localText,
          replicaIdBytes,
          modificationDateMs,
          titleMode,
        );
        if (tablesAdded.ok) {
          state.notes[recordName] = { ...state.notes[recordName]!, recordChangeTag: tablesAdded.recordChangeTag };
          return { succeeded: true, message: `Created ${file} with ${newTableCount} table(s)` };
        }
        return { succeeded: true, message: `Created ${file}; its tables stay as text until the next edit (${tablesAdded.reason})` };
      },
    });
  }

  for (const candidate of updateCandidates) {
    const { recordName, entry, localText, frontmatter, requestedTitle, statedTitle } = candidate;
    const record = recordsByName.get(recordName);
    if (!record || record.deleted === true) {
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "conflict",
        reason: 'no longer exists remotely - run "pull" to reconcile',
      });
      continue;
    }

    // Snapshot the record's current server-side text before anything below
    // can move past it - a changed-remotely conflict (the very next check)
    // is exactly the "someone edited this outside our tool" case version
    // history exists to catch; capturing here, unconditionally, means it's
    // caught whether or not this candidate ends up conflicting.
    const noteTextValue = record.fields.TextDataEncrypted?.value;
    if (typeof noteTextValue === "string") {
      await recordVersion(targetDir, {
        recordName: record.recordName,
        recordType: "Note",
        field: "TextDataEncrypted",
        recordChangeTag: record.recordChangeTag ?? "",
        valueBase64: noteTextValue,
      });
    }

    if ((record.recordChangeTag ?? "") !== entry.recordChangeTag) {
      // Classified in the vault's own shape: the merge below diff3s the
      // remote rendering against the working file, and under
      // filename-as-title that file has no title line - merging against a
      // rendering that still had one would show the title as an insertion in
      // every note.
      const classified = classifyNoteRecord(record, { titleMode });
      // An embed-bearing note can't be eagerly merged here: its raw body
      // text carries U+FFFC placeholders where the local file has rendered
      // tables/links/markers, so a diff3 against it would write placeholder
      // soup into the file. `pull` re-renders and merges properly.
      if (classified.status !== "ok" || classified.embedSlots.length > 0) {
        entries.push({
          kind: "update",
          file: entry.file,
          resolution: "conflict",
          reason: 'changed remotely since the last pull - run "pull" (which merges) first',
        });
        continue;
      }
      entries.push(
        await planRemoteChangedMerge(targetDir, state, recordName, entry, frontmatter, localText, {
          remoteText: classified.markdownText,
          remoteTag: record.recordChangeTag ?? entry.recordChangeTag,
        }),
      );
      planningMutatedState = true;
      continue;
    }

    // A title-only candidate got this far because its `apple-note-title`
    // wasn't recognized as the last sync's own record of the title (state
    // predating `frontmatterTitle`, or a genuine retitle request). The live
    // title settles which: when they agree, the key was never an edit -
    // remember that in state so the next plan doesn't need this fetch - and
    // when they differ, a shared note's refusal applies now, to the retitle
    // it actually is. What's remembered is the key as the file has it, so a
    // removed key that asked for the title the note already has is settled
    // as removed.
    if (candidate.titleOnly) {
      const classified = classifyNoteRecord(record, { titleMode });
      if (classified.status === "ok" && requestedRetitle(classified, requestedTitle) === undefined) {
        state.notes[recordName] = { ...entry, frontmatterTitle: statedTitle };
        planningMutatedState = true;
        continue;
      }
      const sharedRefusal = sharedNoteWriteRefusal(state, entry);
      if (sharedRefusal !== undefined) {
        entries.push({ kind: "update", file: entry.file, resolution: "refused", reason: sharedRefusal });
        continue;
      }
    }

    const fileStat = await stat(path.join(targetDir, entry.file));
    const modificationDateMs = Math.round(fileStat.mtimeMs);

    const zone = noteZone(entry.sharedZoneOwner);
    const summary: PushSummary = { conflicts: [], refused: [] };
    const conflictsBefore = summary.conflicts.length;
    const refusedBefore = summary.refused.length;
    const trackedFileAttachmentIds = new Set(
      Object.entries(state.attachments ?? {})
        .filter(([, attachment]) => attachment.noteRecordName === recordName)
        .map(([attachmentRecordName]) => attachmentRecordName),
    );
    const prepared = await prepareUpdate(
      session,
      ckdatabasewsUrl,
      dsid,
      zone,
      targetDir,
      record,
      entry,
      localText,
      trackedFileAttachmentIds,
      replicaIdBytes,
      modificationDateMs,
      titleMode,
      summary,
      requestedTitle,
      { create: options.createTables === true, delete: options.deleteTables === true },
    );
    if (!prepared) {
      const newConflict = summary.conflicts[conflictsBefore];
      const newRefusal = summary.refused[refusedBefore];
      if (newConflict !== undefined) {
        entries.push({ kind: "update", file: entry.file, resolution: "conflict", reason: stripFilePrefix(newConflict, entry.file) });
      } else {
        entries.push({
          kind: "update",
          file: entry.file,
          resolution: "refused",
          reason: stripFilePrefix(newRefusal ?? "refused", entry.file),
        });
      }
      continue;
    }
    if (prepared.updates.length === 0) {
      // The table write path resolved every table's diff to a no-op and the
      // surrounding prose didn't change either - `readLocalNote` saw a
      // byte-level difference (e.g. cosmetic markdown formatting) but
      // there's nothing to actually send. Bring the base copy back in sync
      // so this doesn't keep re-triggering "modified" on every future push.
      entries.push({
        kind: "update",
        file: entry.file,
        resolution: "noop",
        execute: async () => {
          await writeBaseCopy(targetDir, recordName, localText);
          return { succeeded: true, message: `${entry.file}: no server-side change needed` };
        },
      });
      continue;
    }

    entries.push({
      kind: "update",
      file: entry.file,
      resolution: "ready",
      ...(prepared.retitledTo !== undefined
        ? { remark: retitleRemark(prepared.retitledTo) }
        : tableRemark(prepared)
          ? { remark: tableRemark(prepared)! }
          : {}),
      execute: async () => {
        for (const create of prepared.creates ?? []) {
          const created = await createZoneRecord(
            create.recordType,
            session,
            ckdatabasewsUrl,
            dsid,
            zone.database,
            zone.zoneID,
            create.recordName,
            create.fields,
          );
          if (!created.ok) {
            const detail = created.reason ? ` (${created.reason})` : "";
            return { succeeded: false, message: `${entry.file}: server refused the new table: ${created.serverErrorCode}${detail}` };
          }
        }
        const results = await updateRecords(session, ckdatabasewsUrl, dsid, zone.database, zone.zoneID, prepared.updates);
        const failure = results.find((result) => !result.ok);
        if (failure && !failure.ok) {
          const detail = failure.reason ? ` (${failure.reason})` : "";
          const message =
            failure.serverErrorCode === "CONFLICT"
              ? `${entry.file}: rejected by the server as a conflicting change${detail} - run "pull" first`
              : `${entry.file}: server rejected the update: ${failure.serverErrorCode}${detail}`;
          return { succeeded: false, message };
        }

        if (prepared.noteTextUpdated) {
          // `updates[0]` (and so `results[0]`, assuming the server preserves
          // request order in its response) is always the Note record's own
          // update when noteTextUpdated is true; the recordName check is a
          // defensive fallback in case that assumption ever doesn't hold.
          const noteResult = results[0];
          if (noteResult?.ok && noteResult.record.recordName === recordName) {
            state.notes[recordName] = {
              ...entry,
              recordChangeTag: noteResult.record.recordChangeTag ?? "",
              modificationDate: modificationDateOf(noteResult.record) || modificationDateMs,
              // The file's `apple-note-title` (when it has one) is now the
              // note's title as far as the server is concerned - record it so
              // the next plan reads the key as synced, not as a fresh request.
              // A key the file dropped is dropped from state too, or the
              // removal would read as a request on every later plan.
              ...(filenameAsTitle ? { frontmatterTitle: statedTitle } : {}),
            };
            await applyNoteFileTimes(path.join(targetDir, entry.file), noteResult.record);
          }
        }
        await writeBaseCopy(targetDir, recordName, localText);
        // A whole-note index over what just landed remotely, mirroring
        // `pull`'s own capture - see the "Whole-note coordinated version
        // epochs" investigation.
        await recordEpoch(targetDir, recordName, historyRecordNames(state, recordName));
        return { succeeded: true, message: `Pushed ${entry.file}` };
      },
    });
  }

  if (planningMutatedState) {
    await writeCloneState(targetDir, state);
  }

  return { state, entries, notices };
}

/**
 * The remote-changed update path: a real 3-way merge of the remote text into
 * the local edit, using the same machinery `pull` does, run during planning
 * so `status` and `push --dry-run` show the merged reality (see the "status
 * converges with push --dry-run" project notes).
 *
 * State discipline (established by the 2026-07-29 device-in-the-loop
 * experiments, vault dev log): the base copy must always hold the *remote*
 * text at the recorded recordChangeTag - it is the merge ancestor for
 * everything that follows. Writing the merged text instead made the merged
 * file compare "clean", so the promised "re-run push to upload" found
 * nothing to push, and the next merge then read the stranded local edit as
 * a deliberate remote revert and silently deleted it.
 */
export async function planRemoteChangedMerge(
  targetDir: string,
  state: CloneState,
  recordName: string,
  entry: CloneStateNoteEntry,
  frontmatter: string,
  localText: string,
  remote: { remoteText: string; remoteTag: string },
): Promise<ExecutablePlanEntry> {
  const base = (await readBaseCopy(targetDir, recordName)) ?? "";
  const outcome = mergeNoteVersions(base, localText, remote.remoteText);
  // Re-attach the local-only frontmatter above the merged body so the
  // envelope survives the rewrite (the merge and base copy stay body-only).
  await writeFile(path.join(targetDir, entry.file), joinFrontmatter(frontmatter, outcome.text), "utf-8");

  if (outcome.hasConflict) {
    // Base copy deliberately NOT advanced, matching `pull`'s own
    // discipline - the next merge needs the right common ancestor. The TAG
    // advances, though: with it stale, the run after the user resolved the
    // markers re-entered this merge and overwrote the resolution with fresh
    // markers, making the conflict unresolvable (dev log 2026-07-29). With
    // the tag current, the resolved file takes the plain upload path; the
    // marker gate above this branch keeps a still-unresolved file from ever
    // being merged again or uploaded.
    state.notes[recordName] = { ...entry, recordChangeTag: remote.remoteTag };
    return {
      kind: "update",
      file: entry.file,
      resolution: "conflict",
      reason: "changed remotely since the last pull - merged with conflict markers, resolve manually",
    };
  }

  await writeBaseCopy(targetDir, recordName, remote.remoteText);
  state.notes[recordName] = { ...entry, recordChangeTag: remote.remoteTag };
  return {
    kind: "update",
    file: entry.file,
    resolution: "conflict",
    reason: "merged remote changes into your local edit - re-run push to upload",
  };
}

/**
 * Uploads locally edited notes back to iCloud, guarded three ways (per the
 * README's Phase 3 plan):
 *
 *  1. Staleness: a note whose remote recordChangeTag moved past the last
 *     clone/pull baseline is reported as a conflict, never overwritten -
 *     run `pull` (which merges) first. The server enforces the same check
 *     again at write time via the tag we send.
 *  2. Round-trip: the current remote document must re-encode byte-for-byte
 *     from our parsed model before we trust ourselves to edit it; anything
 *     we don't fully understand stays read-only.
 *  3. Verification: the rebuilt document is decoded again and must yield
 *     exactly the intended content before it's uploaded.
 *
 * As of the "full reconciler" work, `push` also creates a note for any
 * untracked top-level `.md` file, and deletes the remote note for any
 * tracked file that's gone missing locally (moving it to Recently Deleted,
 * exactly like Apple's own delete) - the everyday workflow is now "edit,
 * add, or remove files, run push", with `delete <file>` staying around as a
 * fast, explicit single-file escape hatch (and `delete --hard` for
 * permanent deletion). Run `status` first to preview exactly what a push
 * will do (including anything it would refuse) before running it for real.
 */
export async function runPush(targetDir: string, options: PushOptions = {}): Promise<PushResult> {
  const dryRun = options.dryRun === true;
  const { state, entries, notices } = await buildPushPlan(targetDir, {
    onLoginStatus: options.onLoginStatus,
    createTables: options.createTables,
    deleteTables: options.deleteTables,
  });
  const unchanged = countUnchangedNotes(entries, Object.keys(state.notes).length);

  if (entries.length === 0) {
    return { dryRun, entries: [], unchanged, notices, ...(dryRun ? {} : { pushed: 0 }) };
  }

  if (dryRun) {
    return { dryRun, entries: entries.map(serializePlanEntry), unchanged, notices };
  }

  let pushed = 0;
  const results: PushEntryResult[] = [];
  for (const entry of entries) {
    if (!entry.execute) {
      results.push(serializePlanEntry(entry));
      continue;
    }
    const outcome = await entry.execute();
    if (entry.resolution === "ready" && outcome.succeeded) {
      pushed += 1;
    }
    results.push({ ...serializePlanEntry(entry), outcome });
  }
  await writeCloneState(targetDir, state);

  return { dryRun, pushed, entries: results, unchanged, notices };
}

/**
 * Builds and verifies every record update one candidate needs (the Note
 * record's own text, any table attachments, or both), or undefined (with
 * the reason recorded in `summary`) if any safety gate refuses. When a Note
 * text update is included, it's always `updates[0]` - callers rely on that
 * to know which result in a batch is the Note record's.
 */
async function prepareUpdate(
  session: IcloudSession,
  ckdatabasewsUrl: string,
  dsid: string,
  zone: NoteZone,
  targetDir: string,
  record: CloudKitRecord,
  entry: CloneStateNoteEntry,
  localText: string,
  trackedFileAttachmentIds: ReadonlySet<string>,
  replicaId: Uint8Array,
  modificationDateMs: number,
  titleMode: TitleMode,
  summary: PushSummary,
  requestedTitle?: string | undefined,
  tables: TableStructureOptions = { create: false, delete: false },
): Promise<PreparedCandidate | undefined> {
  const createTables = tables.create;
  // The mode has to reach the classifier, not just this function: it decides
  // whether `markdownText` (which the local file is a copy of) omits the
  // title, and the round-trip gate has to run on that same projection.
  if (storesTextAsAsset(record)) {
    // Checked before classifying: the record re-read here has no inline
    // text, so it would otherwise be refused as "(missing-body)".
    summary.refused.push(
      `${entry.file}: this note ${TEXT_AS_ASSET_REASON} - it can't be safely edited. ` +
        `Run "icloud-md restore ${entry.file}" to discard your local edit.`,
    );
    return undefined;
  }
  const classified = classifyNoteRecord(record, { titleMode });
  if (classified.status !== "ok") {
    const reason = classified.status === "unsyncable" ? classified.reason : classified.status;
    summary.refused.push(`${entry.file}: remote note is no longer safely editable (${reason})`);
    return undefined;
  }
  if (!classified.publishable) {
    summary.refused.push(
      `${entry.file}: this note ${classified.unpublishableReason ?? "contains content this tool can't parse"} - it can't be safely edited. ` +
        `Run "icloud-md restore ${entry.file}" to discard your local edit.`,
    );
    return undefined;
  }

  const creatingTables = createTables && findMarkdownTableBlocks(localText).length > 0;
  if (creatingTables && entry.sharedZoneOwner !== undefined) {
    summary.refused.push(`${entry.file}: --create-tables only works in your own notes, not in a note shared with you`);
    return undefined;
  }
  if (classified.embedSlots.length > 0 || creatingTables) {
    return prepareEmbedCandidate(
      session,
      ckdatabasewsUrl,
      dsid,
      zone,
      targetDir,
      record,
      classified,
      entry,
      localText,
      trackedFileAttachmentIds,
      replicaId,
      modificationDateMs,
      summary,
      requestedTitle,
      { create: creatingTables || createTables, delete: tables.delete },
    );
  }

  const parsed = parseLocalMarkdown(localText);
  if (parsed.status !== "ok") {
    summary.refused.push(`${entry.file}: ${parsed.reason}. Run "icloud-md restore ${entry.file}" to discard your local edit.`);
    return undefined;
  }
  const desired = restoreStrippedTitle(classified, parsed, entry, summary, requestedTitle);
  if (!desired) {
    return undefined;
  }
  const textUpdate = prepareNoteTextUpdate(record, classified.bodyText, desired, classified.embedSlots, replicaId, entry, summary);
  if (!textUpdate) {
    return undefined;
  }
  if (textUpdate.status === "unchanged") {
    // Nothing to send: either the file differs from the base copy only
    // cosmetically (markdown notation, not content), or it was a candidate
    // solely because it carries an `apple-note-title` that turned out to
    // record the title the note already has.
    return { updates: [], noteTextUpdated: false };
  }
  const fields = buildNoteUpdateFields(record, textUpdate.payloadBase64, desired.text, modificationDateMs);
  return {
    updates: [noteRecordUpdate(record, entry, fields)],
    noteTextUpdated: true,
    retitledTo: requestedRetitle(classified, requestedTitle),
  };
}

/**
 * The embed-bearing note path (tables, and - since Step 1 of the formatting
 * plan, 2026-07-17 - unrenderable embeds carried as inline markers).
 * `planEmbedRepresentations` locates each embed slot's local representation
 * (verbatim marker or rendered markdown table block, by document order,
 * matching how `resolveNoteAttachments` substituted them on read) and
 * reconstructs the placeholder-form body text. Changed tables are diffed
 * and applied; markers pass through untouched (their placeholders and
 * `attachmentInfo` runs stay exactly as they are); if the surrounding prose
 * changed too, the Note record's own text updates as well - all as one
 * atomic `records/modify` batch.
 */
async function prepareEmbedCandidate(
  session: IcloudSession,
  ckdatabasewsUrl: string,
  dsid: string,
  zone: NoteZone,
  targetDir: string,
  record: CloudKitRecord,
  classified: OkNoteRecordResult,
  entry: CloneStateNoteEntry,
  localText: string,
  trackedFileAttachmentIds: ReadonlySet<string>,
  replicaId: Uint8Array,
  modificationDateMs: number,
  summary: PushSummary,
  requestedTitle?: string | undefined,
  tables: TableStructureOptions = { create: false, delete: false },
): Promise<PreparedCandidate | undefined> {
  const createTables = tables.create;
  // A note that has tables and gains (or loses) some: the last-synced copy says what the
  // existing tables looked like, so the new ones can be told apart.
  let existingTableGrids: string[][][] | undefined;
  let existingTableContexts: string[] | undefined;
  if ((createTables || tables.delete) && classified.embedSlots.some((slot) => slot.kind === "attachment" && isTableUti(slot.ref.typeUti))) {
    const base = await readBaseCopy(targetDir, record.recordName);
    const basePlan = base === undefined ? undefined : planEmbedRepresentations(base, classified.embedSlots, trackedFileAttachmentIds);
    if (basePlan?.ok) {
      existingTableGrids = basePlan.tables.map((table) => table.block.grid);
      existingTableContexts = basePlan.tables.map((table) => lineAbove(base!.replace(/\r\n?/g, "\n"), table.block.startLine));
    }
  }
  const plan = planEmbedRepresentations(localText, classified.embedSlots, trackedFileAttachmentIds, {
    createTables,
    deleteTables: tables.delete,
    ...(existingTableGrids ? { existingTableGrids } : {}),
    ...(existingTableContexts ? { existingTableContexts } : {}),
  });
  if (!plan.ok) {
    summary.refused.push(`${entry.file}: ${plan.reason}. Run "icloud-md restore ${entry.file}" to discard your local edit.`);
    return undefined;
  }
  // The placeholder-form markdown (markers and table blocks re-spliced to
  // U+FFFC) is what parses back into the desired text + formatting.
  const parsed = parseLocalMarkdown(plan.reconstructedBodyText);
  if (parsed.status !== "ok") {
    summary.refused.push(`${entry.file}: ${parsed.reason}. Run "icloud-md restore ${entry.file}" to discard your local edit.`);
    return undefined;
  }
  // Easy to miss and silently corrupting if it is: that reconstruction is
  // relative to the *whole* note, so the title has to be back in place
  // before any offset into it is computed - the splice that carries the
  // prose edit, and the attributeRun ranges the reconciler addresses. (The
  // slots themselves are unaffected: a note whose title paragraph holds a
  // placeholder is never stripped, so every slot is in the body either way.)
  const desired = restoreStrippedTitle(classified, parsed, entry, summary, requestedTitle);
  if (!desired) {
    return undefined;
  }

  if (plan.deletedSlots.length > 0 && entry.sharedZoneOwner !== undefined) {
    summary.refused.push(`${entry.file}: --delete-tables only works in your own notes, not in a note shared with you`);
    return undefined;
  }
  const deletedTableIds = plan.deletedSlots.map((i) => {
    const slot = classified.embedSlots[i]!;
    return slot.kind === "attachment" ? slot.ref.attachmentIdentifier : "";
  });
  const attachmentRecords =
    plan.tables.length === 0 && deletedTableIds.length === 0
      ? []
      : await lookupRecords(
          session,
          ckdatabasewsUrl,
          dsid,
          zone.database,
          zone.zoneID,
          [...plan.tables.map((table) => table.ref.attachmentIdentifier), ...deletedTableIds],
        );
  const attachmentByName = new Map(attachmentRecords.map((r) => [r.recordName, r]));

  // Snapshot every fetched table's current server-side bytes before the
  // per-ref loop below can move past a deleted one - matching the
  // Note-record hook above, this has to fire unconditionally, not just for
  // tables that end up getting written.
  for (const attachmentRecord of attachmentRecords) {
    if (attachmentRecord.deleted === true) {
      continue;
    }
    const mergeableValue = attachmentRecord.fields.MergeableDataEncrypted?.value;
    if (typeof mergeableValue === "string") {
      await recordVersion(targetDir, {
        recordName: attachmentRecord.recordName,
        recordType: "Attachment",
        field: "MergeableDataEncrypted",
        recordChangeTag: attachmentRecord.recordChangeTag ?? "",
        valueBase64: mergeableValue,
        noteRecordName: record.recordName,
      });
    }
  }

  const updates: RecordUpdate[] = [];
  for (const { ref, block } of plan.tables) {
    const attachmentRecord = attachmentByName.get(ref.attachmentIdentifier);
    if (!attachmentRecord || attachmentRecord.deleted === true) {
      summary.conflicts.push(`${entry.file}: a table in this note no longer exists remotely - run "pull" to reconcile`);
      return undefined;
    }
    const result = prepareTableAttachmentUpdate(attachmentRecord, block.grid, replicaId);
    if (!result.ok) {
      summary.refused.push(
        `${entry.file}: ${result.reason}. Run "icloud-md restore ${entry.file}" to discard your local edit.`,
      );
      return undefined;
    }
    if (result.changed) {
      updates.push({
        recordName: attachmentRecord.recordName,
        recordType: "Attachment",
        recordChangeTag: attachmentRecord.recordChangeTag ?? "",
        fields: { MergeableDataEncrypted: { value: result.mergeableDataBase64 } },
        parentRecordName: attachmentRecord.parentRecordName,
      });
    }
  }

  // Deleted tables: Apple's own shape - the Attachment record stays, marked
  // `Deleted: 1`, in the same batch as the note text losing its placeholder.
  for (const id of deletedTableIds) {
    const attachmentRecord = attachmentByName.get(id);
    if (!attachmentRecord || attachmentRecord.deleted === true) {
      summary.conflicts.push(`${entry.file}: a table in this note no longer exists remotely - run "pull" to reconcile`);
      return undefined;
    }
    updates.push({
      recordName: attachmentRecord.recordName,
      recordType: "Attachment",
      recordChangeTag: attachmentRecord.recordChangeTag ?? "",
      fields: { Deleted: { value: 1 } },
      parentRecordName: attachmentRecord.parentRecordName,
    });
  }

  // A retitle has to reach the note record even when every byte of the body
  // is where it was: this note is a candidate at all because its frontmatter
  // asked for a new title, and the body comparison alone would drop it.
  const retitledTo = requestedRetitle(classified, requestedTitle);
  // New tables: an Attachment record each (created before the note update
  // points at it), and the note's embed structure grows by exactly them.
  const creates: RecordCreate[] = [];
  let expectedSlots: readonly EmbedSlot[] = classified.embedSlots;
  const newEmbeds: { ordinal: number; attachmentId: string }[] = [];
  if (plan.newTables.length > 0) {
    const ids = plan.newTables.map(() => randomUUID().toUpperCase());
    try {
      for (const [i, table] of plan.newTables.entries()) {
        const bytes = buildNewTableDocument(table.block.grid, replicaId);
        creates.push({
          recordName: ids[i]!,
          recordType: "Attachment",
          fields: tableAttachmentCreateFields(record.recordName, zone.zoneID.zoneName, bytes.toString("base64"), Date.now()),
        });
        newEmbeds.push({ ordinal: table.ordinal, attachmentId: ids[i]! });
      }
    } catch (cause) {
      summary.refused.push(`${entry.file}: can't create a table here: ${cause instanceof Error ? cause.message : String(cause)}`);
      return undefined;
    }
    expectedSlots = plan.order.map((o) =>
      o.kind === "slot"
        ? classified.embedSlots[o.slotIndex]!
        : { kind: "attachment" as const, ref: { attachmentIdentifier: ids[o.newIndex]!, typeUti: TABLE_UTI } },
    );
  }
  if (plan.deletedSlots.length > 0 && plan.newTables.length === 0) {
    expectedSlots = plan.order.map((o) => classified.embedSlots[(o as { slotIndex: number }).slotIndex]!);
  }
  let noteTextUpdated = false;
  if (plan.reconstructedBodyText !== classified.markdownText || retitledTo !== undefined || creates.length > 0) {
    const textUpdate = prepareNoteTextUpdate(
      record,
      classified.bodyText,
      desired,
      expectedSlots,
      replicaId,
      entry,
      summary,
      newEmbeds,
      plan.deletedSlots,
    );
    if (!textUpdate) {
      return undefined;
    }
    if (textUpdate.status === "ok") {
      const fields = buildNoteUpdateFields(record, textUpdate.payloadBase64, desired.text, modificationDateMs);
      updates.unshift(noteRecordUpdate(record, entry, fields));
      noteTextUpdated = true;
    }
    // "unchanged": the markdown differs only cosmetically from the remote
    // rendering - no note-text update needed (tables may still update).
  }

  if ((creates.length > 0 || deletedTableIds.length > 0) && !noteTextUpdated) {
    summary.refused.push(`${entry.file}: couldn't place the new table(s) in the note - refusing to push`);
    return undefined;
  }
  if (updates.length === 0) {
    // Every table's diff resolved to a no-op and the surrounding prose
    // didn't change either - `readLocalNote` said "modified", but nothing
    // about the note's actual content differs from the last sync.
    return { updates: [], noteTextUpdated: false };
  }
  return { updates, noteTextUpdated, retitledTo, ...(creates.length > 0 ? { creates } : {}) };
}

/**
 * Builds the note-text payload that carries a renamed file's new title.
 *
 * Only the title paragraph changes: the body is taken from the *remote*
 * record verbatim, not from the renamed file. A move pair has never pushed
 * the file's contents (an edit made in the same breath as a rename lands on
 * the next push, once the note is tracked at its new path), and keeping that
 * true here means a retitle is the single smallest edit that can express
 * itself - which is also what keeps it clear of every U+FFFC placeholder in
 * the body.
 *
 * `retitle` comes back undefined when the note already has this title, which
 * is how renaming `Foo 2.md` (pull's collision spelling of a note genuinely
 * titled "Foo") back to `Foo.md` resolves: the local name catches up, and
 * nothing is sent.
 */
export function prepareRetitle(
  record: CloudKitRecord,
  pair: { entry: CloneStateNoteEntry; toFile: string; newTitle?: string | undefined; keyRemoved?: boolean | undefined },
  replicaId: Uint8Array,
  titleMode: TitleMode,
):
  | { ok: true; retitle: { payloadBase64: string; plainText: string } | undefined }
  | { ok: false; resolution: "refused" | "conflict"; reason: string } {
  // Undo whatever asked for the retitle: a new name, a removed key, or both.
  const oldName = path.posix.basename(pair.entry.file);
  const renamed = path.posix.basename(pair.toFile) !== oldName;
  const undo =
    pair.keyRemoved === true
      ? `put "${NOTE_TITLE_KEY}" back${renamed ? ` and rename the file back to ${oldName}` : ""}`
      : `rename the file back to ${oldName}`;
  const refused = (reason: string): { ok: false; resolution: "refused"; reason: string } => ({
    ok: false,
    resolution: "refused",
    reason: `${reason} - ${undo}, or retitle the note in Notes instead`,
  });

  const classified = classifyNoteRecord(record, { titleMode });
  if (classified.status !== "ok") {
    const detail = classified.status === "unsyncable" ? classified.reason : classified.status;
    return refused(`renaming this note would retitle it, but the note is no longer safely editable (${detail})`);
  }
  if (!classified.publishable) {
    return refused(
      `renaming this note would retitle it, but this note ${classified.unpublishableReason ?? "contains content this tool can't parse"}`,
    );
  }
  if (classified.titleStripped !== true || classified.format === undefined) {
    // The one note a filename-as-title vault leaves title-in-body: its title
    // paragraph holds an embed placeholder, so the file name never carried
    // the title and renaming the file didn't express one.
    return refused("this note's title contains an embedded object, so its file name doesn't carry the title");
  }

  const { title, body } = splitTitleParagraph(classified.format);
  if (title !== undefined && (title.text === pair.newTitle || carriedTitleSpelling(title.text) === pair.newTitle)) {
    // The name changed but the title it spells didn't - renaming `Foo 2.md`
    // (pull's collision spelling) to `Foo.md` is the local name catching up
    // with a note genuinely titled "Foo". Short-circuited on the title's
    // *text* rather than left to the payload comparison below, because
    // rebuilding the paragraph would also restyle it, and this is a rename
    // that expresses no new title at all.
    // The second arm is the trailing-whitespace equivalence: a file name
    // only ever carries a title's trimmed spelling, so a name spelling
    // exactly that expresses no new title either - the remote spelling
    // wins. Stripping the whitespace on purpose still works, through
    // `apple-note-title` (see `requestedRetitle`, which compares exactly).
    return { ok: true, retitle: undefined };
  }

  const desired = restoreTitleParagraphText(titleParagraphFromFilename(pair.newTitle ?? ""), body);
  // The refusals `prepareNoteTextUpdate` records name the file and advise
  // `restore`, which is the wrong advice for a rename; the detail is still
  // worth keeping, so it's re-framed rather than re-worded.
  const summary: PushSummary = { conflicts: [], refused: [] };
  const textUpdate = prepareNoteTextUpdate(
    record,
    classified.bodyText,
    desired,
    classified.embedSlots,
    replicaId,
    { ...pair.entry, file: pair.toFile },
    summary,
  );
  if (!textUpdate) {
    const conflict = summary.conflicts[0];
    if (conflict !== undefined) {
      return { ok: false, resolution: "conflict", reason: conflict };
    }
    const detail = (summary.refused[0] ?? "the new title couldn't be applied").replace(`${pair.toFile}: `, "");
    return refused(`renaming this note would retitle it, but ${detail}`);
  }
  if (textUpdate.status === "unchanged") {
    return { ok: true, retitle: undefined };
  }
  return { ok: true, retitle: { payloadBase64: textUpdate.payloadBase64, plainText: desired.text } };
}

/**
 * The title a local file expresses, in a vault where the file name is the
 * title: what its name spells, unless it carries an `apple-note-title`,
 * which outranks the name.
 *
 * The precedence is not a preference - it's the only reading that isn't
 * lossy. A file is called "Untitled.md" precisely *because* its title
 * wouldn't fit in a name, so taking the name at face value would retitle the
 * note to "Untitled". Used for both a rename (which retitles) and a create
 * (which titles a new note); a copy of an Untitled note therefore keeps the
 * title it was copied from rather than becoming "Untitled" itself.
 */
export function titleExpressedByFile(file: string, recordedTitles: ReadonlyMap<string, string>): string {
  return recordedTitles.get(file) ?? titleFromNoteFileName(file);
}

/**
 * What a tracked note's `apple-note-title` asks of push, in a vault where the
 * file name is the title (an in-body vault never reads the key, and keeps
 * whatever state recorded).
 *
 * `requestedTitle` is the title the file asks for: the key's value, or - when
 * a key the last sync recorded has been removed - the title the file name
 * spells, since that's the only other title the removal could mean, and
 * without it there would be no way to drop a title pull had to write out.
 * `recordedTitle` is what state should hold as `frontmatterTitle` once that's
 * settled, so a clean note whose two agree has nothing to push.
 *
 * Three readings are deliberately not requests. A key that can't be read
 * (YAML that doesn't parse, an empty value) is a file mid-edit, and a file
 * with no id-stamped envelope never said anything about the key (see
 * `NoteTitleKey`), so in both state's value stands and nothing is asked.
 * And a removal from a file whose name may be one pull numbered
 * (`nameMayBeNumbered`) isn't taken as a title anyone chose: the title is
 * left alone, state keeps the old key so the question stays open, and the
 * `notice` says why - without holding back the rest of the note's push.
 */
export function titleKeyIntent(
  key: NoteTitleKey,
  entry: CloneStateNoteEntry,
  file: string,
  options: { filenameAsTitle: boolean; nameMayBeNumbered: (file: string) => boolean },
): { requestedTitle?: string | undefined; recordedTitle: string | undefined; keyRemoved?: true; notice?: string | undefined } {
  if (!options.filenameAsTitle) {
    return { recordedTitle: entry.frontmatterTitle };
  }
  switch (key.kind) {
    case "stated":
      return { requestedTitle: key.title, recordedTitle: key.title };
    case "unmarked":
    case "unreadable":
      return { recordedTitle: entry.frontmatterTitle };
    case "absent":
      if (entry.frontmatterTitle === undefined) {
        return { recordedTitle: undefined };
      }
      if (options.nameMayBeNumbered(file)) {
        return {
          recordedTitle: entry.frontmatterTitle,
          notice:
            `${file}: its "${NOTE_TITLE_KEY}" was removed, which asks for the title the file name spells - but ` +
            `"${titleFromNoteFileName(file)}" may carry a number pull added to keep two names apart, so the ` +
            `note keeps its title. Rename the file to the title you want, set "${NOTE_TITLE_KEY}" to it, or put the old key back.`,
        };
      }
      return { requestedTitle: titleFromNoteFileName(file), recordedTitle: undefined, keyRemoved: true };
  }
}

/**
 * The title side of a local move: what the moved file asks the note to be
 * called, and what state records as `frontmatterTitle` afterwards.
 *
 * A rename asks for the title the new name (or the file's
 * `apple-note-title`) spells. A key the last sync recorded that the moved
 * file no longer carries asks for the name's title even when the name didn't
 * change, exactly as it does for a note left in place (see
 * `titleKeyIntent`) - and, as there, not when the name may be one pull
 * numbered. That's judged against where pull put it, `entry.file`, and only
 * when the move kept the name: a name the move changed is one the user
 * chose. Only a pair matched by id has an envelope whose missing key means
 * anything; the fallbacks pair files that carry no usable id, and such a
 * file never recorded a title.
 */
export function moveTitleIntent(
  pair: { recordName: string; entry: CloneStateNoteEntry; toFile: string },
  file: { titleKey: NoteTitleKey; noteId?: string | undefined },
  recordedTitles: ReadonlyMap<string, string>,
  options: { filenameAsTitle: boolean; nameMayBeNumbered: (file: string) => boolean },
): { newTitle?: string | undefined; keyRemoved: boolean; recordedTitle: string | undefined; notice?: string | undefined } {
  const renamed = path.posix.basename(pair.toFile) !== path.posix.basename(pair.entry.file);
  const intent = titleKeyIntent(
    file.titleKey.kind === "absent" && file.noteId !== pair.recordName ? { kind: "unmarked" } : file.titleKey,
    pair.entry,
    pair.toFile,
    { filenameAsTitle: options.filenameAsTitle, nameMayBeNumbered: () => !renamed && options.nameMayBeNumbered(pair.entry.file) },
  );
  const keyRemoved = intent.keyRemoved === true;
  const newTitle = titleExpressedByFile(pair.toFile, recordedTitles);
  const retitled = options.filenameAsTitle && (newTitle !== titleFromNoteFileName(pair.entry.file) || keyRemoved);
  return { newTitle: retitled ? newTitle : undefined, keyRemoved, recordedTitle: intent.recordedTitle, notice: intent.notice };
}

/** Whether a note's file name may be one `uniqueFileName` numbered: it ends
 * in " 2" onwards *and* the unnumbered name is taken in the same directory,
 * which is the only reason pull would have numbered it. A name that merely
 * ends in a number (`Q3-Q4 2024.md`) with no such sibling is the user's. */
function mayBeNumberedName(file: string, takenFiles: ReadonlySet<string>): boolean {
  const match = /^(.*) ([0-9]+)$/.exec(path.posix.basename(file, ".md"));
  if (match?.[1] === undefined || match[2] === undefined || Number(match[2]) < 2) {
    return false;
  }
  const sibling = path.posix.join(path.posix.dirname(file), `${match[1]}.md`).toLowerCase();
  return takenFiles.has(sibling);
}

/**
 * What a retitle leaves for the reader to expect, since push never renames a
 * file: the name catches up on the next `pull`, along exactly the path a
 * retitle made on another device takes. A title no file name can hold has no
 * rename coming at all - it keeps living in frontmatter, which is what the
 * key was for in the first place.
 */
function retitleRemark(title: string): string {
  return titleIsRepresentable(title)
    ? `retitled to "${title}" - the next "pull" renames this file to match`
    : `retitled to "${title}" - ${representabilityProblem(title) ?? "a file name can't hold it"}, so it stays in "${NOTE_TITLE_KEY}"`;
}

/**
 * What an `apple-note-title` is actually asking to *change*, or undefined
 * when it asks for nothing new.
 *
 * Compared on the title's text: a key that merely records what the note is
 * already called is the ordinary state of a note whose name can't carry its
 * title, and treating that as a retitle would rebuild the paragraph - and so
 * strip the real one's styling - on every push, forever.
 */
function requestedRetitle(classified: OkNoteRecordResult, requestedTitle: string | undefined): string | undefined {
  if (requestedTitle === undefined || classified.titleStripped !== true) {
    return undefined;
  }
  return requestedTitle === classified.format?.[0]?.text ? undefined : requestedTitle;
}

/**
 * `parseNoteMarkdown`, plus the read-back check literal lines owe: markdown
 * Apple Notes can't express is pushed as literal text, which is only safe
 * if the next pull renders it into a file that parses back to the same
 * note - otherwise the push would leave the note read-only. Notes with no
 * literal lines skip the check; nothing about them changed.
 */
function parseLocalMarkdown(markdown: string): ParseNoteMarkdownResult {
  const parsed = parseNoteMarkdown(markdown);
  if (parsed.status === "ok" && parsed.literalLines > 0 && !readsBackFaithfully(parsed.paragraphs)) {
    return {
      status: "unsupported",
      reason:
        "markdown Apple Notes can't express would be carried as literal text, but it wouldn't read back as the same note on the next pull",
    };
  }
  return parsed;
}

/**
 * Puts a note's title paragraph back in front of a body-only local parse,
 * for the vault shape that keeps titles in file names. A no-op - the parse
 * handed straight back - whenever the working file already carries its own
 * title, which covers every in-body vault and the individual notes a
 * filename-as-title vault can't strip.
 *
 * The title comes from the live remote record, style and inline runs intact,
 * and deliberately *not* from the file name. A file name is a lossy record
 * of the title it was derived from - pull's collision uniquifier turns a
 * second "Foo" into `Foo 2.md`, and a title too long for a name will land in
 * `apple-note-title` - so re-deriving one here would rewrite the titles of
 * notes nobody touched. The file name only becomes authoritative when the
 * user *changes* it, and that arrives as a move pair rather than as an
 * update to the file in place.
 *
 * `requestedTitle` is the exception that proves that rule: an
 * `apple-note-title` the file states outright. It is not a re-derivation and
 * carries no loss - it's an exact string the user wrote - so it outranks the
 * record. Applied only when it actually differs from the note's current
 * title: an equal one is the ordinary record of an unrepresentable title,
 * and rebuilding the paragraph for it would restyle a title nobody touched.
 *
 * Nothing here renames the file to match. That is pull's job, on the next
 * pull, through exactly the path a retitle made on another device takes -
 * `renameForRemoteTitle`, which honours `--defer-renames` and clears the
 * frontmatter key once the name can carry the title itself.
 */
export function restoreStrippedTitle(
  classified: OkNoteRecordResult,
  parsed: { text: string; paragraphs: FormatParagraph[] },
  entry: CloneStateNoteEntry,
  summary: PushSummary,
  requestedTitle?: string | undefined,
): { text: string; paragraphs: FormatParagraph[] } | undefined {
  if (classified.titleStripped !== true) {
    if (requestedTitle !== undefined) {
      // The one note a filename-as-title vault leaves title-in-body: its
      // title paragraph holds an embed placeholder. Refused rather than
      // ignored - silently dropping a title the user asked for would look
      // like the push succeeded at something it never attempted.
      summary.refused.push(
        `${entry.file}: this note's title contains an embedded object, so "${NOTE_TITLE_KEY}" can't retitle it - ` +
          "retitle it in Notes instead.",
      );
      return undefined;
    }
    return parsed;
  }
  // `format` is defined for anything publishable, which every caller has
  // already gated on; the guard keeps that an assertion rather than a cast,
  // since guessing at a missing title would push a note's body up into it.
  const current = classified.format?.[0];
  if (current === undefined) {
    summary.refused.push(`${entry.file}: the remote note has no title paragraph to restore - refusing to edit`);
    return undefined;
  }
  const retitle = requestedRetitle(classified, requestedTitle);
  const title = retitle !== undefined ? titleParagraphFromFilename(retitle) : current;
  return restoreTitleParagraphText(title, parsed.paragraphs);
}

function noteRecordUpdate(record: CloudKitRecord, entry: CloneStateNoteEntry, fields: Record<string, { value: unknown }>): RecordUpdate {
  return {
    recordName: record.recordName,
    recordType: "Note",
    recordChangeTag: entry.recordChangeTag,
    fields,
    // The captured shared-zone Note updates omit the record-hierarchy
    // parent, unlike private ones (which echo it) and unlike shared
    // Attachment updates (which keep it) - see the 2026-07-17 capture.
    parentRecordName: entry.sharedZoneOwner === undefined ? record.parentRecordName : undefined,
  };
}

/** A prepared note-text payload, or "unchanged" when the desired content is
 * already exactly what the remote document holds (text and formatting alike -
 * a cosmetic markdown difference in the file resolves to a no-op). */
type NoteTextUpdate = { status: "ok"; payloadBase64: string } | { status: "unchanged" };

/**
 * Builds and verifies the new TextDataEncrypted payload for a note's own
 * text, or undefined (with the reason recorded in `summary`) if any safety
 * gate refuses. `currentBodyText` is what the remote document is expected
 * to currently decode to; `desired` is the parsed local markdown - its
 * plain text drives the splice, its paragraphs drive the formatting
 * reconciler. `expectedSlots` is the note's embed structure, which the edit
 * must leave exactly alone: the text splice may not touch a U+FFFC
 * placeholder, and the rebuilt document must decode to the same slots it
 * started with. The rebuilt document must also decode to the desired
 * formatting projection - the write-side half of Step 2's round-trip gate.
 *
 * Exported for its test: the `TextDataAsset` refusal below is the last gate
 * every note-text write passes through, and must hold even for a record
 * that also carries inline text.
 */
export function prepareNoteTextUpdate(
  record: CloudKitRecord,
  currentBodyText: string,
  desired: { text: string; paragraphs: FormatParagraph[] },
  expectedSlots: readonly EmbedSlot[],
  replicaId: Uint8Array,
  entry: CloneStateNoteEntry,
  summary: PushSummary,
  newEmbeds: readonly { ordinal: number; attachmentId: string }[] = [],
  deletedOrdinals: readonly number[] = [],
): NoteTextUpdate | undefined {
  const textField = record.fields.TextDataEncrypted;
  if (!textField || typeof textField.value !== "string") {
    summary.refused.push(`${entry.file}: remote note has no readable text data`);
    return undefined;
  }
  if (storesTextAsAsset(record)) {
    // Very large notes move their text into a separate asset; that write
    // path is completely unexplored, so leave those alone - even when the
    // record also carries inline text, as one with its asset body inlined
    // (see `inlineAssetBodies`) would.
    summary.refused.push(`${entry.file}: remote note stores its text as an asset - refusing to edit`);
    return undefined;
  }

  const raw = new Uint8Array(decompressNoteDocument(Buffer.from(textField.value, "base64")));
  if (!noteDocumentRoundTrips(raw)) {
    summary.refused.push(
      `${entry.file}: the note's document doesn't round-trip byte-for-byte through our model - refusing to edit`,
    );
    return undefined;
  }

  // The splice diff must steer clear of every U+FFFC placeholder:
  // tombstoning one (or typing a literal one) would sever the CRDT character
  // its attachmentInfo run points at, even if the visible text ends up with
  // the right placeholder count. Embeds can't be moved through this tool.
  // The one exception: placeholders for tables this push creates
  // (`newEmbeds`). Those are spliced in as a private-use sentinel, never as
  // U+FFFC: two identical placeholders would let the diff keep an existing
  // table's character where the new one belongs (and move that table). The
  // sentinel is swapped for U+FFFC in place after the edit - same length, so
  // no offset moves.
  let spliceText = desired.text;
  if (newEmbeds.length > 0) {
    if (desired.text.includes(NEW_EMBED_SENTINEL) || currentBodyText.includes(NEW_EMBED_SENTINEL)) {
      summary.refused.push(`${entry.file}: the note contains the character U+E000 - refusing to create tables in it`);
      return undefined;
    }
    const offsets: number[] = [];
    for (let i = 0; i < desired.text.length; i += 1) {
      if (desired.text[i] === OBJECT_REPLACEMENT_CHARACTER) offsets.push(i);
    }
    const chars = desired.text.split("");
    for (const embed of newEmbeds) {
      const at = offsets[embed.ordinal];
      if (at === undefined) {
        summary.refused.push(`${entry.file}: lost track of a new table's position - refusing to push`);
        return undefined;
      }
      chars[at] = NEW_EMBED_SENTINEL;
    }
    spliceText = chars.join("");
  }
  // Placeholders of tables this push deletes: marked with their own sentinel
  // in the current text (in place, same length), so the splice removes
  // exactly those and the gate below still forbids touching any other.
  let currentForSplice = currentBodyText;
  if (deletedOrdinals.length > 0) {
    if (currentBodyText.includes(DELETED_EMBED_SENTINEL) || desired.text.includes(DELETED_EMBED_SENTINEL)) {
      summary.refused.push(`${entry.file}: the note contains the character U+E001 - refusing to delete tables in it`);
      return undefined;
    }
    const placeholderOffsets: number[] = [];
    for (let i = 0; i < currentBodyText.length; i += 1) {
      if (currentBodyText[i] === OBJECT_REPLACEMENT_CHARACTER) placeholderOffsets.push(i);
    }
    const chars = currentBodyText.split("");
    for (const ordinal of deletedOrdinals) {
      const at = placeholderOffsets[ordinal];
      if (at === undefined) {
        summary.refused.push(`${entry.file}: lost track of a deleted table's position - refusing to push`);
        return undefined;
      }
      chars[at] = DELETED_EMBED_SENTINEL;
    }
    currentForSplice = chars.join("");
  }
  const splices = computeSplices(currentForSplice, spliceText);
  const spliceTouchesPlaceholder = splices.some(
    (splice) =>
      currentForSplice.slice(splice.start, splice.start + splice.deleteLength).includes(OBJECT_REPLACEMENT_CHARACTER) ||
      splice.insertText.includes(OBJECT_REPLACEMENT_CHARACTER),
  );
  if (spliceTouchesPlaceholder) {
    summary.refused.push(
      `${entry.file}: this edit would delete or move an embedded object - embeds can only be edited in Notes itself. ` +
        `Run "icloud-md restore ${entry.file}" to discard your local edit.`,
    );
    return undefined;
  }

  try {
    const doc = parseNoteDocument(raw);
    if (doc.text !== currentBodyText) {
      summary.refused.push(`${entry.file}: decoder disagreement on the note's current text - refusing to edit`);
      return undefined;
    }
    if (deletedOrdinals.length > 0) {
      doc.text = currentForSplice;
    }
    const textChanged = applyTextEdit(doc, spliceText, { replicaId });
    if (doc.text.includes(DELETED_EMBED_SENTINEL)) {
      summary.refused.push(`${entry.file}: a deleted table's placeholder survived the edit - refusing to push`);
      return undefined;
    }
    // Where the new tables' sentinels landed, in order - matched to
    // `newEmbeds` in ordinal order, then swapped for U+FFFC.
    const sentinelOffsets: number[] = [];
    for (let i = 0; i < doc.text.length; i += 1) {
      if (doc.text[i] === NEW_EMBED_SENTINEL) sentinelOffsets.push(i);
    }
    if (sentinelOffsets.length !== newEmbeds.length) {
      summary.refused.push(`${entry.file}: placed ${sentinelOffsets.length} of ${newEmbeds.length} new table(s) - refusing to push`);
      return undefined;
    }
    if (newEmbeds.length > 0) {
      doc.text = doc.text.split(NEW_EMBED_SENTINEL).join(OBJECT_REPLACEMENT_CHARACTER);
    }
    const reconciled = reconcileNoteFormat(doc, desired.paragraphs, replicaId);
    if (!reconciled.ok) {
      summary.refused.push(
        `${entry.file}: ${reconciled.reason}. Run "icloud-md restore ${entry.file}" to discard your local edit.`,
      );
      return undefined;
    }
    if (newEmbeds.length > 0) {
      const byOrdinal = [...newEmbeds].sort((a, b) => a.ordinal - b.ordinal);
      attachNewTableEmbeds(doc, byOrdinal.map((embed, i) => ({ offset: sentinelOffsets[i]!, attachmentId: embed.attachmentId })));
    } else if (!textChanged && !reconciled.changed) {
      return { status: "unchanged" };
    }
    validateDocumentInvariants(doc);
    const compressed = compressNoteDocument(encodeNoteDocument(doc));
    if (decodeNoteBodyText(compressed) !== desired.text) {
      summary.refused.push(`${entry.file}: rebuilt document failed decode verification - refusing to push`);
      return undefined;
    }
    // The embed structure must have come through the edit untouched - same
    // slots, same order, same identities (this also backstops
    // `adjustAttributeRuns`'s never-grow-an-attachmentInfo-run guard).
    const rebuiltSlots = decodeNoteEmbedSlots(compressed);
    if (rebuiltSlots === undefined || !embedSlotsEqual(rebuiltSlots, expectedSlots)) {
      summary.refused.push(`${entry.file}: rebuilt document failed embed-structure verification - refusing to push`);
      return undefined;
    }
    // The rebuilt document must decode to the desired formatting, verified
    // independently from the reconciler's own bookkeeping (fresh decode of
    // the actual bytes about to be uploaded).
    const rebuiltString = decodeNoteString(compressed);
    const rebuiltFormat = decodeNoteFormat(rebuiltString.string, rebuiltString.attributeRun);
    if (rebuiltFormat.status !== "ok" || !formatsRoundTripEqual(rebuiltFormat.paragraphs, desired.paragraphs)) {
      summary.refused.push(`${entry.file}: rebuilt document failed formatting verification - refusing to push`);
      return undefined;
    }
    return { status: "ok", payloadBase64: compressed.toString("base64") };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    summary.refused.push(`${entry.file}: ${message}`);
    return undefined;
  }
}

/** Stands in for a new table's U+FFFC during the text splice (see
 * `prepareNoteTextUpdate`). Private use: never in a note Apple wrote. */
const NEW_EMBED_SENTINEL = "\uE000";
/** Marks a deleted table's U+FFFC during the splice (same idea). */
const DELETED_EMBED_SENTINEL = "\uE001";

/** Which table changes a push may make besides editing existing tables. */
interface TableStructureOptions {
  create: boolean;
  delete: boolean;
}

function embedSlotsEqual(a: readonly EmbedSlot[], b: readonly EmbedSlot[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((slot, i) => {
    const other = b[i];
    if (!other) {
      return false;
    }
    if (slot.kind === "attachment") {
      return (
        other.kind === "attachment" &&
        slot.ref.attachmentIdentifier === other.ref.attachmentIdentifier &&
        slot.ref.typeUti === other.ref.typeUti
      );
    }
    return other.kind === "unknown" && slot.typeUti === other.typeUti;
  });
}

