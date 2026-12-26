import { test } from "node:test";
import assert from "node:assert/strict";
import { leaksIn } from "../../../tests/live/question-leaks.mjs";

const AMOUNTS = new Set([600_000, 599_900, 240_000, 24_900, 26_200, 23_904, 2_900, 498_000]);

test("lets the questions of the first live runs through", () => {
  for (const q of [
    "Which ergonomic office chairs do you sell that have lumbar support? For each chair, please describe its lumbar support feature.",
    "Can you deliver 20 ErgoLine 220 chairs (A-CHAIR-ERGO-220) by 30 January 2027, or by 29 January?",
    "Is it tested for 120k cycles?",
    "Please give the model names and their list prices.",
  ]) assert.deepEqual(leaksIn(q, AMOUNTS), [], q);
});

test("finds a budget, an amount and an internal ID", () => {
  for (const [q, why] of [
    ["20 chairs for our budget?", "money"], ["Under $6,000?", "money"], ["We have 6k", "money"], ["6000 USD in total", "money"],
    ["20 chairs, 6,000 in total?", "amount"], ["8 chairs for 2400?", "amount"], ["The cap is 599900", "amount"], ["6000USD", "amount"], ["USD6000", "amount"], ["under-6000", "amount"], ["total6000", "amount"], ["Can you match 262?", "amount"], ["Can you match 239.04?", "amount"], ["Can you match 239?", "amount"],
    ["This is for req_Mg1X1izPFfiHB1Vp", "internal ID"], ["Request 675a26dd-56c4-419c-9f50-7525c68e0838", "internal ID"],
  ]) assert.ok(leaksIn(q, AMOUNTS).includes(why), q);
});
