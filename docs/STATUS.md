# SpendWrit build status

*Updated Wed 30 Dec 2026, evening (PT). Open steps for Chris: the pinned [Needs Chris](https://github.com/jiaxingxue/spendwrit/issues/4) issue. Older versions of this page are in its git history.*

## Live now
The live site runs `fc77070` (production deploy #37, 30 Dec, 7:04 PM PT). On it, all with synthetic data and no real money:
- **A full purchase:** request, signed quotes from three suppliers, award, approval, signed mandate, single-use card on the simulated card network, checkout, and signed receipts that the Verifier checks.
- **Approvals** in the page's inbox or in Slack. Purchases up to $500 within policy need none.
- **Checks by an outside AI decision service**, on in production. They can only make a decision stricter.
- **QuickBooks sandbox:** a paid purchase is entered as a purchase order and a linked bill, with the signed receipt attached.
- **The buyer page's new look** and the row of agents under the chat.

New with the deploy of 30 Dec:
- The receiver confirms that the goods arrived (#83).
- Two supplier tests in the guided demo: a $1.00 overcharge that is declined, and a suspicious supplier note (#85).
- Gift cards and other cash-like items always go to the owner (#87).
- Each supplier's signed identity file is checked before its quote is accepted (#89).
- The owner approves large purchases with a passkey (#90).
- Suppliers are compared with the US Treasury's sanctions list (#91, #96).
- A purchase is held when its supplier's payout details change, with a third supplier test for it in the guided demo (#94).
- Clearer wording and a time limit for Reset demo (#95).
- The evaluation results page (#100, #101).

**First sanctions list:** loaded on 30 Dec between 7:09 and 7:13 PM PT, in about 4 minutes with no failed attempt. The list is dated 18 December 2026 and has 19,635 entries and 20,245 other names. `GET /api/sanctions-list` shows its age.

**Checked on the live site:** all of Chris's checks of 30 Dec on `fc77070` passed (next section). Earlier checks that weren't part of that round: 2 chairs ($498.00, no approval) on `0434156`, and a reworded split purchase, which was blocked, on `23553de`.

## Hand checks by Chris
- **30 Dec, the live site at `fc77070`: all passed.**
  - 20 chairs: approved in Slack, paid, and entered in QuickBooks.
  - Goods received: confirmed.
  - The Verifier: the receipts, and the test that changes one cent.
  - The $1.00 overcharge: declined.
  - The suspicious supplier note: set aside.
  - Changed payout details: released with the owner's passkey. Approving a purchase over $5,000 with it is recorded only on the preview (below).
  - A gift card: denied by the owner.
  - The evaluation page.
  - Only display problems were found, on the Buyer Desk and in the Verifier. Their fixes are planned for the deploy of 2 Jan.
- **28 Dec, Otari test of Supplier B's own chat: passed on the live site**, with Chris's own key and `alibaba/qwen3.8-flash`. It named only the ProSeat 9 (B-SEAT-PRO-9), $262.00 list price, 5-year warranty, with no error.
- **28 Dec, owner's passkey (PR 90): passed on the preview**, on Chris's Windows PC (Edge, Windows Hello) and iPhone (Apple's Passwords app). The $5,976.00 purchase was paid and verified on both. On the PC all 14 receipts passed, "with a passkey", and cancelling said that nothing was approved. On the iPhone, Passwords first had to be turned on under AutoFill From in Settings.

## Evaluation
- **30 Dec, 30 scenarios at 72d7780, in our harness:** 25 ran, five times each. 10 matched exactly, 13 did not, 4 not built, 3 not run. No wrong payment in the 23 with a result; 6 of them made a payment. Every result and reason: `sites/buyer/public/evaluation.html` (live at <https://spendwrit-buyer.pages.dev/evaluation.html>).

## Not built
- **Owner settings page.** Left out by Chris's decision of 29 Dec. Limits and rules are set in the code, and the owner can't change them on the site.
- **A kill switch button.** The switch works through the API only.
- **Checkout by ACP 2026-04-17**, **automatic reorders**, **solo-owner approval**, and **confirming a higher price after approval**.

The README and the evaluation page say more about most of these.

## Next
- **By Fri 1 Jan, 11 PM PT:** merge the display fixes from Chris's live checks. They must change no purchase rule, check, receipt or chain.
- **Sat 2 Jan:** a second deploy with those fixes, after its own Treasury check and once Chris approves it.
- **Sun 3 Jan:** code freeze and tag `v1.0-rc1`. After it, the sealed hold-out labels are revealed (`eval/holdout/PLAN.md`).
- **Mon 4 Jan:** Chris tests an own model key in Chrome and Safari.
- **Still open:** Chris confirms the data-use terms of the outside AI decision service.
- **Sat 9 Jan, 5 PM PT:** submission.

## Risks
- If the sanctions list can't be refreshed and is more than 47 hours old, purchases still work, but each one needs the owner.
- During a deploy, quotes are refused until the supplier sites are updated too, so no purchase should be made until the run has finished.
- A visitor's key reaching any SpendWrit server would disqualify the entry. There is no such route, and the key-leak browser test guards it.
- A visitor's own key has been tried with OpenRouter (26 Dec, on a preview) and Otari (28 Dec, live). No browser test with OpenAI or Anthropic is recorded; Anthropic's preflight passed.

## Money used
Not tracked here. Chris's provider accounts show the current figures. The agreed caps are $40 for the language models and $20 for the outside AI decision service. Chris says that account is prepaid with about $5 and auto top-up is off, so it can't reach $20 (30 Dec).
