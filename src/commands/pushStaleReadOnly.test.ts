import { test } from "node:test";
import assert from "node:assert/strict";
import { noteZone, type CloudKitRecord } from "../cloudkit/databaseClient.js";
import type { CloneStateNoteEntry } from "../notes/cloneState.js";
import { classifyNoteRecord } from "../notes/decodeNoteRecord.js";
import { reconcileNoteFormat } from "../notes/formatReconcile.js";
import { buildInitialNoteDocument, encodeNoteDocument } from "../notes/noteDocument.js";
import { compressNoteDocument } from "../notes/noteText.js";
import { parseNoteMarkdown } from "../notes/parseNoteMarkdown.js";
import type { IcloudSession } from "../session.js";
import { prepareUpdate } from "./push.js";

/**
 * A note that was read-only at the last pull has a *plain-text* file: no
 * headings, list markers or checkboxes. If its live record then reads as
 * editable with nothing about it changed - a newer version of this tool
 * learning to render it - push must not take that file for the formatting
 * the user wants. On 2026-12-27 it did, and stripped every heading, list
 * and checked item from a real note.
 */

const REPLICA = new Uint8Array(16).fill(7);
const SESSION: IcloudSession = { cookie: "", clientId: "", clientBuildNumber: "", clientMasteringNumber: "", capturedAt: "" };
const MARKDOWN = "# Trip\n## Gifts\n- [x] Slippers\n- [ ] Badges";
/** What pull wrote for the note while it was read-only: its bare text. */
const PLAIN_TEXT = "Trip\nGifts\nSlippers\nBadges";

function formattedRecord(): CloudKitRecord {
  const parsed = parseNoteMarkdown(MARKDOWN);
  assert.equal(parsed.status, "ok");
  if (parsed.status !== "ok") throw new Error("unreachable");
  const doc = buildInitialNoteDocument(parsed.text, REPLICA);
  assert.equal(reconcileNoteFormat(doc, parsed.paragraphs, REPLICA).ok, true);
  return {
    recordName: "REC1",
    recordType: "Note",
    recordChangeTag: "1a",
    fields: {
      TitleEncrypted: { value: Buffer.from("Trip", "utf-8").toString("base64"), type: "ENCRYPTED_BYTES" },
      TextDataEncrypted: { value: compressNoteDocument(encodeNoteDocument(doc)).toString("base64"), type: "ENCRYPTED_BYTES" },
    },
  };
}

function entry(overrides: Partial<CloneStateNoteEntry> = {}): CloneStateNoteEntry {
  return { file: "Notes/Trip.md", recordChangeTag: "1a", modificationDate: 100, folderRecordName: "DefaultFolder-CloudKit", ...overrides };
}

function prepare(tracked: CloneStateNoteEntry, localText: string) {
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  return prepareUpdate(
    SESSION,
    "https://ckdatabasews.example",
    "1",
    noteZone(undefined),
    "/nonexistent",
    formattedRecord(),
    tracked,
    localText,
    new Set(),
    REPLICA,
    200,
    "in-body",
    summary,
  ).then((candidate) => ({ candidate, summary }));
}

test("the live record of the fixture note reads as editable - only the tracked flag says the file is plain text", () => {
  const classified = classifyNoteRecord(formattedRecord());
  assert.equal(classified.status, "ok");
  if (classified.status !== "ok") return;
  assert.equal(classified.publishable, true);
  assert.equal(classified.markdownText, MARKDOWN);
});

test("push refuses a note that was read-only at the last pull, even though its live record is now editable", async () => {
  const tracked = entry({ unpublishableReason: "the note's formatting doesn't survive this tool's markdown round trip" });
  const { candidate, summary } = await prepare(tracked, `${PLAIN_TEXT}\nOne more line`);

  assert.equal(candidate, undefined);
  assert.equal(summary.refused.length, 1);
  assert.match(summary.refused[0] ?? "", /^Notes\/Trip\.md: this note was read-only when it was last pulled/);
  assert.match(summary.refused[0] ?? "", /Run "icloud-md pull" to refresh Notes\/Trip\.md first/);
});

test("the same note without the tracked flag is an ordinary edit - the flag alone is what refuses it", async () => {
  const { candidate, summary } = await prepare(entry(), `${MARKDOWN}\nOne more line`);

  assert.deepEqual(summary.refused, []);
  assert.notEqual(candidate, undefined);
});
