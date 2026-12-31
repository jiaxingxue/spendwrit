// The Verifier page's "Verify a receipt chain" section (index.html #verify). The controls are drawn
// here because nothing on this section works without this script. Every value from a receipt is set
// as text, never as HTML. The request ID travels in the URL fragment, which no server is sent:
// whoever holds it can read the receipts of that sandbox run up to that purchase.
import type { ChainExport, Receipt } from "@spendwrit/contracts";
import type { ChainVerification, CheckResult } from "@spendwrit/receipts";
import { NO_APPROVAL, REQUEST_ID, approvalResult, check, evidence, noApproval, pinsFor, stoppedAtCheckout, tampered, verifyPurchase, type Pins, type PinnedKeys, type Verdict } from "./check";

type Child = Node | string | null;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children.filter((c): c is Node | string => c !== null));
  return node;
}

const RECEIPT_CHECK: Record<string, string> = {
  shape: "Well formed",
  hash: "Hash recomputed from the receipt's contents",
  signature: "Signature by the buyer's receipt key",
  prev_link: "Linked to the receipt before it",
  seq: "In sequence, none missing",
  chain_id: "Belongs to this chain",
  approved_action_digest: "Names the exact purchase allowed",
  approver_signature: "Signature by the approval key",
  sanctions_list: "Supplier cleared only on a fresh sanctions list",
};
const EXPORT_CHECK: Record<string, string> = {
  shape: "Well formed", format: "Format", format_version: "Format version", contract_version: "Contract version", synthetic: "Marked as synthetic data",
  issuer: "Issued by the buyer this Verifier trusts", jwks_uri: "Names that buyer's public keys", chain_id: "One chain throughout", from_seq: "Starts at the first receipt",
  length: "Stated length", head_hash: "Ends at the stated last hash", exported_at: "Export time", checkpoints: "Checkpoints", tsa_checkpoint: "Timestamp authority", external_records: "External records", trusted_point: "Known earlier point",
};
const WORD: Record<Exclude<CheckResult, "skipped">, string> = { pass: "Pass", fail: "Fail" };

function money(amount: Receipt["amount"]): string {
  if (!amount) return "";
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: amount.currency });
  return format.format(amount.amount_minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

/** The sanctions list a supplier's name was compared with, or null when the receipt carries none. */
function sanctions(list: Receipt["sanctions_list"]): string | null {
  if (!list) return null;
  if (!list.checked_at) return "No sanctions list was available.";
  return `US Treasury sanctions list${list.list_date ? ` of ${list.list_date}` : ""}, last checked with the Treasury ${when(list.checked_at)}${list.status === "current" ? "" : ", too old to clear a name"}${list.entries?.length ? `. Close or equal to entry ${list.entries.join(", ")}` : ""}.`;
}

/** A receipt's time in the visitor's own time zone: "30 January 2027, 5:00:12 PM". Anything else as it is. */
function when(timestamp: string): string {
  const at = new Date(timestamp);
  if (Number.isNaN(at.getTime())) return timestamp;
  return `${at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}, ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" })}`;
}

function checkList(checks: { check: string; result: CheckResult; detail?: string }[], names: Record<string, string>, skipped = "Not needed"): HTMLElement {
  return el("ul", { class: "verify-checks" }, ...checks.map((c) =>
    el("li", { "data-check": c.check, "data-result": c.result }, el("span", { class: "verify-result" }, c.result === "skipped" ? skipped : WORD[c.result]), ` ${names[c.check] ?? c.check}`, c.result === "fail" && c.detail ? el("span", { class: "verify-detail" }, c.detail) : null)));
}

function receiptItem(receipt: Receipt | undefined, index: number, report: ChainVerification): HTMLElement {
  const checks = report.receipt_checks.filter((c) => c.index === index);
  const bad = checks.some((c) => c.result === "fail");
  const decided = bad ? null : approvalResult(receipt);
  const stopped = !bad && stoppedAtCheckout(receipt);
  const item = el("details", { "data-testid": "verify-receipt", "data-result": bad ? "fail" : "pass" },
    el("summary", {}, el("span", { class: "verify-result" }, bad ? "Fail" : "Pass"), ` ${checks[0]?.seq ?? index} · ${stopped ? "purchase stopped at checkout" : String(receipt?.event ?? "unreadable").replaceAll("_", " ")}${decided ? `: ${decided}` : ""}`,
      receipt?.amount && !bad ? ` · ${money(receipt.amount)}` : null,
      !bad && noApproval(receipt) ? ` · ${NO_APPROVAL}` : null),
    el("p", { class: "note" }, `${receipt?.receipt_id ?? "no ID"} · ${receipt?.recorded_at ? when(String(receipt.recorded_at)) : "no time"} · signed with ${receipt?.signature?.kid ?? "no key"}`, receipt?.card_network_label ? ` · ${receipt.card_network_label}` : null),
    stopped ? el("p", { class: "note", "data-testid": "verify-stopped" }, "The purchase ended here. The signed receipt records this as checkout_signed with a failed check.") : null,
    !bad && receipt?.sanctions_list ? el("p", { class: "note", "data-testid": "verify-sanctions" }, sanctions(receipt.sanctions_list)) : null,
    checkList(checks, RECEIPT_CHECK));
  item.open = bad;
  return item;
}

/**
 * Every receipt of the chain, each with its own number: those of the purchase asked about first, the
 * others folded. A chain that fails, or doesn't hold that purchase, is listed in its own order.
 */
function receiptList(receipts: Receipt[], verdict: Verdict): HTMLElement[] {
  const items = receipts.map((r, i) => ({ own: verdict.own.includes(r), node: receiptItem(r, i, verdict.report) }));
  const others = items.filter((x) => !x.own).map((x) => x.node);
  if (verdict.own.length === 0 || others.length === 0) return items.map((x) => x.node);
  const start = receipts.indexOf(verdict.own[0]!);
  const later = receipts.some((r, i) => i > start && r.event === "requisition_created" && !verdict.own.includes(r));
  const when = !later ? "Earlier" : items.slice(0, start).some((x) => !x.own) ? "Earlier and later" : "Later";
  return [...items.filter((x) => x.own).map((x) => x.node),
    el("details", { class: "verify-earlier", "data-testid": "verify-earlier" }, el("summary", {}, `${when} purchases in this demo run (${others.length} receipt${others.length === 1 ? "" : "s"})`),
      el("p", { class: "note" }, "These were checked too: each receipt is linked to the one before it."), ...others)];
}

function brokenAt(report: ChainVerification): string {
  const at = report.first_break;
  if (!at) return "";
  const where = at.scope === "receipt" ? `receipt ${at.seq ?? at.index} (${at.receipt_id ?? "no ID"})` : "the export's own details";
  return `First break: ${where}. ${at.detail}.`;
}

function results(verdict: Verdict, chain: ChainExport, pins: Pins, keys: PinnedKeys): HTMLElement {
  const { report, purchase } = verdict;
  const count = `${report.length} receipt${report.length === 1 ? "" : "s"}`;
  const headline = verdict.ok ? `Verified: every check that ran passed on ${count}.`
    : verdict.passkey === false ? "Not verified: these receipts are genuine, but this purchase needed the owner's passkey and its approval has none."
    : verdict.payout === false ? "Not verified: these receipts are genuine, but the supplier's payout details changed and no owner confirmed the ones that were used."
    : report.valid ? "Not verified: these receipts are genuine, but none of them records the request you asked about."
    : `Not verified: this chain fails its checks (${report.diagnosis}).`;
  return el("div", {},
    el("p", { class: "verify-verdict", "data-testid": "verify-verdict", "data-result": verdict.ok ? "pass" : "fail" }, el("strong", {}, headline), report.valid ? null : ` ${brokenAt(report)}`),
    purchase ? el("p", { class: "verify-outcome", "data-testid": "verify-outcome", "data-outcome": purchase.outcome }, el("strong", {}, "What the receipts record: "), purchase.text, ...purchase.networks.map((n) => el("span", { class: "tag" }, n))) : null,
    verdict.passkey ? el("p", { "data-testid": "verify-passkey" }, "This purchase needed the owner's passkey. The signed approval records that the buyer's server checked one. This page checks that record, not the device.") : null,
    verdict.payout ? el("p", { "data-testid": "verify-payout" }, "The supplier's payout details changed. The signed approval records that the owner confirmed the new ones after checking with the supplier another way. This page checks that record, not the check itself.") : null,
    purchase?.test ? el("p", { "data-testid": "verify-test" }, el("strong", {}, purchase.test)) : null,
    el("h3", {}, "The export"),
    checkList(report.export_checks, EXPORT_CHECK, "Not checked"),
    el("h3", {}, "Each receipt"),
    ...receiptList(Array.isArray(chain.receipts) ? chain.receipts : [], verdict),
    el("details", {}, el("summary", {}, "Which keys were trusted"),
      el("p", {}, `Only keys published at ${pins.issuer}, for these purposes:`),
      el("ul", {}, el("li", {}, `Receipts: ${keys.receiptKids.join(", ")}`), el("li", {}, `Approvals: ${keys.approverKids.join(", ") || "none published"}`))));
}

function tamperDemo(original: Verdict, chain: ChainExport, request_id: string, pins: Pins, keys: PinnedKeys): HTMLElement | null {
  const edited = tampered(chain);
  if (!original.report.valid || !edited) return null;
  const output = el("div", { role: "status", "data-testid": "tamper-result" });
  const button = el("button", { type: "button", "data-testid": "tamper-run" }, "Change one amount and check again");
  button.addEventListener("click", async () => {
    button.disabled = true;
    const { report } = await check(edited.chain, request_id, pins, keys);
    output.replaceChildren(
      el("p", { class: "verify-verdict", "data-result": report.valid ? "pass" : "fail" },
        el("strong", {}, report.valid ? "The change was not detected." : "The change was detected."),
        ` The amount on receipt ${edited.receipt.seq} was raised by one cent, to ${money(edited.receipt.amount)}. ${brokenAt(report)}`),
      checkList(report.receipt_checks.filter((c) => c.receipt_id === edited.receipt.receipt_id), RECEIPT_CHECK));
    button.disabled = false;
  });
  return el("section", { class: "verify-tamper", "aria-labelledby": "tamper-heading" },
    el("h3", { id: "tamper-heading" }, "Try an edited receipt"),
    el("p", { class: "note" }, "This edits a copy in your browser only. The result above stays as it is."), button, output);
}

/** Saves one finished check as a file. It is made in this browser and sent nowhere. */
function downloadButton(request_id: string, x: { chain: unknown; keys: PinnedKeys; verdict: Verdict }, pins: Pins): HTMLElement {
  const file = JSON.stringify(evidence(request_id, new Date().toISOString(), x, pins), null, 2);
  const button = el("button", { type: "button", "data-testid": "verify-download" }, "Download evidence");
  button.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([file], { type: "application/json" }));
    el("a", { href: url, download: `spendwrit-evidence-${request_id}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });
  return el("div", { class: "verify-evidence" }, button, el("p", { class: "note" }, "Saves the signed receipts, the public keys used, the result and the time checked as one file on your device."));
}

/** Coming back to this tab sooner than this shows the same result again. */
const RECHECK_AFTER_MS = 2000;

export function mount(root: HTMLElement, origin = location.origin): void {
  const pins = pinsFor(origin);
  const input = el("input", { id: "verify-request-id", "data-testid": "verify-request-id", type: "text", autocomplete: "off", spellcheck: "false", placeholder: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60", "aria-describedby": "verify-hint" });
  const button = el("button", { type: "button", "data-testid": "verify-run" }, "Verify");
  const status = el("p", { role: "status", "data-testid": "verify-status" });
  const output = el("div", { "data-testid": "verify-output" });
  root.replaceChildren(
    el("label", { for: "verify-request-id" }, "Request ID that created the purchase"),
    el("div", { class: "verify-row" }, input, button),
    el("p", { id: "verify-hint", class: "note" }, "The Buyer Desk's purchase status links here with the ID filled in. Anyone who has this ID can read that purchase's receipts and the earlier ones of the same sandbox run."),
    status, output);

  let latest = 0;
  // What the last finished check found, for the re-check when the visitor comes back to this tab.
  let last: { request_id: string; paid: boolean; at: number } | null = null;
  const again = el("button", { type: "button", "data-testid": "verify-again", hidden: "" }, "Check again");
  const time = (): string => new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const say = (text: string): void => { status.textContent = `${text} Checked at ${time()}.`; again.hidden = false; };
  const run = async (): Promise<void> => {
    const mine = ++latest;
    last = null;
    again.hidden = true;
    const request_id = input.value.trim().toLowerCase();
    output.replaceChildren();
    if (!pins) { status.textContent = "This address is not a SpendWrit Verifier site, so it trusts no keys and can't verify anything."; return; }
    if (!REQUEST_ID.test(request_id)) { status.textContent = "Enter a request ID, for example 3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60."; return; }
    status.textContent = "Checking…";
    try {
      const { chain, keys, verdict } = await verifyPurchase(request_id, pins, (url, init) => fetch(url, init));
      if (mine !== latest) return;
      const demo = tamperDemo(verdict, chain as ChainExport, request_id, pins, keys);
      output.replaceChildren(results(verdict, (chain ?? {}) as ChainExport, pins, keys), downloadButton(request_id, { chain, keys, verdict }, pins), ...(demo ? [demo] : []));
      last = { request_id, paid: verdict.purchase?.outcome === "paid", at: Date.now() };
      say(verdict.ok ? "Finished: verified." : "Finished: not verified.");
    } catch (error) {
      if (mine === latest) say(error instanceof Error ? error.message : "The check could not be finished. Nothing was verified.");
    }
  };
  button.addEventListener("click", () => void run());
  again.addEventListener("click", () => void run());
  status.after(again);
  input.addEventListener("keydown", (event) => { if (event.key === "Enter") void run(); });
  const fromLink = (): void => {
    const id = new URLSearchParams(location.hash.slice(1)).get("request_id");
    if (id) { input.value = id; void run(); }
  };
  window.addEventListener("hashchange", fromLink);
  // The purchase may have moved on since this tab was last in view, or was kept by the browser's
  // back button. A paid result stays, so coming back never wipes a finished check.
  const comeBack = (): void => {
    if (!document.hidden && last && !last.paid && Date.now() - last.at > RECHECK_AFTER_MS && input.value.trim().toLowerCase() === last.request_id) void run();
  };
  document.addEventListener("visibilitychange", comeBack);
  window.addEventListener("pageshow", (event) => { if (event.persisted) fromLink(); });
  fromLink();
}

if (typeof document !== "undefined") {
  const root = document.querySelector<HTMLElement>("#verify");
  if (root) mount(root);
}
