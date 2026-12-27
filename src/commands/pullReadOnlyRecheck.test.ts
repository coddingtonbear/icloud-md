import { test } from "node:test";
import assert from "node:assert/strict";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { CloudKitRecord, NoteZone } from "../cloudkit/databaseClient.js";
import type { CloneStateNoteEntry } from "../notes/cloneState.js";
import { classifyNoteRecord } from "../notes/decodeNoteRecord.js";
import { StringSchema } from "../notes/gen/topotext_pb.js";
import { DocumentSchema as VersionedDocumentSchema, VersionSchema } from "../notes/gen/versioned_document_pb.js";
import { compressNoteDocument } from "../notes/noteText.js";
import { refetchReadOnlyNotes } from "./pull.js";

// A read-only note is only re-rendered when its record is delivered again,
// and a record that hasn't changed never is. When what changed is this tool
// (a newer version can render the note), pull has to go and ask.

function noteRecord(
  recordName: string,
  text: string,
  attributeRun: MessageInitShape<typeof StringSchema>["attributeRun"] = [],
): CloudKitRecord {
  const message = create(VersionedDocumentSchema, {
    version: [create(VersionSchema, { minimumSupportedVersion: 0, data: toBinary(StringSchema, create(StringSchema, { string: text, attributeRun })) })],
  });
  const compressed = compressNoteDocument(toBinary(VersionedDocumentSchema, message));
  return {
    recordName,
    recordType: "Note",
    recordChangeTag: "1a",
    fields: { TextDataEncrypted: { value: Buffer.from(compressed).toString("base64"), type: "ENCRYPTED_BYTES" } },
  };
}

/** Renders fine: a checklist stored above the top indent level. */
function editableRecord(recordName: string): CloudKitRecord {
  return noteRecord(recordName, "Title\nitem", [
    { length: 6, paragraphStyle: { style: 0 } },
    { length: 4, paragraphStyle: { style: 103, indent: 2, todo: { todoUUID: new Uint8Array(16).fill(1), done: 0 } } },
  ]);
}

/** Still can't be rendered: a numbered item stored shallower than the one
 * above it is a second list in Notes, and markdown would join the two. */
function stillReadOnlyRecord(recordName: string): CloudKitRecord {
  return noteRecord(recordName, "one\ntwo", [
    { length: 4, paragraphStyle: { style: 102, indent: 1 } },
    { length: 3, paragraphStyle: { style: 102 } },
  ]);
}

const READ_ONLY = "the note's formatting doesn't survive this tool's markdown round trip";

function entry(file: string, overrides: Partial<CloneStateNoteEntry> = {}): CloneStateNoteEntry {
  return { file, recordChangeTag: "1a", modificationDate: 100, ...overrides };
}

function lookupFrom(records: CloudKitRecord[], calls: Array<{ zone: NoteZone; recordNames: string[] }>) {
  return async (zone: NoteZone, recordNames: string[]): Promise<CloudKitRecord[]> => {
    calls.push({ zone, recordNames });
    return records.filter((record) => recordNames.includes(record.recordName));
  };
}

test("the fixtures are what they claim: one renders, one is still read-only", () => {
  const editable = classifyNoteRecord(editableRecord("A"));
  const stuck = classifyNoteRecord(stillReadOnlyRecord("B"));
  assert.equal(editable.status === "ok" && editable.publishable, true);
  assert.equal(stuck.status === "ok" && !stuck.publishable, true);
});

test("a vault with no read-only notes makes no lookup at all", async () => {
  const calls: Array<{ zone: NoteZone; recordNames: string[] }> = [];
  const recovered = await refetchReadOnlyNotes(lookupFrom([], calls), { A: entry("Notes/A.md") }, new Set(), "in-body");
  assert.deepEqual(recovered, []);
  assert.deepEqual(calls, []);
});

test("a read-only note that now renders comes back for the record loop; one that still doesn't is left alone", async () => {
  const calls: Array<{ zone: NoteZone; recordNames: string[] }> = [];
  const notes = {
    A: entry("Notes/A.md", { unpublishableReason: READ_ONLY }),
    B: entry("Notes/B.md", { unpublishableReason: READ_ONLY }),
    C: entry("Notes/C.md"),
  };
  const recovered = await refetchReadOnlyNotes(
    lookupFrom([editableRecord("A"), stillReadOnlyRecord("B"), editableRecord("C")], calls),
    notes,
    new Set(),
    "in-body",
  );
  assert.deepEqual(calls, [{ zone: { database: "private", zoneID: { zoneName: "Notes" } }, recordNames: ["A", "B"] }]);
  assert.equal(recovered.length, 1);
  assert.deepEqual(recovered[0]?.records.map((record) => record.recordName), ["A"]);
  assert.equal(recovered[0]?.sharedZoneOwner, undefined);
});

test("a read-only note this pull already delivered is left to that delivery", async () => {
  const calls: Array<{ zone: NoteZone; recordNames: string[] }> = [];
  const notes = { A: entry("Notes/A.md", { unpublishableReason: READ_ONLY }) };
  const recovered = await refetchReadOnlyNotes(lookupFrom([editableRecord("A")], calls), notes, new Set(["A"]), "in-body");
  assert.deepEqual(recovered, []);
  assert.deepEqual(calls, []);
});

test("shared notes are looked up in their sharer's zone and come back tagged with it", async () => {
  const calls: Array<{ zone: NoteZone; recordNames: string[] }> = [];
  const notes = {
    A: entry("Notes/A.md", { unpublishableReason: READ_ONLY }),
    S: entry("Pat/S.md", { unpublishableReason: READ_ONLY, sharedZoneOwner: "_owner1" }),
  };
  const recovered = await refetchReadOnlyNotes(lookupFrom([editableRecord("A"), editableRecord("S")], calls), notes, new Set(), "in-body");
  assert.deepEqual(
    calls.map((call) => call.zone),
    [
      { database: "private", zoneID: { zoneName: "Notes" } },
      { database: "shared", zoneID: { zoneName: "Notes", ownerRecordName: "_owner1" } },
    ],
  );
  assert.deepEqual(
    recovered.map((source) => [source.sharedZoneOwner, source.records.map((record) => record.recordName)]),
    [
      [undefined, ["A"]],
      ["_owner1", ["S"]],
    ],
  );
});
