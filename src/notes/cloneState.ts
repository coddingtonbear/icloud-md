import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CorruptStateFileError, UnsupportedVaultLayoutError } from "../errors.js";
import { isEnoent } from "../fsUtil.js";
import { readOwnPackageVersion } from "../version.js";

export interface CloneStateNoteEntry {
  file: string;
  recordChangeTag: string;
  modificationDate: number;
  /**
   * For a note shared *with* this account: the sharer's ownerRecordName,
   * i.e. which shared-database zone the note lives in. Absent for the
   * account's own (private-database) notes.
   */
  sharedZoneOwner?: string | undefined;
  /**
   * Set when this note contains content this tool couldn't fully parse (an
   * unresolvable embed, or unrecognized structure) - see the Safety
   * Guarantee Audit dev notes. `push` never trusts this field to *allow* an
   * edit - it re-derives the same check fresh from the live remote record
   * every time - but does refuse on it: a note carrying it has a plain-text
   * file, which mustn't be pushed as the note's formatting should the live
   * record have become editable since (`staleReadOnlyRefusal` in push.ts).
   * Pull re-checks these notes and clears it. Absent when the note is fully
   * publishable.
   */
  unpublishableReason?: string | undefined;
  /**
   * The Folder record this note lives in, resolving into `folders` - the
   * note's directory derives from that folder's tree position. Absent for
   * shared notes (their Folder reference points into the sharer's zone,
   * whose folder records we can't read - see the folders doc) and in state
   * files written before folder support.
   */
  folderRecordName?: string | undefined;
  /**
   * A rename this vault owes but hasn't performed: the file *name* the note
   * should have, recorded when `pull --defer-renames` computed a rename from
   * a remote retitle and left the file where it was for someone else to move
   * (see `pendingRename.ts`). Absent whenever the name on disk is already the
   * one the note wants, which is the normal case.
   *
   * A bare name rather than a path, so it survives the note being relocated
   * into a different folder before the rename is carried out.
   */
  pendingRename?: string | undefined;
  /**
   * The `apple-note-title` value the last sync left in this note's working
   * file - the title-side counterpart of the base copy. Recorded when a
   * filename-as-title pull files a title no file name can carry (see
   * `titleFilename.ts`), so `push` can tell "the key pull wrote" from "a
   * user-edited retitle request" without fetching the live record - without
   * it, such a note read as retitled on every plan forever (and an
   * individually-shared one was refused on every `status`). Absent when the
   * last sync left no key, which is the common case; also absent in state
   * written before the field existed, where one plan-time comparison against
   * the live record backfills it.
   */
  frontmatterTitle?: string | undefined;
}

/** One synced Apple Notes folder - see the folders doc for the tree design. */
export interface CloneStateFolderEntry {
  /** Decoded folder title as of the last sync ("Recipes"). */
  name: string;
  /** Parent Folder recordName for a nested folder; absent for top-level. */
  parentRecordName?: string | undefined;
  /**
   * This folder's directory name on disk - sanitized and uniquified among
   * siblings; the full path derives from ancestors' dirNames. Persisted so
   * names stay stable across pulls (buildFolderTree's preferredDirNames).
   */
  dirName: string;
  /**
   * For a folder shared *with* this account (a whole shared folder): the
   * sharer's ownerRecordName. Its tree roots under that sharer's home
   * directory (see `sharerHomes`) instead of the vault root. Absent for the
   * account's own folders.
   */
  sharedZoneOwner?: string | undefined;
  /**
   * Shared folders only: this account's permission on the folder's share
   * ("READ_WRITE" / "READ_ONLY"), from the `cloudkit.share` record's
   * `currentUserParticipant` (nested folders inherit the shared root's).
   * Absent when unknown - e.g. state written before this field existed,
   * where an incremental pull may never re-send the share record; push then
   * attempts the write and lets the server be the authority.
   */
  permission?: string | undefined;
}

/** One sharer's top-level home directory - where everything shared by that
 * user lives: their shared folders as real subdirectories, and their
 * individually-shared notes loose at its top (those notes' folder
 * membership points into the sharer's unreadable private tree - see the
 * folders doc, 2026-07-16T21:34). */
export interface CloneStateSharerHomeEntry {
  /** Display name as of the last sync - the share's OWNER participant's
   * name, email, or phone, falling back to the opaque ownerRecordName. */
  name: string;
  /** Directory name on disk (top-level, uniquified alongside the account's
   * own root folders). */
  dirName: string;
}

export interface CloneStateAttachmentEntry {
  /** Path relative to the vault root, e.g. "attachments/_7130093.jpeg". */
  file: string;
  /** The `Media` record backing this attachment's actual bytes (distinct
   * from the `Attachment` record this entry is keyed by - see dev notes). */
  mediaRecordName: string;
  /** The Media record's `Asset.fileChecksum` as of the last download - the
   * change-detection signal `pull` compares against before re-downloading. */
  mediaFileChecksum: string;
  /** Which note this attachment belongs to, so it can be cleaned up if that
   * note is deleted or dropped from tracking. */
  noteRecordName: string;
}

export interface CloneStateTableAttachmentEntry {
  /** Which note this table attachment belongs to, so it can be cleaned up
   * if that note is deleted or dropped from tracking. */
  noteRecordName: string;
}

export interface CloneStateTrashedEntry {
  /** The vault file this note lived at before it was trashed - what
   * `delete --hard <file>` resolves against once the file itself and the
   * `notes` entry are gone. */
  file: string;
  /** ms epoch of when this tool moved the note to Recently Deleted. */
  trashedAt: number;
}

export interface CloneStateAccount {
  appleId: string;
  dsid: string;
}

/** Where a vault carries its note titles - see `CloneState.titleMode`, which
 * is the only place the value is decided. Named here rather than spelled out
 * at each use so the two shapes can't quietly grow a third. */
export type TitleMode = "in-body" | "filename";

export interface CloneState {
  /**
   * On-disk layout generation. Version 2 is the folder-tree layout (notes
   * inside folder directories, per-folder attachments). State files without
   * the field are the original flat layout, which this tool no longer
   * reads - readCloneState fails loudly telling the user to re-clone
   * (backward compatibility deliberately waived, see the folders doc,
   * 2026-07-16T21:10). writeCloneState always stamps the current version.
   *
   * Versions from 2 onward are migrated *forward* automatically rather than
   * refused - see `vaultMigrations.ts`, which is the only thing that should
   * ever change this number on an existing vault.
   */
  layoutVersion?: number | undefined;
  /**
   * Which build last wrote this state file, e.g. "icloud-md 0.4.0". Purely
   * diagnostic - it identifies the engine behind a vault in bug reports and
   * nothing branches on it. Vault *shape* is `layoutVersion`'s job alone, so
   * that there's exactly one source of truth about what's on disk.
   */
  generator?: string | undefined;
  /**
   * Where this vault carries note titles. "filename" is the Obsidian-shaped
   * mode: the file name is the title and the file holds only the body, so a
   * note doesn't show its title twice. "in-body" (the default, and the shape
   * of every vault written before the mode existed) keeps the title as the
   * note's first line.
   *
   * A property of the whole vault, never of one command: pulling a
   * filename-as-title vault in in-body mode would read as "every note
   * changed" and either duplicate or delete every title in a single run.
   * Every vault records note ids in frontmatter regardless of this, which is
   * what makes a rename resolvable at all - and a rename *is* a retitle here.
   */
  titleMode?: TitleMode | undefined;
  /**
   * Which Apple ID this folder was cloned for - resolves to that account's
   * own session under `~/.config/icloud-md/accounts/<dsid>/` (see
   * `accountStore.ts`), never anything secret stored here. Absent only for
   * folders cloned before per-folder account binding existed; `pull`/`push`/
   * `reauthenticate` refuse to run without it (see `UnboundAccountError`).
   */
  account?: CloneStateAccount | undefined;
  /** CloudKit syncToken as of this snapshot; a future `pull` resumes incremental sync from here. */
  syncToken: string | undefined;
  /**
   * Per-shared-zone syncTokens, keyed by the zone owner's recordName.
   * Absent entirely in state files written before shared-note support.
   */
  sharedZoneSyncTokens?: Record<string, string> | undefined;
  /**
   * This vault's identity in the Notes CRDT (base64 of 16 random bytes) -
   * text pushed from here is recorded in each note's replica table under
   * this id. Generated by the first `push` and stable per vault afterwards,
   * so repeated pushes read as one continuous editor rather than a parade
   * of one-shot replicas.
   */
  replicaId?: string | undefined;
  notes: Record<string, CloneStateNoteEntry>;
  /**
   * The account's folder tree as of the last sync, keyed by the Folder
   * record's recordName (including `DefaultFolder-CloudKit`; never Trash).
   * Shared folders appear here too, tagged with their `sharedZoneOwner`.
   */
  folders?: Record<string, CloneStateFolderEntry> | undefined;
  /** Per-sharer home directories, keyed by the sharer's ownerRecordName. */
  sharerHomes?: Record<string, CloneStateSharerHomeEntry> | undefined;
  /** Downloaded attachments, keyed by the `Attachment` record's recordName
   * (the identifier embedded in the owning note's body). Absent entirely in
   * state files written before Phase 4. */
  attachments?: Record<string, CloneStateAttachmentEntry> | undefined;
  /** Table attachments currently referenced by a note, keyed by the
   * `Attachment` record's recordName - same identifier space as
   * `attachments`, but tracked separately since a table has no downloaded
   * file (its content is rendered inline as markdown) and so none of
   * `CloneStateAttachmentEntry`'s file/checksum fields apply. Exists so a
   * note's table recordNames are known outside of a single pull's in-memory
   * scope (version history lookups, staleness cleanup). Absent entirely in
   * state files written before this tracking existed. */
  tableAttachments?: Record<string, CloneStateTableAttachmentEntry> | undefined;
  /**
   * Notes this tool moved to Recently Deleted (via `delete` or `push`),
   * keyed by recordName. Kept so a soft-deleted note stays reachable for
   * `delete --hard <file>` after its file and `notes` entry are gone - see
   * the "trash registry" design in the project notes (2026-07-16T11:10).
   * Entries prune when a hard delete completes or a later `pull` sees the
   * record's real server-side deletion tombstone. Absent entirely in state
   * files written before the trash registry existed.
   */
  trashed?: Record<string, CloneStateTrashedEntry> | undefined;
  /**
   * recordNames of private notes that are new to this vault and that the
   * server has so far only sent without their text, even when looked up by
   * id. The private sync token moves past them regardless, so this list is
   * what makes the next `pull` ask for them again - see
   * `backfillNewPrivateNoteBodies`. An id leaves once its note arrives or is
   * gone. Absent whenever nothing is waiting, which is nearly always, and in
   * state files written before the list existed.
   */
  pendingBodyLookups?: string[] | undefined;
}

export const STATE_DIR_NAME = ".icloud-md";
export const STATE_FILE_NAME = "state.json";

/**
 * The on-disk layout generation this build reads and writes - see
 * CloneState.layoutVersion.
 *
 * Version 3 records `titleMode` explicitly and stamps every note file with
 * its `apple-note-id`, so no code has to reason about either being absent. Bumping is a one-way door - an older icloud-md meeting a
 * migrated vault refuses it - so it is spent only when the on-disk shape
 * genuinely changes, never on additive metadata.
 */
export const CURRENT_LAYOUT_VERSION = 3;

export async function writeCloneState(targetDir: string, state: CloneState): Promise<void> {
  const stamped: CloneState = {
    ...state,
    layoutVersion: CURRENT_LAYOUT_VERSION,
    generator: `icloud-md ${readOwnPackageVersion()}`,
  };
  await writeRawStateFile(targetDir, stamped);
}

/** A state file as it sits on disk, before any version-specific validation -
 * what a migration reads and rewrites. */
export type RawStateFile = Record<string, unknown>;

/**
 * The state file as raw JSON, with no validation and no version check - the
 * one way to read a vault whose shape this build doesn't understand yet.
 * Exists for `vaultMigrations.ts`, which by definition runs before the
 * validated reader can be trusted; everything else wants `readCloneState`.
 */
export async function readRawStateFile(targetDir: string): Promise<RawStateFile | undefined> {
  const filePath = path.join(targetDir, STATE_DIR_NAME, STATE_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (cause) {
    if (isEnoent(cause)) {
      return undefined;
    }
    throw cause;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new CorruptStateFileError(`${filePath} does not look like a valid state file (not a JSON object).`);
  }
  return parsed;
}

/** Writes a state file verbatim, stamping no version of its own - a migration
 * owns which `layoutVersion` it is committing. `writeCloneState` is the
 * normal path for everything that isn't a migration. */
export async function writeRawStateFile(targetDir: string, state: RawStateFile | CloneState): Promise<void> {
  const dir = path.join(targetDir, STATE_DIR_NAME);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, STATE_FILE_NAME);
  const serialized = JSON.stringify(state, null, 2) + "\n";
  // A pull that changed nothing leaves the file alone, so its mtime only
  // moves when the vault's sync state actually did.
  if ((await readFileIfExists(filePath)) === serialized) {
    return;
  }
  await writeFile(filePath, serialized, "utf-8");
}

async function readFileIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch (cause) {
    if (isEnoent(cause)) {
      return undefined;
    }
    throw cause;
  }
}

export async function readCloneState(targetDir: string): Promise<CloneState | undefined> {
  const filePath = path.join(targetDir, STATE_DIR_NAME, STATE_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (cause) {
    if (isEnoent(cause)) {
      return undefined;
    }
    throw cause;
  }

  const parsed: unknown = JSON.parse(raw);
  return assertCloneState(parsed, filePath);
}

function assertCloneState(value: unknown, filePath: string): CloneState {
  if (typeof value !== "object" || value === null || !isRecord(value) || !isRecord(value.notes)) {
    throw new CorruptStateFileError(`${filePath} does not look like a valid state file (missing "notes" object).`);
  }

  if (value.layoutVersion !== CURRENT_LAYOUT_VERSION) {
    throw new UnsupportedVaultLayoutError(path.dirname(path.dirname(filePath)));
  }

  const syncToken = typeof value.syncToken === "string" ? value.syncToken : undefined;
  const notes: Record<string, CloneStateNoteEntry> = {};

  for (const [recordName, entry] of Object.entries(value.notes)) {
    if (
      !isRecord(entry) ||
      typeof entry.file !== "string" ||
      typeof entry.recordChangeTag !== "string" ||
      typeof entry.modificationDate !== "number"
    ) {
      throw new CorruptStateFileError(`${filePath} has a malformed entry for note "${recordName}".`);
    }
    notes[recordName] = {
      file: entry.file,
      recordChangeTag: entry.recordChangeTag,
      modificationDate: entry.modificationDate,
      sharedZoneOwner: typeof entry.sharedZoneOwner === "string" ? entry.sharedZoneOwner : undefined,
      unpublishableReason: typeof entry.unpublishableReason === "string" ? entry.unpublishableReason : undefined,
      folderRecordName: typeof entry.folderRecordName === "string" ? entry.folderRecordName : undefined,
      pendingRename: typeof entry.pendingRename === "string" ? entry.pendingRename : undefined,
      frontmatterTitle: typeof entry.frontmatterTitle === "string" ? entry.frontmatterTitle : undefined,
    };
  }

  let folders: Record<string, CloneStateFolderEntry> | undefined;
  if (isRecord(value.folders)) {
    folders = {};
    for (const [recordName, entry] of Object.entries(value.folders)) {
      if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.dirName !== "string") {
        throw new CorruptStateFileError(`${filePath} has a malformed entry for folder "${recordName}".`);
      }
      folders[recordName] = {
        name: entry.name,
        parentRecordName: typeof entry.parentRecordName === "string" ? entry.parentRecordName : undefined,
        dirName: entry.dirName,
        sharedZoneOwner: typeof entry.sharedZoneOwner === "string" ? entry.sharedZoneOwner : undefined,
        permission: typeof entry.permission === "string" ? entry.permission : undefined,
      };
    }
  }

  let sharerHomes: Record<string, CloneStateSharerHomeEntry> | undefined;
  if (isRecord(value.sharerHomes)) {
    sharerHomes = {};
    for (const [owner, entry] of Object.entries(value.sharerHomes)) {
      if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.dirName !== "string") {
        throw new CorruptStateFileError(`${filePath} has a malformed entry for sharer home "${owner}".`);
      }
      sharerHomes[owner] = { name: entry.name, dirName: entry.dirName };
    }
  }

  const replicaId = typeof value.replicaId === "string" ? value.replicaId : undefined;

  let sharedZoneSyncTokens: Record<string, string> | undefined;
  if (isRecord(value.sharedZoneSyncTokens)) {
    sharedZoneSyncTokens = {};
    for (const [owner, token] of Object.entries(value.sharedZoneSyncTokens)) {
      if (typeof token !== "string") {
        throw new CorruptStateFileError(`${filePath} has a malformed shared-zone syncToken for owner "${owner}".`);
      }
      sharedZoneSyncTokens[owner] = token;
    }
  }

  let attachments: Record<string, CloneStateAttachmentEntry> | undefined;
  if (isRecord(value.attachments)) {
    attachments = {};
    for (const [recordName, entry] of Object.entries(value.attachments)) {
      if (
        !isRecord(entry) ||
        typeof entry.file !== "string" ||
        typeof entry.mediaRecordName !== "string" ||
        typeof entry.mediaFileChecksum !== "string" ||
        typeof entry.noteRecordName !== "string"
      ) {
        throw new CorruptStateFileError(`${filePath} has a malformed entry for attachment "${recordName}".`);
      }
      attachments[recordName] = {
        file: entry.file,
        mediaRecordName: entry.mediaRecordName,
        mediaFileChecksum: entry.mediaFileChecksum,
        noteRecordName: entry.noteRecordName,
      };
    }
  }

  let tableAttachments: Record<string, CloneStateTableAttachmentEntry> | undefined;
  if (isRecord(value.tableAttachments)) {
    tableAttachments = {};
    for (const [recordName, entry] of Object.entries(value.tableAttachments)) {
      if (!isRecord(entry) || typeof entry.noteRecordName !== "string") {
        throw new CorruptStateFileError(`${filePath} has a malformed entry for table attachment "${recordName}".`);
      }
      tableAttachments[recordName] = { noteRecordName: entry.noteRecordName };
    }
  }

  let trashed: Record<string, CloneStateTrashedEntry> | undefined;
  if (isRecord(value.trashed)) {
    trashed = {};
    for (const [recordName, entry] of Object.entries(value.trashed)) {
      if (!isRecord(entry) || typeof entry.file !== "string" || typeof entry.trashedAt !== "number") {
        throw new CorruptStateFileError(`${filePath} has a malformed entry for trashed note "${recordName}".`);
      }
      trashed[recordName] = { file: entry.file, trashedAt: entry.trashedAt };
    }
  }

  let pendingBodyLookups: string[] | undefined;
  if (value.pendingBodyLookups !== undefined) {
    const names: unknown = value.pendingBodyLookups;
    if (!Array.isArray(names) || !names.every((name): name is string => typeof name === "string")) {
      throw new CorruptStateFileError(`${filePath} has a malformed "pendingBodyLookups" field.`);
    }
    pendingBodyLookups = names.length > 0 ? names : undefined;
  }

  let account: CloneStateAccount | undefined;
  if (value.account !== undefined) {
    if (!isRecord(value.account) || typeof value.account.appleId !== "string" || typeof value.account.dsid !== "string") {
      throw new CorruptStateFileError(`${filePath} has a malformed "account" field.`);
    }
    account = { appleId: value.account.appleId, dsid: value.account.dsid };
  }

  return {
    layoutVersion: CURRENT_LAYOUT_VERSION,
    generator: typeof value.generator === "string" ? value.generator : undefined,
    titleMode: value.titleMode === "filename" ? "filename" : "in-body",
    account,
    syncToken,
    sharedZoneSyncTokens,
    replicaId,
    notes,
    folders,
    sharerHomes,
    attachments,
    tableAttachments,
    trashed,
    pendingBodyLookups,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
