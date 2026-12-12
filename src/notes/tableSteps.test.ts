import assert from "node:assert/strict";
import { test } from "node:test";
import { gridFromTableDocument, parseTableDocument, tableDocumentRoundTrips } from "./decodeTableRecord.js";
import { buildNewTableDocument } from "./tableCreate.js";
import { applyTableEdit, diffTableGrid, validateTableDocumentInvariants } from "./tableEdit.js";
import { prepareTableAttachmentUpdate } from "./tablePushEdit.js";
import { planTableSteps } from "./tableSteps.js";
import type { CloudKitRecord } from "../cloudkit/databaseClient.js";

const REPLICA = new Uint8Array(Array.from({ length: 16 }, (_, i) => 0x70 + i));
const OTHER = new Uint8Array(Array.from({ length: 16 }, (_, i) => 0x90 + i));

function record(grid: string[][]): CloudKitRecord {
  return {
    recordName: "T",
    recordType: "Attachment",
    recordChangeTag: "1",
    fields: { MergeableDataEncrypted: { value: buildNewTableDocument(grid, OTHER).toString("base64"), type: "ENCRYPTED_BYTES" } },
  };
}

function update(from: string[][], to: string[][]): string[][] {
  const r = prepareTableAttachmentUpdate(record(from), to, REPLICA);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  const doc = parseTableDocument(Buffer.from(r.mergeableDataBase64, "base64"));
  validateTableDocumentInvariants(doc);
  assert.equal(tableDocumentRoundTrips(Buffer.from(r.mergeableDataBase64, "base64")), true);
  return gridFromTableDocument(doc);
}

const BASE = [["Name", "Day", "Note"], ["a", "Mon", "x"], ["b", "Tue", "y"], ["c", "Wed", "z"]];

test("each planned step is one change the engine supports", () => {
  const desired = [["Name", "Where", "Day"], ["a", "Oslo", "Mon"], ["new", "", "Thu"], ["c", "Rome", "Wed"], ["d", "", "Fri"]];
  const steps = planTableSteps(BASE, desired);
  let prev = BASE;
  for (const step of steps) {
    const kind = diffTableGrid(prev, step).kind;
    assert.ok(kind !== "unsupported" && kind !== "noop", `step ${JSON.stringify(step)} is ${kind}`);
    prev = step;
  }
  assert.deepEqual(prev, desired);
});

test("rows and columns changed in one edit", () => {
  const desired = [["Name", "Day", "Note", "Who"], ["a", "Mon", "x", "M"], ["b", "Tue", "y", "U"], ["c", "Wed", "z", "M"], ["d", "Thu", "w", "U"]];
  assert.deepEqual(update(BASE, desired), desired);
});

test("rows added in two places, a column removed, a cell edited", () => {
  const desired = [["Name", "Note"], ["first", "0"], ["a", "x"], ["b", "y!"], ["mid", "1"], ["c", "z"]];
  assert.deepEqual(update(BASE, desired), desired);
});

test("a row moved", () => {
  const desired = [["Name", "Day", "Note"], ["c", "Wed", "z"], ["a", "Mon", "x"], ["b", "Tue", "y"]];
  assert.deepEqual(update(BASE, desired), desired);
});

test("everything replaced, down to one cell", () => {
  assert.deepEqual(update(BASE, [["only"]]), [["only"]]);
  assert.deepEqual(update([["only"]], BASE), BASE);
});

test("random changes: always lands exactly on the wanted grid", () => {
  let seed = Number(process.env.NB_TABLE_SEED ?? 7);
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const words = ["a", "b", "c", "", "Mon", "Tue", "x", "y", "z", "ü→✓"];
  const randomGrid = (base?: string[][]): string[][] => {
    if (base && rand(3) > 0) {
      // A mutation of base: drop/add rows and columns, edit cells.
      let g = base.map((r) => [...r]);
      for (let k = rand(4); k > 0; k -= 1) {
        const op = rand(5);
        const cols = g[0]!.length;
        if (op === 0 && g.length > 1) g.splice(rand(g.length), 1);
        else if (op === 1) g.splice(rand(g.length + 1), 0, Array.from({ length: cols }, () => words[rand(words.length)]!));
        else if (op === 2 && cols > 1) { const c = rand(cols); g = g.map((r) => r.filter((_, i) => i !== c)); }
        else if (op === 3) { const c = rand(cols + 1); g = g.map((r) => [...r.slice(0, c), words[rand(words.length)]!, ...r.slice(c)]); }
        else { const r = rand(g.length); g[r]![rand(cols)] = words[rand(words.length)]!; }
      }
      return g;
    }
    const rows = 1 + rand(6);
    const cols = 1 + rand(5);
    return Array.from({ length: rows }, () => Array.from({ length: cols }, () => words[rand(words.length)]!));
  };
  const runs = Number(process.env.NB_TABLE_RUNS ?? 150);
  for (let i = 0; i < runs; i += 1) {
    const from = randomGrid();
    const to = randomGrid(from);
    assert.deepEqual(update(from, to), to, `run ${i}: ${JSON.stringify(from)} → ${JSON.stringify(to)}`);
  }
});

test("applyTableEdit alone still refuses multi-change edits (the planner is what makes them work)", () => {
  const doc = parseTableDocument(buildNewTableDocument(BASE, OTHER));
  assert.throws(() => applyTableEdit(doc, [["only"]], REPLICA));
});
