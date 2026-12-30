# spendwrit
Agentic purchasing desk for small businesses, with approvals, spend mandates and receipts. Open Agentic Web Challenge entry.

## Simulated card network

SpendWrit's Stripe Issuing sandbox can't be funded: Stripe needs a live (activated) account before it will fund one, and SpendWrit runs on sandboxes only. So SpendWrit has a second card network, the **Simulated card network**, and the records it produces are labelled "Simulated card network".

**Which deployment uses which:** production and PR previews both run on the Simulated card network. Production sets it explicitly (`CARD_NETWORK_MODE = "simulated"` in both Workers' `wrangler.toml`), by the owner's choice for the submission; nothing switches it automatically. The Stripe Issuing code and the production Stripe secrets stay in place, unused, so switching back is a one-line change in each `wrangler.toml`.

On the Simulated card network no Stripe call is made and no card exists anywhere else: cards are synthetic records holding the spending controls a Stripe Issuing card would get. Before the webhook runs, the network declines a charge outside the card's merchant category or country, as Stripe would. Each authorization is a Stripe-shaped event that the sim-acquirer signs the way Stripe does. It goes to the same authority webhook, which runs every mandate and webhook check unchanged: signature, mandate, amount, currency, merchant, single-use nonce, kill switch, decline by default and the 2-second deadline. Today the label appears in the authority's records and responses: receipts carry `card_network: "simulated"` with `card_network_label: "Simulated card network"`, webhook decision records carry `card_network: "simulated"`, the sim-acquirer's answers carry both fields, and authority responses carry the `SpendWrit-Card-Network` and `SpendWrit-Card-Network-Label` headers. The Buyer Desk and the Verifier show the label too.

Each deployment picks the network explicitly with `CARD_NETWORK_MODE` (`"stripe"` or `"simulated"`). There is no default, and SpendWrit never switches to the simulated network by itself when Stripe fails. See `services/authority/README.md`. All data is synthetic, and no real money moves.

## Not built

- **Checkout by ACP 2026-04-17.** Suppliers take payment by UCP 2026-08-25 only. For the other, only type definitions exist.
- **Automatic reorders.** Every purchase is started by a person. The mandate library can write and check a standing permission (an open mandate), but no site or service issues or uses one.
- **Owner settings page.** Limits and rules are set in the code, and the owner can't change them on the site.

The evaluation lists what else its scenarios need that isn't built: see `eval/README.md`.
