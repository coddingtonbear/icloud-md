import { test } from "node:test";
import assert from "node:assert/strict";
import { create } from "@bufbuild/protobuf";
import type { CloudKitRecord } from "../cloudkit/databaseClient.js";
import { encodeTableDocument, gridFromTableDocument, parseTableDocument, tableDocumentRoundTrips } from "./decodeTableRecord.js";
import { VectorTimestampSchema, VectorTimestamp_ElementSchema } from "./gen/crdt_pb.js";
import { validateTableDocumentInvariants } from "./tableEdit.js";
import { prepareTableAttachmentUpdate } from "./tablePushEdit.js";
import { TABLE_FIRST_REVISION } from "./realFixtures.js";

const OUR_REPLICA = new Uint8Array(Array.from({ length: 16 }, (_, i) => 0xb0 + i));

function noteRecordName(record: Partial<CloudKitRecord> = {}): CloudKitRecord {
  return {
    recordName: "attachment-1",
    recordType: "Attachment",
    recordChangeTag: "tag-1",
    fields: {
      MergeableDataEncrypted: { value: TABLE_FIRST_REVISION, type: "ENCRYPTED_BYTES" },
    },
    ...record,
  };
}

/** Asserts a successful write result and returns its decoded document,
 * after re-running the round-trip and invariant gates on the returned
 * bytes - the exact bytes `push` would send to CloudKit. */
function expectWritten(result: ReturnType<typeof prepareTableAttachmentUpdate>, desiredGrid: string[][]) {
  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  assert.equal(result.changed, true);
  const compressed = Buffer.from(result.mergeableDataBase64, "base64");
  assert.equal(tableDocumentRoundTrips(compressed), true);
  const doc = parseTableDocument(compressed);
  assert.deepEqual(gridFromTableDocument(doc), desiredGrid);
  validateTableDocumentInvariants(doc);
  return doc;
}

// --- prepareTableAttachmentUpdate --------------------------------------------

test("prepareTableAttachmentUpdate: unchanged grid resolves to a no-op, unchanged bytes", () => {
  const record = noteRecordName();
  const currentGrid = gridFromTableDocument(parseTableDocument(Buffer.from(TABLE_FIRST_REVISION, "base64")));
  const result = prepareTableAttachmentUpdate(record, currentGrid, OUR_REPLICA);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.changed, false);
    assert.equal(result.mergeableDataBase64, TABLE_FIRST_REVISION);
  }
});

test("prepareTableAttachmentUpdate: a cell edit produces new, gate-passing bytes", () => {
  const desiredGrid = [
    ["A0", "B0-edited"],
    ["", ""],
  ];
  expectWritten(prepareTableAttachmentUpdate(noteRecordName(), desiredGrid, OUR_REPLICA), desiredGrid);
});

test("prepareTableAttachmentUpdate: a row insertion is written", () => {
  const desiredGrid = [
    ["A0", "B0"],
    ["", ""],
    ["NEW", "ROW"],
  ];
  expectWritten(prepareTableAttachmentUpdate(noteRecordName(), desiredGrid, OUR_REPLICA), desiredGrid);
});

test("prepareTableAttachmentUpdate: a row deletion is written", () => {
  const desiredGrid = [["A0", "B0"]];
  expectWritten(prepareTableAttachmentUpdate(noteRecordName(), desiredGrid, OUR_REPLICA), desiredGrid);
});

test("prepareTableAttachmentUpdate: a column insertion is written", () => {
  const desiredGrid = [
    ["A0", "B0", "NEW"],
    ["", "", "COL"],
  ];
  expectWritten(prepareTableAttachmentUpdate(noteRecordName(), desiredGrid, OUR_REPLICA), desiredGrid);
});

test("prepareTableAttachmentUpdate: a column deletion is written", () => {
  const desiredGrid = [["A0"], [""]];
  expectWritten(prepareTableAttachmentUpdate(noteRecordName(), desiredGrid, OUR_REPLICA), desiredGrid);
});

test("prepareTableAttachmentUpdate: a pure reorder goes through as a delete and an insert", () => {
  const record = noteRecordName();
  // Same 2 columns, swapped - a pure reorder with nothing added or removed.
  // The step planner keeps one column and recreates the other on its far
  // side (planTableSteps); the cells land exactly as wanted.
  const desiredGrid = [
    ["B0", "A0"],
    ["", ""],
  ];
  const result = prepareTableAttachmentUpdate(record, desiredGrid, OUR_REPLICA);
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  if (result.ok) {
    assert.equal(result.changed, true);
    assert.deepEqual(gridFromTableDocument(parseTableDocument(Buffer.from(result.mergeableDataBase64, "base64"))), desiredGrid);
  }
});

test("prepareTableAttachmentUpdate: changing both axes at once goes through in steps", () => {
  const record = noteRecordName();
  const desiredGrid = [["one", "two", "three"]];
  const result = prepareTableAttachmentUpdate(record, desiredGrid, OUR_REPLICA);
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  if (result.ok) {
    assert.deepEqual(gridFromTableDocument(parseTableDocument(Buffer.from(result.mergeableDataBase64, "base64"))), desiredGrid);
  }
});

test("prepareTableAttachmentUpdate: refuses a record with no readable MergeableDataEncrypted field", () => {
  const record = noteRecordName({ fields: {} });
  const result = prepareTableAttachmentUpdate(record, [["A"]], OUR_REPLICA);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.reason, /no readable data/);
  }
});

test("prepareTableAttachmentUpdate: refuses a record whose document is a CRDT delta", () => {
  // A delta (populated `CRDT.Document.startVersion`) round-trips byte-for-byte
  // like any other document, so the round-trip gate lets it through - push has
  // to refuse it on the marker itself, and report why rather than throw.
  const doc = parseTableDocument(Buffer.from(TABLE_FIRST_REVISION, "base64"));
  doc.document.startVersion = create(VectorTimestampSchema, {
    element: [create(VectorTimestamp_ElementSchema, { replicaIndex: 0n, clock: 1n, subclock: 0n })],
  });
  const delta = encodeTableDocument(doc);
  assert.equal(tableDocumentRoundTrips(delta), true);

  const record = noteRecordName({
    fields: { MergeableDataEncrypted: { value: delta.toString("base64"), type: "ENCRYPTED_BYTES" } },
  });
  const result = prepareTableAttachmentUpdate(record, [["A0", "B0-edited"], ["", ""]], OUR_REPLICA);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.reason, /populated startVersion/);
  }
});

test("prepareTableAttachmentUpdate: refuses a record whose bytes don't decompress/round-trip", () => {
  const record = noteRecordName({
    fields: { MergeableDataEncrypted: { value: Buffer.from("not a real table").toString("base64"), type: "ENCRYPTED_BYTES" } },
  });
  const result = prepareTableAttachmentUpdate(record, [["A"]], OUR_REPLICA);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.reason, /round-trip/);
  }
});
