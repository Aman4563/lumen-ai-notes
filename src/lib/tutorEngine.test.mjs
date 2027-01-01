import assert from "node:assert/strict";
import test from "node:test";

import { openingEngine } from "./tutorEngine.js";

test("a stored choice of engine always wins", () => {
  for (const stored of ["mac-local", "phone-local"]) {
    for (const serverMissing of [false, true]) {
      assert.equal(openingEngine({ stored, serverMissing }), stored, `${stored}, server missing: ${serverMissing}`);
    }
  }
});

test("without a choice the tutor opens on the engine that works on this copy", () => {
  assert.equal(openingEngine({ stored: null, serverMissing: false }), "mac-local");
  assert.equal(openingEngine({ stored: null, serverMissing: true }), "phone-local");
});

test("a stored value that is no engine counts as no choice", () => {
  for (const stored of ["", "cloud", "MAC-LOCAL", undefined]) {
    assert.equal(openingEngine({ stored, serverMissing: false }), "mac-local", String(stored));
    assert.equal(openingEngine({ stored, serverMissing: true }), "phone-local", String(stored));
  }
});
