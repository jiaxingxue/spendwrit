# spendwrit
Agentic purchasing desk for small businesses, with approvals, spend mandates and receipts. Open Agentic Web Challenge entry.

## Simulated card network

SpendWrit's Stripe Issuing sandbox can't be funded, so SpendWrit has a second card network, the **Simulated card network**, and everything that runs on it is labelled "Simulated card network".

**Which deployment uses which:** PR previews run on the Simulated card network. Production runs on the Stripe Issuing sandbox (`CARD_NETWORK_MODE = "stripe"`) until the owner switches it; nothing switches it automatically.

On the Simulated card network no Stripe call is made and no card exists anywhere else: cards are synthetic records holding the spending controls a Stripe Issuing card would get. Before the webhook runs, the network declines a charge outside the card's merchant category or country, as Stripe would. Each authorization is a Stripe-shaped event that the sim-acquirer signs the way Stripe does. It goes to the same authority webhook, which runs every mandate and webhook check unchanged: signature, mandate, amount, currency, merchant, single-use nonce, kill switch, decline by default and the 2-second deadline. Receipts record `card_network: "simulated"` with the label.

Each deployment picks the network explicitly with `CARD_NETWORK_MODE` (`"stripe"` or `"simulated"`). There is no default, and SpendWrit never switches to the simulated network by itself when Stripe fails. See `services/authority/README.md`. All data is synthetic, and no real money moves.
