import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { prepareNoteTextUpdate } from "../commands/push.js";
import type { CloudKitRecord } from "../cloudkit/databaseClient.js";
import type { CloneStateNoteEntry } from "./cloneState.js";
import { classifyNoteRecord } from "./decodeNoteRecord.js";
import { decodeTableMarkdown, gridFromTableDocument, parseTableDocument, tableDocumentRoundTrips } from "./decodeTableRecord.js";
import { planEmbedRepresentations } from "./embedPushEdit.js";
import { parseNoteMarkdown } from "./parseNoteMarkdown.js";
import { decodeNoteEmbedSlots, OBJECT_REPLACEMENT_CHARACTER, renderPlaceholders, TABLE_UTI } from "./noteAttachments.js";
import { buildInitialNoteDocument, encodeNoteDocument, parseNoteDocument, validateDocumentInvariants } from "./noteDocument.js";
import { compressNoteDocument, decompressNoteDocument } from "./noteText.js";
import { attachNewTableEmbeds, buildNewTableDocument, tableAttachmentCreateFields } from "./tableCreate.js";

const REPLICA = new Uint8Array(Array.from({ length: 16 }, (_, i) => 0xc0 + i));
const NOTE_ID = "5A2B8C10-77DE-4F1A-9C33-6B0E2D4A8F57";

test("buildNewTableDocument: any grid, verified against Apple's seed table", () => {
  const grids = [
    [["a"]],
    [["Column A", "Column B"], ["1", "2"]],
    [["Place", "Area", "Notes"], ["Alpha", "North", ""], ["Beta", "Süd", "bar → ✓"]],
    Array.from({ length: 12 }, (_, r) => Array.from({ length: 6 }, (_, c) => `r${r}c${c}`)),
  ];
  for (const grid of grids) {
    const bytes = buildNewTableDocument(grid, REPLICA);
    assert.equal(tableDocumentRoundTrips(bytes), true);
    assert.deepEqual(gridFromTableDocument(parseTableDocument(bytes)), grid);
  }
});

test("buildNewTableDocument refuses empty and ragged grids", () => {
  assert.throws(() => buildNewTableDocument([], REPLICA), /at least one row/);
  assert.throws(() => buildNewTableDocument([["a", "b"], ["c"]], REPLICA), /same number of cells/);
});

test("tableAttachmentCreateFields is Apple's captured field set", () => {
  const fields = tableAttachmentCreateFields(NOTE_ID, "Notes", "AAAA", 1);
  assert.deepEqual(Object.keys(fields).sort(), [
    "CreationDate", "EncryptedValues", "EncryptedValuesAsset", "MergeableDataAsset", "MergeableDataEncrypted",
    "MinimumSupportedNotesVersion", "Note", "TitleEncrypted", "UTI", "UTIEncrypted",
  ]);
  assert.equal(fields.UTI?.value, TABLE_UTI);
});

test("attachNewTableEmbeds gives each new placeholder its own length-1 attachment run", () => {
  const text = `Title\nabove\n${OBJECT_REPLACEMENT_CHARACTER}\nbetween\n${OBJECT_REPLACEMENT_CHARACTER}\nbelow\n`;
  const doc = buildInitialNoteDocument(text, REPLICA);
  const first = text.indexOf(OBJECT_REPLACEMENT_CHARACTER);
  attachNewTableEmbeds(doc, [{ offset: first, attachmentId: "T1" }, { offset: text.indexOf(OBJECT_REPLACEMENT_CHARACTER, first + 1), attachmentId: "T2" }]);
  validateDocumentInvariants(doc);
  const carriers = doc.attributeRuns.filter((r) => r.attachmentInfo !== undefined);
  assert.deepEqual(carriers.map((r) => [r.length, r.attachmentInfo?.attachmentIdentifier]), [[1, "T1"], [1, "T2"]]);
  const slots = decodeNoteEmbedSlots(compressNoteDocument(encodeNoteDocument(doc)));
  assert.deepEqual(slots?.map((s) => (s.kind === "attachment" ? s.ref.attachmentIdentifier : "?")), ["T1", "T2"]);
});

function noteRecord(text: string): CloudKitRecord {
  const raw = encodeNoteDocument(buildInitialNoteDocument(text, REPLICA));
  return {
    recordName: NOTE_ID,
    recordType: "Note",
    recordChangeTag: "1a",
    fields: { TextDataEncrypted: { value: compressNoteDocument(raw).toString("base64"), type: "ENCRYPTED_BYTES" } },
  };
}

test("end to end: a Markdown table in an edited note becomes a real table, and pulls back as the same Markdown", () => {
  // What Notes holds today: the vault's table carried as literal pipe text.
  const table = "| Place | Area |\n| --- | --- |\n| Alpha | North |\n| Beta | Süd |";
  const remoteText = `Note\nList:\n${table.split("\n").join("\n")}\nPlan below.\n`;
  const record = noteRecord(remoteText);
  const classified = classifyNoteRecord(record);
  assert.equal(classified.status, "ok");
  if (classified.status !== "ok") return;
  assert.equal(classified.embedSlots.length, 0);

  // The local file: the same table, now meant as a table, plus an edit.
  const localText = `Note\nList:\n${table}\nPlan below, edited.\n`;
  const plan = planEmbedRepresentations(localText, [], new Set(), { createTables: true });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.equal(plan.newTables.length, 1);
  assert.deepEqual(plan.newTables[0]!.block.grid, [["Place", "Area"], ["Alpha", "North"], ["Beta", "Süd"]]);
  assert.equal(plan.reconstructedBodyText, `Note\nList:\n${OBJECT_REPLACEMENT_CHARACTER}\nPlan below, edited.\n`);

  const desired = parseNoteMarkdown(plan.reconstructedBodyText);
  assert.equal(desired.status, "ok");
  if (desired.status !== "ok") return;
  const tableBytes = buildNewTableDocument(plan.newTables[0]!.block.grid, REPLICA);
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  const update = prepareNoteTextUpdate(
    record,
    classified.bodyText,
    desired,
    [{ kind: "attachment", ref: { attachmentIdentifier: "NEWTABLE-1", typeUti: TABLE_UTI } }],
    REPLICA,
    { file: "Note.md", recordChangeTag: "1a", modificationDate: 0 } as CloneStateNoteEntry,
    summary,
    [{ ordinal: plan.newTables[0]!.ordinal, attachmentId: "NEWTABLE-1" }],
  );
  assert.deepEqual(summary.refused, []);
  assert.equal(update?.status, "ok");
  if (update?.status !== "ok") return;

  // The next pull: the note now has one table slot, and renders back to the local Markdown.
  const pushed = Buffer.from(update.payloadBase64, "base64");
  validateDocumentInvariants(parseNoteDocument(decompressNoteDocument(pushed)));
  const after = classifyNoteRecord({ ...record, fields: { TextDataEncrypted: { value: update.payloadBase64, type: "ENCRYPTED_BYTES" } } });
  assert.equal(after.status, "ok");
  if (after.status !== "ok") return;
  assert.equal(after.publishable, true);
  assert.deepEqual(after.embedSlots, [{ kind: "attachment", ref: { attachmentIdentifier: "NEWTABLE-1", typeUti: TABLE_UTI } }]);
  const rendered = renderPlaceholders(after.markdownText, [decodeTableMarkdown(tableBytes)]);
  const replan = planEmbedRepresentations(rendered, after.embedSlots, new Set());
  assert.ok(replan.ok, replan.ok ? "" : replan.reason);
  assert.equal(replan.reconstructedBodyText, after.markdownText, "an unedited pull must plan back to no change");
  assert.deepEqual(replan.tables[0]!.block.grid, plan.newTables[0]!.block.grid);
  console.log(JSON.stringify(rendered));
});

test("createTables never applies when the note already has a table to edit", () => {
  const slots = [{ kind: "attachment" as const, ref: { attachmentIdentifier: "T", typeUti: TABLE_UTI } }];
  const local = "x\n| a |\n| - |\n| b |\ny\n| c |\n| - |\n| d |\n";
  const plan = planEmbedRepresentations(local, slots, new Set(), { createTables: true });
  assert.equal(plan.ok, false);
});

test("without createTables, nothing changes for table blocks", () => {
  const plan = planEmbedRepresentations("x\n| a |\n| - |\n| b |\n", [], new Set());
  assert.equal(plan.ok, false);
});

test("matchTablesToBlocks: keeps order, picks the most similar block", async () => {
  const { matchTablesToBlocks } = await import("./embedPushEdit.js");
  const t1 = [["a", "b"], ["1", "2"]];
  const t2 = [["x", "y"], ["9", "8"]];
  const n = [["new"], ["n"]];
  assert.deepEqual(matchTablesToBlocks([t1, t2], [n, t1, n, t2]), [1, 3]);
  assert.deepEqual(matchTablesToBlocks([t1], [n, [["a", "b"], ["1", "edited"]]]), [1]);
  assert.equal(matchTablesToBlocks([t1, t2], [t1]), undefined);
});

test("end to end: a note with a table gains a second one above it while the first is edited", () => {
  // Remote: prose, then a real table (built and attached the way push does).
  const existingGrid = [["Day", "Plan"], ["Mon", "fly"], ["Tue", "rest"]];
  const doc = buildInitialNoteDocument(`Trip\nIntro\n${OBJECT_REPLACEMENT_CHARACTER}\nOutro\n`, REPLICA);
  attachNewTableEmbeds(doc, [{ offset: "Trip\nIntro\n".length, attachmentId: "OLD-T" }]);
  const record: CloudKitRecord = {
    recordName: NOTE_ID,
    recordType: "Note",
    recordChangeTag: "1a",
    fields: { TextDataEncrypted: { value: compressNoteDocument(encodeNoteDocument(doc)).toString("base64"), type: "ENCRYPTED_BYTES" } },
  };
  const classified = classifyNoteRecord(record);
  assert.equal(classified.status, "ok");
  if (classified.status !== "ok") return;
  const oldTableMd = "| Day | Plan |\n| - | - |\n| Mon | fly |\n| Tue | rest |";
  const base = renderPlaceholders(classified.markdownText, [oldTableMd]);
  const basePlan = planEmbedRepresentations(base, classified.embedSlots, new Set());
  assert.ok(basePlan.ok);
  assert.deepEqual(basePlan.tables[0]!.block.grid, existingGrid);

  // Local: a new table between Intro and the old one, and an edit in the old table.
  const newTableMd = "| Who | Where |\n| --- | --- |\n| Alex | Oslo |";
  const local = base.replace("Intro\n", `Intro\n${newTableMd}\n\n`).replace("| Tue | rest |", "| Tue | rest, beach |");
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), {
    createTables: true,
    existingTableGrids: basePlan.tables.map((t) => t.block.grid),
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.equal(plan.newTables.length, 1);
  assert.deepEqual(plan.newTables[0]!.block.grid, [["Who", "Where"], ["Alex", "Oslo"]]);
  assert.equal(plan.tables.length, 1);
  assert.equal(plan.tables[0]!.ref.attachmentIdentifier, "OLD-T");
  assert.deepEqual(plan.tables[0]!.block.grid[2], ["Tue", "rest, beach"]);
  assert.deepEqual(plan.order.map((o) => o.kind), ["new", "slot"]);

  const desired = parseNoteMarkdown(plan.reconstructedBodyText);
  assert.equal(desired.status, "ok");
  if (desired.status !== "ok") return;
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  const expected = [
    { kind: "attachment" as const, ref: { attachmentIdentifier: "NEW-T", typeUti: TABLE_UTI } },
    classified.embedSlots[0]!,
  ];
  const update = prepareNoteTextUpdate(
    record, classified.bodyText, desired, expected, REPLICA,
    { file: "Trip.md", recordChangeTag: "1a", modificationDate: 0 } as CloneStateNoteEntry, summary,
    [{ ordinal: plan.newTables[0]!.ordinal, attachmentId: "NEW-T" }],
  );
  assert.deepEqual(summary.refused, []);
  assert.equal(update?.status, "ok");
  if (update?.status !== "ok") return;
  assert.deepEqual(decodeNoteEmbedSlots(Buffer.from(update.payloadBase64, "base64")), expected);
});

test("without the last-synced grids, a note with a table still refuses extra blocks", () => {
  const slots = [{ kind: "attachment" as const, ref: { attachmentIdentifier: "T", typeUti: TABLE_UTI } }];
  const plan = planEmbedRepresentations("| a |\n| - |\n| b |\n\n| c |\n| - |\n| d |\n", slots, new Set(), { createTables: true });
  assert.equal(plan.ok, false);
});

test("end to end: an emoji above the new table doesn't shift it", () => {
  const record = noteRecord("Heading 🏖️ text\nIntro 😀\nOutro\n");
  const classified = classifyNoteRecord(record);
  assert.equal(classified.status, "ok");
  if (classified.status !== "ok") return;
  const local = "Heading 🏖️ text\nIntro 😀\n| a | b |\n| - | - |\n| 1 | 2 |\nOutro\n";
  const plan = planEmbedRepresentations(local, [], new Set(), { createTables: true });
  assert.ok(plan.ok);
  const desired = parseNoteMarkdown(plan.reconstructedBodyText);
  assert.equal(desired.status, "ok");
  if (desired.status !== "ok") return;
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  const update = prepareNoteTextUpdate(
    record, classified.bodyText, desired, [{ kind: "attachment", ref: { attachmentIdentifier: "E", typeUti: TABLE_UTI } }], REPLICA,
    { file: "Trip.md", recordChangeTag: "1a", modificationDate: 0 } as CloneStateNoteEntry, summary,
    [{ ordinal: 0, attachmentId: "E" }],
  );
  assert.deepEqual(summary.refused, []);
  assert.equal(update?.status, "ok");
});

function twoTableNote(gridA: string[][], gridB: string[][]) {
  const text = `Note\nA:\n${OBJECT_REPLACEMENT_CHARACTER}\nB:\n${OBJECT_REPLACEMENT_CHARACTER}\nEnd\n`;
  const doc = buildInitialNoteDocument(text, REPLICA);
  const first = text.indexOf(OBJECT_REPLACEMENT_CHARACTER);
  attachNewTableEmbeds(doc, [
    { offset: first, attachmentId: "TA" },
    { offset: text.indexOf(OBJECT_REPLACEMENT_CHARACTER, first + 1), attachmentId: "TB" },
  ]);
  const record: CloudKitRecord = {
    recordName: NOTE_ID,
    recordType: "Note",
    recordChangeTag: "1a",
    fields: { TextDataEncrypted: { value: compressNoteDocument(encodeNoteDocument(doc)).toString("base64"), type: "ENCRYPTED_BYTES" } },
  };
  const classified = classifyNoteRecord(record);
  assert.equal(classified.status, "ok");
  if (classified.status !== "ok") throw new Error("unreachable");
  const md = (g: string[][]) => [`| ${g[0]!.join(" | ")} |`, `| ${g[0]!.map(() => "-").join(" | ")} |`, ...g.slice(1).map((r) => `| ${r.join(" | ")} |`)].join("\n");
  const base = renderPlaceholders(classified.markdownText, [md(gridA), md(gridB)]);
  return { record, classified, base, md };
}

function deleteOne(gridA: string[][], gridB: string[][], keep: "A" | "B") {
  const { record, classified, base, md } = twoTableNote(gridA, gridB);
  const local = keep === "A" ? base.replace(`B:\n${md(gridB)}\n`, "B:\n") : base.replace(`A:\n${md(gridA)}\n`, "A:\n");
  assert.notEqual(local, base);
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), {
    deleteTables: true,
    existingTableGrids: [gridA, gridB],
    existingTableContexts: ["A:", "B:"],
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.deepEqual(plan.deletedSlots, [keep === "A" ? 1 : 0]);
  const desired = parseNoteMarkdown(plan.reconstructedBodyText);
  assert.equal(desired.status, "ok");
  if (desired.status !== "ok") return;
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  const kept = classified.embedSlots[keep === "A" ? 0 : 1]!;
  const update = prepareNoteTextUpdate(
    record, classified.bodyText, desired, [kept], REPLICA,
    { file: "Note.md", recordChangeTag: "1a", modificationDate: 0 } as CloneStateNoteEntry, summary, [], plan.deletedSlots,
  );
  assert.deepEqual(summary.refused, []);
  assert.equal(update?.status, "ok");
  if (update?.status !== "ok") return;
  assert.deepEqual(decodeNoteEmbedSlots(Buffer.from(update.payloadBase64, "base64")), [kept]);
}

test("delete: the second of two tables", () => {
  deleteOne([["Day", "Plan"], ["Mon", "fly"]], [["Who", "Where"], ["Alex", "Oslo"]], "A");
});

test("delete: the first of two tables", () => {
  deleteOne([["Day", "Plan"], ["Mon", "fly"]], [["Who", "Where"], ["Alex", "Oslo"]], "B");
});

test("delete: the right one goes even when both tables are identical", () => {
  deleteOne([["x"], ["1"]], [["x"], ["1"]], "A");
  deleteOne([["x"], ["1"]], [["x"], ["1"]], "B");
});

test("delete: refused unless asked for", () => {
  const { classified, base, md } = twoTableNote([["a"], ["1"]], [["b"], ["2"]]);
  const local = base.replace(`B:\n${md([["b"], ["2"]])}\n`, "B:\n");
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), { createTables: true, existingTableGrids: [[["a"], ["1"]], [["b"], ["2"]]] });
  assert.equal(plan.ok, false);
});

test("alignTablesToBlocks: deletions and additions", async () => {
  const { alignTablesToBlocks } = await import("./embedPushEdit.js");
  const a = [["a"], ["1"]];
  const b = [["b"], ["2"]];
  const n = [["new"], ["n"]];
  assert.deepEqual(alignTablesToBlocks([a, b], [b]), [-1, 0]);
  assert.deepEqual(alignTablesToBlocks([a, b], [a]), [0, -1]);
  assert.deepEqual(alignTablesToBlocks([a, b], [n, a, b]), [1, 2]);
  assert.deepEqual(alignTablesToBlocks([a], []), [-1]);
});

test("attachNewTableEmbeds: a paragraphStyle with no style field set is Body, not Title", async () => {
  const { create } = await import("@bufbuild/protobuf");
  const { ParagraphStyleSchema } = await import("./gen/topotext_pb.js");
  const text = `T\nx\n${OBJECT_REPLACEMENT_CHARACTER}\n`;
  const doc = buildInitialNoteDocument(text, REPLICA);
  for (const run of doc.attributeRuns) run.paragraphStyle = create(ParagraphStyleSchema, {});
  assert.doesNotThrow(() => attachNewTableEmbeds(doc, [{ offset: text.indexOf(OBJECT_REPLACEMENT_CHARACTER), attachmentId: "T" }]));
  const titled = buildInitialNoteDocument(text, REPLICA);
  for (const run of titled.attributeRuns) run.paragraphStyle = create(ParagraphStyleSchema, { style: 0 });
  assert.throws(() => attachNewTableEmbeds(titled, [{ offset: text.indexOf(OBJECT_REPLACEMENT_CHARACTER), attachmentId: "T" }]), /style 0/);
});

test("tableResembles: header, or half the cells; anything else is a different table", async () => {
  const { tableResembles } = await import("./embedPushEdit.js");
  const t = [["Item", "Qty"], ["tickets", "2"], ["snacks", "5"]];
  assert.equal(tableResembles(t, [["Item", "Qty"], ["x", "y"]]), true, "same header");
  assert.equal(tableResembles(t, [["New", "row"], ["Item", "Qty"], ["tickets", "2"], ["snacks", "5"]]), true, "rows added on top");
  assert.equal(tableResembles(t, [["Thing", "Count"], ["tickets", "2"], ["snacks", "5"]]), true, "header renamed, cells kept");
  assert.equal(tableResembles(t, [["City", "Days"], ["Lyon", "5"]]), false, "a different table");
});

test("replace: a table swapped for a different one in the same spot is a delete and a create", () => {
  const a = [["Day", "Plan"], ["Mon", "fly"]];
  const b = [["Who", "Where"], ["Alex", "Oslo"]];
  const { record, classified, base, md } = twoTableNote(a, b);
  const c = [["City", "Days"], ["Lyon", "5"]];
  const local = base.replace(md(b), md(c));
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), {
    createTables: true,
    deleteTables: true,
    existingTableGrids: [a, b],
    existingTableContexts: ["A:", "B:"],
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.deepEqual(plan.deletedSlots, [1]);
  assert.equal(plan.newTables.length, 1);
  assert.deepEqual(plan.newTables[0]!.block.grid, c);
  assert.deepEqual(plan.order.map((o) => o.kind), ["slot", "new"]);

  const desired = parseNoteMarkdown(plan.reconstructedBodyText);
  assert.equal(desired.status, "ok");
  if (desired.status !== "ok") return;
  const summary = { conflicts: [] as string[], refused: [] as string[] };
  const expected = [classified.embedSlots[0]!, { kind: "attachment" as const, ref: { attachmentIdentifier: "NEW-C", typeUti: TABLE_UTI } }];
  const update = prepareNoteTextUpdate(
    record, classified.bodyText, desired, expected, REPLICA,
    { file: "Note.md", recordChangeTag: "1a", modificationDate: 0 } as CloneStateNoteEntry, summary,
    [{ ordinal: plan.newTables[0]!.ordinal, attachmentId: "NEW-C" }], plan.deletedSlots,
  );
  assert.deepEqual(summary.refused, []);
  assert.equal(update?.status, "ok");
  if (update?.status !== "ok") return;
  assert.deepEqual(decodeNoteEmbedSlots(Buffer.from(update.payloadBase64, "base64")), expected);
});

test("replace: a heavily edited table that keeps its header is still the same table", () => {
  const a = [["Day", "Plan"], ["Mon", "fly"], ["Tue", "rest"]];
  const b = [["Who", "Where"], ["Alex", "Oslo"]];
  const { classified, base, md } = twoTableNote(a, b);
  const local = base.replace(md(a), md([["Day", "Plan"], ["Wed", "hike"], ["Thu", "beach"], ["Fri", "fly home"]]));
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), {
    createTables: true, deleteTables: true, existingTableGrids: [a, b], existingTableContexts: ["A:", "B:"],
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.deepEqual(plan.deletedSlots, []);
  assert.equal(plan.newTables.length, 0);
  assert.equal(plan.tables.length, 2);
});

test("replace: with only creating turned on, the swap is refused and says why", () => {
  const a = [["Day", "Plan"], ["Mon", "fly"]];
  const b = [["Who", "Where"], ["Alex", "Oslo"]];
  const { classified, base, md } = twoTableNote(a, b);
  const local = base.replace(md(b), md([["City", "Days"], ["Lyon", "5"]]));
  const plan = planEmbedRepresentations(local, classified.embedSlots, new Set(), {
    createTables: true, existingTableGrids: [a, b], existingTableContexts: ["A:", "B:"],
  });
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.match(plan.reason, /deleting tables isn't turned on/);
});
