/**
 * Creating a new Apple Notes table from a Markdown pipe table (push
 * `--create-tables`). Pure: no network, no file system.
 *
 * Nothing here invents a table encoding. Three pieces, each grounded in
 * Apple's own output:
 *
 *  - **The table document** starts from `TABLE_FIRST_REVISION`, the first save
 *    of a table Apple's web client created (a 2x2 grid), and is grown to the
 *    wanted grid by the production table-edit engine (`applyTableEdit`), the
 *    same code that already edits existing tables, one supported step at a
 *    time (`planTableSteps`). The result must pass the document invariants,
 *    round-trip byte-for-byte, and decode back to exactly the wanted grid.
 *  - **The Attachment record** uses the field set Apple's web client sent when
 *    it created a table (see `integration/plantTable.ts`, which this mirrors).
 *  - **The note-body wiring** gives each new U+FFFC placeholder its own
 *    length-1 attribute run carrying `attachmentInfo`, in a Body paragraph:
 *    the shape `decodeNoteEmbedSlots` requires and Apple's capture shows.
 */

import { Buffer } from "node:buffer";
import { clone, create, isFieldSet } from "@bufbuild/protobuf";
import {
  encodeTableDocument,
  gridFromTableDocument,
  parseTableDocument,
  tableDocumentRoundTrips,
} from "./decodeTableRecord.js";
import { AttachmentInfoSchema, AttributeRunSchema, ParagraphStyleSchema } from "./gen/topotext_pb.js";
import { OBJECT_REPLACEMENT_CHARACTER, TABLE_UTI } from "./noteAttachments.js";
import type { NoteDocument } from "./noteDocument.js";
import { TABLE_FIRST_REVISION } from "./realFixtures.js";
import { applyTableEdit, validateTableDocumentInvariants } from "./tableEdit.js";
import { planTableSteps } from "./tableSteps.js";

/** What Apple's client titles the attachment record backing a table. */
const ATTACHMENT_TITLE = "Table";
/** `MinimumSupportedNotesVersion` on Apple's own table-attachment create. */
const MINIMUM_SUPPORTED_NOTES_VERSION = 2;
const PS_STYLE_FIELD = ParagraphStyleSchema.fields.find((f) => f.localName === "style")!;
/** Apple's paragraph-style enum for Body; absent means the same. */
const BODY_PARAGRAPH_STYLE = 3;

/**
 * A compressed table document (`MergeableDataEncrypted` bytes) holding exactly
 * `grid`. Throws when the grid is empty or ragged, or when any verification
 * step fails - a table this can't build is a push refusal, never a guess.
 */
export function buildNewTableDocument(grid: readonly (readonly string[])[], replicaUuid: Uint8Array): Buffer {
  const rows = grid.length;
  const columns = grid[0]?.length ?? 0;
  if (rows === 0 || columns === 0) {
    throw new Error("a table needs at least one row and one column");
  }
  if (grid.some((row) => row.length !== columns)) {
    throw new Error("every row of a table needs the same number of cells");
  }

  const doc = parseTableDocument(Buffer.from(TABLE_FIRST_REVISION, "base64"));
  for (const step of planTableSteps(gridFromTableDocument(doc), grid)) {
    applyTableEdit(doc, step, replicaUuid);
  }

  validateTableDocumentInvariants(doc);
  const bytes = encodeTableDocument(doc);
  if (!tableDocumentRoundTrips(bytes)) {
    throw new Error("the new table's document doesn't round-trip through our model");
  }
  const built = gridFromTableDocument(parseTableDocument(bytes));
  if (JSON.stringify(built) !== JSON.stringify(grid)) {
    throw new Error("the new table's document doesn't decode to the wanted cells");
  }
  return bytes;
}

/**
 * The `Attachment` record fields for a new table, exactly as Apple's web
 * client sends them on create. `UTIEncrypted`/`TitleEncrypted` are base64 of
 * plain UTF-8 (Apple's field naming, as with `TextDataEncrypted`).
 */
export function tableAttachmentCreateFields(
  noteId: string,
  zoneName: string,
  mergeableDataBase64: string,
  creationDateMs: number,
): Record<string, { value: unknown }> {
  return {
    CreationDate: { value: creationDateMs },
    Note: { value: { action: "VALIDATE", recordName: noteId, zoneID: { zoneName } } },
    UTIEncrypted: { value: Buffer.from(TABLE_UTI, "utf-8").toString("base64") },
    UTI: { value: TABLE_UTI },
    MinimumSupportedNotesVersion: { value: MINIMUM_SUPPORTED_NOTES_VERSION },
    TitleEncrypted: { value: Buffer.from(ATTACHMENT_TITLE, "utf-8").toString("base64") },
    MergeableDataEncrypted: { value: mergeableDataBase64 },
    MergeableDataAsset: { value: null },
    EncryptedValues: { value: null },
    EncryptedValuesAsset: { value: null },
  };
}

/**
 * Hangs a table attachment off each new placeholder: `embeds` names, by its
 * offset in `doc.text` (a U+FFFC), which placeholders are new and which
 * attachment each points at. Each gets its own length-1
 * attribute run (split from whatever run covered it, keeping that run's
 * formatting), which must be a Body paragraph and must not already carry an
 * attachment.
 */
export function attachNewTableEmbeds(
  doc: NoteDocument,
  embeds: readonly { offset: number; attachmentId: string }[],
): void {
  const wanted = new Map<number, string>();
  for (const embed of embeds) {
    if (doc.text[embed.offset] !== OBJECT_REPLACEMENT_CHARACTER) {
      throw new Error(`no placeholder at offset ${embed.offset} for a new table`);
    }
    wanted.set(embed.offset, embed.attachmentId);
  }

  const out = [];
  let offset = 0;
  let attached = 0;
  for (const run of doc.attributeRuns) {
    const start = offset;
    const end = offset + run.length;
    offset = end;
    const inside = [...wanted.keys()].filter((p) => p >= start && p < end).sort((a, b) => a - b);
    if (inside.length === 0) {
      out.push(run);
      continue;
    }
    if (run.attachmentInfo !== undefined) {
      throw new Error("a new table placeholder landed in an existing attachment's run");
    }
    let cursor = start;
    for (const p of inside) {
      if (p > cursor) {
        const head = clone(AttributeRunSchema, run);
        head.length = p - cursor;
        out.push(head);
      }
      const placeholder = clone(AttributeRunSchema, run);
      placeholder.length = 1;
      // Body is style 3, or a paragraphStyle without a style field set (an
      // unset field reads as 0) - the same rule noteFormat.ts decodes by.
      const ps = placeholder.paragraphStyle;
      const style = ps && isFieldSet(ps, PS_STYLE_FIELD) ? ps.style : undefined;
      if (style !== undefined && style !== BODY_PARAGRAPH_STYLE) {
        throw new Error(`a new table would land in a paragraph of style ${style}, not a plain paragraph`);
      }
      placeholder.attachmentInfo = create(AttachmentInfoSchema, { attachmentIdentifier: wanted.get(p)!, typeUTI: TABLE_UTI });
      out.push(placeholder);
      attached += 1;
      cursor = p + 1;
    }
    if (end > cursor) {
      const tail = clone(AttributeRunSchema, run);
      tail.length = end - cursor;
      out.push(tail);
    }
  }
  if (attached !== embeds.length) {
    throw new Error(`placed ${attached} of ${embeds.length} new table(s)`);
  }
  doc.attributeRuns = out;
}
