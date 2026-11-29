import assert from "node:assert/strict";
import test from "node:test";
import { disambiguatedCollectionLocations, initialAuthorizationSelection } from "./src/authorization-review-state.ts";

test("opens the review when exactly one compatible collection is available", () => {
  assert.deepEqual(initialAuthorizationSelection(["one"], null), {
    collectionId: "one",
    reviewing: true
  });
});

test("requires explicit selection when multiple compatible collections are available", () => {
  assert.deepEqual(initialAuthorizationSelection(["one", "two"], null), {
    collectionId: "",
    reviewing: false
  });
});

test("opens the review for a specifically requested compatible collection", () => {
  // A requested collection is represented by the sole visible compatible choice.
  assert.deepEqual(initialAuthorizationSelection(["requested"], null), {
    collectionId: "requested",
    reviewing: true
  });
});

test("discards a stale saved collection instead of silently replacing it among several", () => {
  assert.deepEqual(initialAuthorizationSelection(["current", "other"], {
    collectionId: "stale",
    collectionConfirmed: true,
    reviewing: true
  }), {
    collectionId: "",
    reviewing: false
  });
});

test("does not restore an unconfirmed selection saved by an older portal", () => {
  assert.deepEqual(initialAuthorizationSelection(["only", "other"], {
    collectionId: "only",
    reviewing: true
  }), {
    collectionId: "",
    reviewing: false
  });
});

test("restores an explicit valid selection", () => {
  assert.deepEqual(initialAuthorizationSelection(["selected", "other"], {
    collectionId: "selected",
    collectionConfirmed: true,
    reviewing: true
  }), {
    collectionId: "selected",
    reviewing: true
  });
});

test("restores a confirmed return to the collection step for a single collection", () => {
  assert.deepEqual(initialAuthorizationSelection(["only"], {
    collectionId: "only",
    collectionConfirmed: true,
    reviewing: false
  }), {
    collectionId: "only",
    reviewing: false
  });
});

const choice = (id, display_name = "Notes", connector_name = "Cloud") => ({ id, display_name, connector_name });

test("labels only normalized name and location collisions, retaining original spelling and group order", () => {
  const choices = [
    choice("xAB12345678", "ＮＯＴＥＳ", "Ｃloud"), choice("separate", "Notes", "Computer"),
    choice("yAB12345678", "notes", "CLOUD"), choice("C12345678"), choice("short"), choice("short")
  ];
  assert.deepEqual([...disambiguatedCollectionLocations(choices)], [
    ["xAB12345678", "Ｃloud · ID …xAB12345678"], ["yAB12345678", "CLOUD · ID …yAB12345678"],
    ["C12345678", "Cloud · ID …C12345678"], ["short", "Cloud · ID …short"], ["separate", "Computer"]
  ]);
  assert.deepEqual([...disambiguatedCollectionLocations([])], []);
});

test("retains the full shorter ID, distinguishes a longer ID, and ignores duplicate copies of an ID", () => {
  const ids = ["12345678", "long12345678", "repeated00000009", "repeated00000009", ""];
  assert.deepEqual([...disambiguatedCollectionLocations(ids.map(id => choice(id))).values()], [
    "Cloud · ID …12345678", "Cloud · ID …g12345678", "Cloud · ID …00000009", "Cloud · ID …"
  ]);
});

test("assigns every same-named collection its eight-character suffix when those suffixes are unique", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => choice("collection-" + String(i).padStart(8, "0")));
  const labels = disambiguatedCollectionLocations(rows);
  assert.equal(labels.size, rows.length);
  for (const { id } of rows) assert.equal(labels.get(id), "Cloud · ID …" + id.slice(-8));
});
