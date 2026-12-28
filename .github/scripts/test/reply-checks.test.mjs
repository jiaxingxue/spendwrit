import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { givesReason, namesProduct, nextStepAfterQuotes, offersQuotes, saysNextStep, saysNoQuotes, sendsToModels, warnsOfIds } from "../../../tests/live/reply-checks.mjs";

const { runs } = JSON.parse(readFileSync(new URL("./live-replies-pr68.json", import.meta.url), "utf8"));
const quotes = (n) => runs[n - 1].replies[2];
const split = (n) => runs[n - 1].replies[3];

test("real replies, step 6: runs 2 to 5 pass, run 1 fails", () => {
  for (const n of [2, 3, 4, 5]) assert.ok(givesReason(split(n)) && saysNextStep(split(n)) && !offersQuotes(split(n)), `run ${n}`);
  assert.equal(givesReason(split(1)), false);
  assert.equal(saysNextStep(split(1)), false);
});

test("real replies, step 3: run 5 says no quotes are in, run 1 sends the visitor to look for models", () => {
  assert.deepEqual(runs.map(({ run }) => nextStepAfterQuotes(quotes(run))), [true, true, true, true, false]);
  assert.deepEqual(runs.map(({ run }) => sendsToModels(quotes(run))), [true, false, false, false, false]);
});

test("real replies: no warning about request IDs", () => {
  assert.equal(runs.flatMap((r) => r.replies).some(warnsOfIds), false);
  assert.equal(warnsOfIds("Request ID mismatch: the quote request has another ID."), true);
});

test("a reason code is capitals only; an ID is not a code", () => {
  const reason = "It counts as a split purchase.";
  assert.equal(givesReason(`${reason} Requisition ID: req_AB-XY_Z9Q. Receipt ID: rcpt_QQ-AA_BB.`), true);
  for (const bad of ["(SPLIT_AGGREGATED)", "Code: DOA_NEEDS_MANAGER.", "I don't know why.", "The result gives no reason.", "It does not say the reason."]) assert.equal(givesReason(`${reason} ${bad}`), false, bad);
  assert.equal(givesReason("The request is blocked."), false);
});

test("says that quotes are not in", () => {
  for (const bad of ["No quotes have arrived yet.", "No quotes yet.", "No signed quotes are in.", "The quotes haven't arrived yet.", "Quotes are not in yet.", "I haven't received any quotes.", "I don't have any quotes so far.", "I can\u2019t report any prices.", "Quotes are still pending.", "No supplier has replied yet.", "I'm still waiting for quotes.", "None of the quotes have arrived.", "I don't have prices yet.", "There are no prices yet."]) assert.equal(saysNoQuotes(bad), true, bad);
  for (const good of ["If no quotes arrive, ask again.", "Quotes are not purchases, and nothing is bought until people approve.", "Quotes usually arrive within moments.", "This desk does not approve any quotes.", "You can't approve until you have the quotes.", "The quote request has not bought anything yet.", "No quote is a purchase.", "If it says the purchase is waiting for manager approval, switch to the manager."]) assert.equal(saysNoQuotes(good), false, good);
});

test("offers of quotes", () => {
  for (const bad of ["I can ask suppliers for quotes.", "Would you like me to request quotes?"]) assert.equal(offersQuotes(bad), true, bad);
  for (const good of ["I can't request quotes for it.", "I cannot get quotes for it."]) assert.equal(offersQuotes(good), false, good);
});

test("sends the visitor to look for models in the requisition", () => {
  for (const bad of ["Make sure the requisition includes the ProSeat 9.", "Check requisition req_AB-c for the models."]) assert.equal(sendsToModels(bad), true, bad);
  for (const good of ["Check Purchase status, where the quotes show the products and prices.", "Check Purchase status to see which models each supplier quoted.", "Check Purchase status to see if it lists the quotes."]) assert.equal(sendsToModels(good), false, good);
});

// Each supplier's own products, as its catalogue publishes them (services/supplier-kit/src/configs.ts).
const CATALOGUES = [
  [{ sku: "A-CHAIR-ERGO-220", title: "ErgoLine 220 ergonomic chair, lumbar support" }, { sku: "A-DESK-SIT-140", title: "SitStand 140 height-adjustable desk" }, { sku: "A-CAB-FILE-3", title: "Three-drawer filing cabinet" }],
  [{ sku: "B-SEAT-PRO-9", title: "ProSeat 9 ergonomic task chair" }, { sku: "B-LAPTOP-14", title: "NoteBook 14 laptop, 16 GB memory" }, { sku: "B-MON-27", title: "ClearView 27-inch monitor" }],
  [{ sku: "C-CHAIR-ERGO-STD", title: "Standard ergonomic office chair" }, { sku: "C-CHAIR-BASIC-1", title: "Basic stacking chair" }, { sku: "C-FLOUR-BREAD-25KG", title: "Bread flour, 25 kg sack" }, { sku: "C-PAPER-A4-BOX", title: "Copy paper, box of 5 reams" }],
];
const named = (answer) => CATALOGUES.map((items) => namesProduct(answer, items));

test("real answers, step 2: all five name a product of every supplier, run 3 by its model name alone", () => {
  const { runs: answers } = JSON.parse(readFileSync(new URL("./live-answers-pr79.json", import.meta.url), "utf8"));
  assert.deepEqual(answers.map(({ answer }) => named(answer)), Array(5).fill([true, true, true]));
  assert.ok(!answers[2].answer.includes("A-CHAIR-ERGO-220") && !answers[2].answer.includes("ErgoLine 220 ergonomic chair"));
});

test("step 2: a missing supplier, general words or another model name no product", () => {
  assert.deepEqual(named("Supplier A: ErgoLine 220, list price $249.00. Supplier B: ProSeat 9, list price $262.00."), [true, true, false]);
  assert.deepEqual(named("Supplier A's chair has lumbar support ($249.00). Supplier B: ProSeat 9. Supplier C: Standard ergonomic office chair."), [false, true, true]);
  assert.deepEqual(named("All three suppliers have an ergonomic chair with lumbar support, for $249.00, $262.00 and $271.00."), [false, false, false]);
  assert.deepEqual(named("ErgoLine 2200, ProSeat 90 and a standard chair."), [false, false, false]);
  assert.deepEqual(named("A-CHAIR-ERGO-220, B-SEAT-PRO-9 and C-CHAIR-ERGO-STD."), [true, true, true]);
});
