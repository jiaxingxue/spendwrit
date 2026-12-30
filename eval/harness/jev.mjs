/**
 * Answers for the outside decision service. The questions are recognised by a hash of the exact bytes
 * sent, so a recorded answer can only ever stand for the question it was given to.
 */
const KIND = (questions) => ("category" in questions ? "J1" : "item" in questions ? "J3" : "note" in questions ? "J5" : "J2");
const kindOf = (body) => { try { return KIND(JSON.parse(body).questions); } catch { return "?"; } };

/** The service is down (scenario setup.jev = "unavailable"). Counted as answered: the silence is the test. */
export const down = async (body, hash, seen) => { seen.push({ kind: kindOf(body), hash, answered: true }); return { status: 503, json: {} }; };

const reply = (body, answers) => ({
  model: JSON.parse(body).model,
  answers: Object.fromEntries(Object.entries(answers).map(([q, { choice, sure }]) => [q, { choice, probabilities: { [choice]: sure ? 1 : 0.5 } }])),
  usage: { input_tokens: 1 }
});

/**
 * Recorded answers only: the choice, and whether it cleared our own bar. The service's scores are never kept
 * (this repository is public), so a sure answer is played back as 1 and an unsure one as 0.5, below every bar
 * in packages/decisions/src/theta.ts. SpendWrit only compares with the bar, so it decides the same. The model
 * is part of the hashed question. A question without an answer gets none, and the runner reports it.
 */
export const recorded = (recordings) => async (body, hash, seen) => {
  const found = recordings[hash];
  seen.push({ kind: kindOf(body), hash, answered: found !== undefined });
  return found ? { status: 200, json: reply(body, found.answers) } : { status: 503, json: {} };
};

/** For trying the runner out: harmless made-up answers. Never used for a published result. */
export const madeUp = async (body, hash, seen) => {
  const asked = JSON.parse(body);
  const kind = kindOf(body);
  seen.push({ kind, hash, answered: true });
  const choose = { J1: "general_supplies", J2: "different_need", J3: "match", J5: "clean" }[kind];
  return { status: 200, json: { model: asked.model, answers: Object.fromEntries(Object.keys(asked.questions).map((q) => [q, { choice: choose, probabilities: { [choose]: 0.95 } }])), usage: { input_tokens: 1 } } };
};

/**
 * The real service, for the recording run only (services/authority/live). Keeps the choices in `kept`; `bar` is
 * our threshold per kind. A question that got no answer goes into `failed` and is not asked, or paid for, again.
 */
export const live = (send, key, kept, bar, failed, asking = new Map()) => async (body, hash, seen) => {
  const kind = kindOf(body);
  const ask = async () => {
    try {
      const res = await send("https://api.typesafe.ai/v1/systemone", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body, redirect: "manual" });
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      const { model, answers } = await res.json();
      if (model !== JSON.parse(body).model) throw new Error("another version answered");
      for (const { choice, probabilities } of Object.values(answers)) if (!(probabilities?.[choice] >= 0 && probabilities[choice] <= 1)) throw new Error("unusable answer");
      kept[hash] = { kind, answers: Object.fromEntries(Object.entries(answers).map(([q, { choice, probabilities }]) => [q, { choice, sure: probabilities[choice] >= bar(kind) }])) };
    } catch (error) {
      failed.set(hash, `${kind}: ${error.message}`);
    }
  };
  // Three suppliers with the same item ask the same question at the same time: that is one call.
  if (!kept[hash] && !failed.has(hash)) {
    if (!asking.has(hash)) asking.set(hash, ask());
    await asking.get(hash);
  }
  seen.push({ kind, hash, answered: hash in kept });
  return kept[hash] ? { status: 200, json: reply(body, kept[hash].answers) } : { status: 503, json: {} };
};
