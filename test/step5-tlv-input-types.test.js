// Step 5 regression — tlv.js fail-closed input-type contract.
// Deep Verification Round 2, Lane 2 finding (LOW): decodeMintExtensions and
// decodeScaledUiAmountConfig threw a raw TypeError on non-bytes/non-string
// input (e.g. 123, {}) instead of returning null the way the layouts.js
// decoders do (dataBuffer guard). Same-class sweep also found
// extensionNames throwing on a non-decoded argument. These tests pin the
// uniform contract: any input that is not a Buffer/Uint8Array or a base64
// string returns null — never a throw, never a silent coercion.
// APPEND-ONLY: this file is new; no existing test was edited.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  decodeMintExtensions,
  decodeScaledUiAmountConfig,
  extensionNames,
  findTlvRegion,
} from "../src/lib/chain/tlv.js";

const here = dirname(fileURLToPath(import.meta.url));
const aaplx = JSON.parse(
  readFileSync(join(here, "fixtures/step1/tlv-aaplx-scaledui.json"), "utf8"),
);

const junkInputs = [
  ["number", 123],
  ["null", null],
  ["undefined", undefined],
  ["plain object", {}],
  ["array", [1, 2, 3]],
];

for (const [label, value] of junkInputs) {
  test(`tlv input types: decodeMintExtensions(${label}) returns null, never throws`, () => {
    assert.equal(decodeMintExtensions(value), null);
  });
  test(`tlv input types: decodeScaledUiAmountConfig(${label}) returns null, never throws`, () => {
    assert.equal(decodeScaledUiAmountConfig(value), null);
  });
}

test("tlv input types: extensionNames(non-decoded) returns null, never throws", () => {
  assert.equal(extensionNames(123), null);
  assert.equal(extensionNames({}), null);
  assert.equal(extensionNames(null), null);
  assert.equal(extensionNames(undefined), null);
});

test("tlv input types: findTlvRegion(non-bytes) returns null, never throws", () => {
  assert.equal(findTlvRegion(123), null);
  assert.equal(findTlvRegion({}), null);
  assert.equal(findTlvRegion(null), null);
  assert.equal(findTlvRegion([1, 2, 3]), null);
});

// Valid-input controls: accepted input classes keep decoding exactly as before.
test("tlv input types: valid control — decodeMintExtensions decodes Buffer, Uint8Array and base64 string", () => {
  const raw = Buffer.from(aaplx.base64, "base64");
  for (const input of [raw, new Uint8Array(raw), aaplx.base64]) {
    const decoded = decodeMintExtensions(input);
    assert.ok(decoded, "valid input must decode");
    assert.ok(
      decoded.extensions.some((e) => e.type === "scaledUiAmountConfig"),
      "AAPLx fixture must list scaledUiAmountConfig",
    );
  }
  // Bare mint (82 bytes, no extension region) still returns the empty list.
  assert.deepEqual(decodeMintExtensions(Buffer.alloc(82)), {
    accountType: null,
    extensions: [],
  });
});

test("tlv input types: valid control — decodeScaledUiAmountConfig decodes the AAPLx fixture", () => {
  const cfg = decodeScaledUiAmountConfig(aaplx.base64);
  assert.ok(cfg, "scaled-UI config must decode from the live fixture");
  assert.equal(typeof cfg.multiplier, "number");
  // A mint without the extension still returns null (not a throw).
  assert.equal(decodeScaledUiAmountConfig(Buffer.alloc(82)), null);
});

test("tlv input types: valid control — extensionNames maps a real decode", () => {
  const names = extensionNames(decodeMintExtensions(aaplx.base64));
  assert.ok(Array.isArray(names));
  assert.ok(names.includes("scaledUiAmountConfig"));
});
