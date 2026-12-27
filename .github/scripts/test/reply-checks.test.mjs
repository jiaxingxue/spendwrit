import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { givesReason, nextStepAfterQuotes, offersQuotes, saysNextStep, saysNoQuotes, sendsToModels, warnsOfIds } from "../../../tests/live/reply-checks.mjs";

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
