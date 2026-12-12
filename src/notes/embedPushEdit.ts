/**
 * Pure logic behind `push`'s embed-bearing note path (Step 1 of the
 * formatting plan, 2026-07-17): matches a note's embed slots (see
 * `decodeNoteEmbedSlots`) against their local representations - inline embed
 * markers and rendered markdown table blocks - and reconstructs the "true"
 * body text (U+FFFC placeholders) that `TextDataEncrypted` actually stores.
 *
 * The policy: every marker must survive **verbatim**, in document order.
 * Edits around markers are fine; a deleted, edited, duplicated, or
 * reordered marker refuses the push with a reason naming what went wrong.
 * The network/fs orchestration lives in `src/commands/push.ts`.
 */

import { findMarkdownTableBlocks, type MarkdownTableBlock } from "./markdownTable.js";
import { isTableUti, OBJECT_REPLACEMENT_CHARACTER, type AttachmentReference, type EmbedSlot } from "./noteAttachments.js";
import { formatEmbedMarker, parseEmbedMarkers } from "./unknownContent.js";

/** One table slot matched to its local markdown block, in document order -
 * what `push`'s table-attachment update loop consumes. */
export interface MatchedTableBlock {
  ref: AttachmentReference;
  block: MarkdownTableBlock;
}

export type EmbedRepresentationPlan =
  | {
      ok: true;
      /** `localText` with every marker and table block replaced by U+FFFC -
       * the desired body text, comparable against the remote note's own. */
      reconstructedBodyText: string;
      /** Table slots in document order (may be empty). */
      tables: MatchedTableBlock[];
      /** Table blocks to create as new Notes tables (`createTables` only), in
       * document order. `ordinal` is the placeholder's position among all
       * U+FFFC characters in `reconstructedBodyText`. */
      newTables: NewTableBlock[];
      /** Every placeholder in `reconstructedBodyText`, in order: an existing
       * slot (its index in `slots`) or a new table (its index in `newTables`). */
      order: ({ kind: "slot"; slotIndex: number } | { kind: "new"; newIndex: number })[];
      /** Existing table slots (indices in `slots`) whose block is gone: those
       * tables are deleted (`deleteTables` only). */
      deletedSlots: number[];
    }
  | { ok: false; reason: string };

/** A Markdown table block that becomes a new Notes table. */
export interface NewTableBlock {
  block: MarkdownTableBlock;
  ordinal: number;
}

export interface EmbedPlanOptions {
  /** Turn table blocks into new Notes tables, when the note has no existing
   * table they could be edits of. Off: such blocks refuse (or, in a note
   * without embeds, stay literal text - that path doesn't come here). */
  createTables?: boolean;
  /** With `createTables`, for a note that already has tables: each existing
   * table's grid as of the last sync, in table-slot order. Lets the planner
   * tell which table blocks are those tables (matched in order, by content)
   * and which are new. */
  existingTableGrids?: readonly (readonly (readonly string[])[])[];
  /** With `existingTableGrids`: an existing table whose block is gone is
   * deleted (`deletedSlots`) instead of refusing the push. */
  deleteTables?: boolean;
  /** With `existingTableGrids`: the nearest non-blank line above each table
   * at the last sync - tells identical tables apart. */
  existingTableContexts?: readonly string[];
}

/**
 * Which block each existing table is now - a block index, or -1 for a table
 * whose block is gone (deleted) - in increasing order (tables keep their
 * order), maximizing how many cells match each table's last-synced grid.
 * Blocks no table takes are new tables.
 */
export function alignTablesToBlocks(
  tables: readonly (readonly (readonly string[])[])[],
  blocks: readonly (readonly (readonly string[])[])[],
  /** Optional tie-break: the line above each table (last sync) and above each block (now). */
  context?: { tables: readonly string[]; blocks: readonly string[] },
): number[] {
  const t = tables.length;
  const b = blocks.length;
  // A block is an existing table only if it's recognizably that table: the same header row,
  // or at least half the table's (non-empty) cells still in it. Otherwise the table was
  // replaced - deleted, and the block is new.
  const similar = (i: number, j: number): boolean => tableResembles(tables[i]!, blocks[j]!);
  const score = (i: number, j: number): number => {
    if (!similar(i, j)) return -Infinity;
    let same = context && context.tables[i] !== undefined && context.tables[i] === context.blocks[j] ? 1.5 : 1;
    tables[i]!.forEach((row, r) => row.forEach((cell, c) => {
      if (blocks[j]![r]?.[c] === cell) same += 1;
    }));
    return same;
  };
  const best = Array.from({ length: t + 1 }, () => new Array<number>(b + 1).fill(0));
  for (let i = t - 1; i >= 0; i -= 1) {
    for (let j = b; j >= 0; j -= 1) {
      const skipTable = best[i + 1]![j]!;
      const skipBlock = j < b ? best[i]![j + 1]! : -Infinity;
      const match = j < b ? score(i, j) + best[i + 1]![j + 1]! : -Infinity;
      best[i]![j] = Math.max(skipTable, skipBlock, match);
    }
  }
  const out: number[] = [];
  let j = 0;
  for (let i = 0; i < t; i += 1) {
    for (;;) {
      if (j < b && best[i]![j]! === score(i, j) + best[i + 1]![j + 1]!) {
        out.push(j);
        j += 1;
        break;
      }
      if (j < b && best[i]![j]! === best[i]![j + 1]!) {
        j += 1;
        continue;
      }
      out.push(-1);
      break;
    }
  }
  return out;
}

/**
 * Whether `block` is recognizably the table that was `table` at the last sync:
 * the same header row, or at least half of the table's non-empty cells still
 * somewhere in the block (so inserted rows/columns don't break the match).
 */
export function tableResembles(table: readonly (readonly string[])[], block: readonly (readonly string[])[]): boolean {
  const header = table[0] ?? [];
  if (header.length > 0 && header.every((cell, c) => block[0]?.[c] === cell) && header.length === (block[0]?.length ?? 0)) {
    return true;
  }
  const cells = table.flat().filter((cell) => cell.trim() !== "");
  if (cells.length === 0) return false;
  const pool = new Map<string, number>();
  for (const cell of block.flat()) pool.set(cell, (pool.get(cell) ?? 0) + 1);
  let kept = 0;
  for (const cell of cells) {
    const n = pool.get(cell) ?? 0;
    if (n > 0) {
      kept += 1;
      pool.set(cell, n - 1);
    }
  }
  return kept * 2 >= cells.length;
}

/**
 * Which block each existing table is, as block indices in increasing order
 * (tables keep their order), maximizing how many cells match the table's
 * last-synced grid. Undefined when there are fewer blocks than tables.
 */
export function matchTablesToBlocks(
  tables: readonly (readonly (readonly string[])[])[],
  blocks: readonly (readonly (readonly string[])[])[],
): number[] | undefined {
  const t = tables.length;
  const b = blocks.length;
  if (b < t) return undefined;
  const score = (i: number, j: number): number => {
    let same = 1;
    tables[i]!.forEach((row, r) => row.forEach((cell, c) => {
      if (blocks[j]![r]?.[c] === cell) same += 1;
    }));
    return same;
  };
  // best[i][j]: best total for tables i.. using blocks j..
  const best = Array.from({ length: t + 1 }, () => new Array<number>(b + 1).fill(-Infinity));
  for (let j = 0; j <= b; j += 1) best[t]![j] = 0;
  for (let i = t - 1; i >= 0; i -= 1) {
    for (let j = b - 1; j >= 0; j -= 1) {
      best[i]![j] = Math.max(best[i]![j + 1]!, score(i, j) + best[i + 1]![j + 1]!);
    }
  }
  const out: number[] = [];
  let j = 0;
  for (let i = 0; i < t; i += 1) {
    while (best[i]![j]! === best[i]![j + 1]!) j += 1;
    out.push(j);
    j += 1;
  }
  return out;
}

interface LocalRepresentation {
  /** Character range [start, end) in `localText` this representation spans. */
  start: number;
  end: number;
  table?: MatchedTableBlock | undefined;
  slotIndex?: number;
  newTable?: MarkdownTableBlock;
}

/**
 * Locates each embed slot's local representation and verifies the
 * marker-survival policy. A slot is marker-represented when it's `unknown`
 * (pull always wrote a marker) or when its attachment id appears among the
 * local markers (pull couldn't render it - an undecodable table, an
 * unresolvable file chain, an unsupported kind). An identified table slot
 * without a marker expects a markdown table block; an id found in
 * `trackedFileAttachmentIds` (attachment records that resolved to downloaded
 * files at pull time, from `state.attachments`) keeps the existing
 * file-attachment refusal - there's no file write path yet.
 */
export function planEmbedRepresentations(
  localText: string,
  slots: readonly EmbedSlot[],
  trackedFileAttachmentIds: ReadonlySet<string>,
  options: EmbedPlanOptions = {},
): EmbedRepresentationPlan {
  // Marker and table parsers use LF line positions. Normalize once before
  // discovery and splicing so every offset refers to the same string that
  // the Markdown parser and push reconciler will consume.
  localText = localText.replace(/\r\n?|\n/g, "\n");
  const markers = parseEmbedMarkers(localText);
  const markerIds = new Set(
    markers.map((marker) => marker.attachmentIdentifier).filter((id): id is string => id !== undefined),
  );
  const tableBlocks = findMarkdownTableBlocks(localText);
  const lineStartOffsets = computeLineStartOffsets(localText);

  const representations: LocalRepresentation[] = [];
  let markerCursor = 0;
  let tableCursor = 0;
  // A note with tables gaining new ones: which block is which existing table.
  const tableSlotCount = slots.filter(
    (slot) => slot.kind === "attachment" && isTableUti(slot.ref.typeUti) && !markerIds.has(slot.ref.attachmentIdentifier),
  ).length;
  const knowsTables =
    options.existingTableGrids !== undefined && options.existingTableGrids.length === tableSlotCount && tableSlotCount > 0;
  // Whenever the last-synced tables are known and tables may be created or deleted, tables
  // are matched by content - so one replaced by another is a delete and a create, not an
  // edit that turns one table into a different one.
  const mapping =
    knowsTables && (options.createTables === true || options.deleteTables === true)
      ? alignTablesToBlocks(
          options.existingTableGrids!,
          tableBlocks.map((block) => block.grid),
          options.existingTableContexts
            ? { tables: options.existingTableContexts, blocks: tableBlocks.map((block) => lineAbove(localText, block.startLine)) }
            : undefined,
        )
      : undefined;
  // Only what was asked for: no deletions without deleteTables, no new tables without createTables.
  if (mapping) {
    const deletes = mapping.filter((m) => m < 0).length;
    const news = tableBlocks.length - (mapping.length - deletes);
    if ((deletes > 0 && options.deleteTables !== true) || (news > 0 && options.createTables !== true)) {
      return {
        ok: false,
        reason:
          deletes > 0 && options.deleteTables !== true
            ? "a table was removed or replaced, and deleting tables isn't turned on"
            : "a table was added or replaced, and creating tables isn't turned on",
      };
    }
  }
  const deletedSlots: number[] = [];

  for (const [slotIndex, slot] of slots.entries()) {
    const markerContent =
      slot.kind === "unknown" ? { typeUti: slot.typeUti } : markerIds.has(slot.ref.attachmentIdentifier) ? slot.ref : undefined;

    if (markerContent === undefined && slot.kind === "attachment") {
      if (isTableUti(slot.ref.typeUti)) {
        if (mapping && mapping[tableCursor]! < 0) {
          tableCursor += 1;
          deletedSlots.push(slotIndex);
          continue;
        }
        const block = tableBlocks[mapping ? mapping[tableCursor]! : tableCursor];
        if (!block) {
          return {
            ok: false,
            reason: `can't tell which table(s) changed (found ${tableBlocks.length} table-shaped block(s) locally, expected more)`,
          };
        }
        tableCursor += 1;
        representations.push({
          start: lineStartOffsets[block.startLine] ?? localText.length,
          // The block's last line ends either just before the next line's
          // start or at the end of the text (no trailing newline).
          end: block.endLine < lineStartOffsets.length ? (lineStartOffsets[block.endLine] ?? localText.length + 1) - 1 : localText.length,
          table: { ref: slot.ref, block },
          slotIndex,
        });
        continue;
      }
      if (trackedFileAttachmentIds.has(slot.ref.attachmentIdentifier)) {
        return {
          ok: false,
          reason: "this note has a file attachment - it can't be edited through this tool and stays read-only",
        };
      }
      return {
        ok: false,
        reason:
          `the embed marker for "${slot.ref.typeUti}" (${slot.ref.attachmentIdentifier}) is missing - ` +
          "markers must be left exactly as this tool wrote them",
      };
    }

    // Marker-represented. The next unconsumed marker must be exactly what
    // pull would have written for this slot - anything else is an edited,
    // reordered, or missing marker.
    const expected = formatEmbedMarker(markerContent ?? {});
    const marker = markers[markerCursor];
    if (!marker) {
      return {
        ok: false,
        reason: `an embed marker is missing (expected ${expected}) - markers must be left exactly as this tool wrote them`,
      };
    }
    markerCursor += 1;
    if (marker.text !== expected) {
      return {
        ok: false,
        reason:
          `an embed marker was edited or is out of order (found ${marker.text}, expected ${expected}) - ` +
          "markers must be left exactly as this tool wrote them",
      };
    }
    representations.push({ start: marker.start, end: marker.end, slotIndex });
  }

  const extraMarker = markers[markerCursor];
  if (extraMarker) {
    return {
      ok: false,
      reason: `found an embed marker with nothing behind it (${extraMarker.text}) - this tool can't create embeds; remove it`,
    };
  }
  // New tables: only when nothing could be an edit of an existing table.
  const hasTableSlots = slots.some((slot) => slot.kind === "attachment" && isTableUti(slot.ref.typeUti) && !markerIds.has(slot.ref.attachmentIdentifier));
  const usedBlocks = new Set((mapping ?? []).filter((m) => m >= 0));
  const creating =
    (options.createTables === true && !hasTableSlots && tableBlocks.length > 0) ||
    (mapping !== undefined && usedBlocks.size < tableBlocks.length);
  if (!creating && tableCursor - deletedSlots.length < tableBlocks.length) {
    return {
      ok: false,
      reason:
        `can't tell which table(s) changed (found ${tableBlocks.length} table-shaped block(s) locally, ` +
        `expected ${tableCursor})`,
    };
  }

  // Document-order sanity: each representation must start after the previous
  // one ends (also catches a marker and a table block overlapping).
  let previousEnd = -1;
  for (const representation of representations) {
    if (representation.start < previousEnd) {
      return {
        ok: false,
        reason: "embed markers and tables appear out of document order - markers must stay where this tool wrote them",
      };
    }
    previousEnd = representation.end;
  }

  if (creating) {
    for (const [blockIndex, block] of tableBlocks.entries()) {
      if (usedBlocks.has(blockIndex)) continue;
      representations.push({
        start: lineStartOffsets[block.startLine] ?? localText.length,
        end: block.endLine < lineStartOffsets.length ? (lineStartOffsets[block.endLine] ?? localText.length + 1) - 1 : localText.length,
        newTable: block,
      });
    }
    representations.sort((a, b) => a.start - b.start);
    for (let i = 1; i < representations.length; i += 1) {
      if (representations[i]!.start < representations[i - 1]!.end) {
        return { ok: false, reason: "a new table overlaps an embed marker or attachment link" };
      }
    }
  }

  // Splice each representation down to its placeholder, left to right.
  let reconstructed = "";
  let cursor = 0;
  const newTables: NewTableBlock[] = [];
  const order: ({ kind: "slot"; slotIndex: number } | { kind: "new"; newIndex: number })[] = [];
  for (const [ordinal, representation] of representations.entries()) {
    reconstructed += localText.slice(cursor, representation.start) + OBJECT_REPLACEMENT_CHARACTER;
    cursor = representation.end;
    if (representation.newTable) {
      order.push({ kind: "new", newIndex: newTables.length });
      newTables.push({ block: representation.newTable, ordinal });
    } else {
      order.push({ kind: "slot", slotIndex: representation.slotIndex! });
    }
  }
  reconstructed += localText.slice(cursor);

  return {
    ok: true,
    reconstructedBodyText: reconstructed,
    tables: representations.flatMap((representation) => (representation.table ? [representation.table] : [])),
    newTables,
    order,
    deletedSlots,
  };
}

/** The nearest non-blank line above line `line` (0-based), or "". */
export function lineAbove(text: string, line: number): string {
  const lines = text.split("\n");
  for (let i = line - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim()) return lines[i]!;
  }
  return "";
}

function computeLineStartOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      offsets.push(i + 1);
    }
  }
  return offsets;
}
