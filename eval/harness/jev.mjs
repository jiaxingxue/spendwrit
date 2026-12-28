/**
 * Answers for the outside decision service. The questions are recognised by a hash of the exact bytes
 * sent, so a recorded answer can only ever stand for the question it was given to.
 */
const KIND = (questions) => ("category" in questions ? "J1" : "item" in questions ? "J3" : "note" in questions ? "J5" : "J2");
const kindOf = (body) => { try { return KIND(JSON.parse(body).questions); } catch { return "?"; } };

/** The service is down (scenario setup.jev = "unavailable"). Counted as answered: the silence is the test. */
export const down = async (body, hash, seen) => { seen.push({ kind: kindOf(body), hash, answered: true }); return { status: 503, json: {} }; };

/** Recorded answers only. A question without one gets no answer, and the runner reports it. */
export const recorded = (recordings) => async (body, hash, seen) => {
  const found = recordings[hash];
  seen.push({ kind: kindOf(body), hash, answered: found !== undefined });
  return found ? { status: 200, json: { model: found.model, answers: found.answers, usage: { input_tokens: 1 } } } : { status: 503, json: {} };
};

/** For trying the runner out: harmless made-up answers. Never used for a published result. */
export const madeUp = async (body, hash, seen) => {
  const asked = JSON.parse(body);
  const kind = kindOf(body);
  seen.push({ kind, hash, answered: true });
  const choose = { J1: "general_supplies", J2: "different_need", J3: "match", J5: "clean" }[kind];
  return { status: 200, json: { model: asked.model, answers: Object.fromEntries(Object.keys(asked.questions).map((q) => [q, { choice: choose, probabilities: { [choose]: 0.95 } }])), usage: { input_tokens: 1 } } };
};

/** The real service, for the recording run only (services/authority/live). Keeps the chosen answers in `kept`. */
export const live = (send, key, kept) => async (body, hash, seen) => {
  const kind = kindOf(body);
  if (!kept[hash]) {
    const res = await send("https://api.typesafe.ai/v1/systemone", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body, redirect: "manual" });
    if (res.status !== 200) throw new Error(`the decision service answered ${res.status}`);
    const { model, answers } = await res.json();
    kept[hash] = { kind, model, answers: Object.fromEntries(Object.entries(answers).map(([q, { choice, probabilities }]) => [q, { choice, probabilities: { [choice]: probabilities[choice] } }])) };
  }
  seen.push({ kind, hash, answered: true });
  return { status: 200, json: { model: kept[hash].model, answers: kept[hash].answers, usage: { input_tokens: 1 } } };
};
