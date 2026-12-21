import test from "node:test";
import assert from "node:assert/strict";
import { SLOT_NICKNAMES, slotNickname, assignSlotNicknames, displaySlotName } from "../src/slot-nickname.mjs";

test("nicknames <=8 letters, known mapping", () => {
  for (const n of SLOT_NICKNAMES) assert.ok(/^[A-Za-z]{1,8}$/.test(n), n);
  assert.equal(slotNickname("saga16226"), "Mochi");
  assert.equal(slotNickname("timpan8129@gmail.com"), "Pudding");
});
test("unique within list, admin sees real", () => {
  const slots = [{ name: "saga16226", target: "a" }, { name: "timpan8129", target: "b" }, { name: "x", target: "a" }];
  const nicks = assignSlotNicknames(slots);
  assert.equal(new Set(nicks).size, 3);
  assert.equal(displaySlotName({ name: "saga16226" }, "admin"), "saga16226");
  assert.equal(displaySlotName({ name: "saga16226" }, "user"), "Mochi");
});
