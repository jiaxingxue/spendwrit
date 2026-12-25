# Submission notes (draft, for WS12)

There was no README or Devpost draft from WS12 on main when this was written, so these notes start one. WS12: fold them into `submission/` and the Devpost text (design section 10). Every sentence here must stay true of the deployed site.

## Simulated card network

SpendWrit pays suppliers with single-use cards, each bound to one approved mandate. Our Stripe Issuing sandbox can't be funded: Stripe needs a live (activated) account before it will fund one, and we use sandboxes only. So SpendWrit can also run on a **Simulated card network**. We label it that way in the UI, on receipts and here.

- **Which deployment uses which:** the production demo and PR previews both run on the **Simulated card network** (`CARD_NETWORK_MODE = "simulated"`, set explicitly in both Workers' production config for the submission). Every card and authorization in the production demo is simulated and labelled "Simulated card network". The Stripe Issuing integration is still in the code, unused while production is simulated.
- **What is simulated:** the card network only. Cards are synthetic records holding the spending controls a Stripe Issuing card would get. The network itself enforces the merchant category and country locks before the webhook runs, as Stripe does: a charge from another category or country is declined without reaching the webhook. The amount cap and single use are enforced by the webhook (exact mandate amount, single-use nonce). No Stripe call is made, and no real card or money exists.
- **What is real:** every mandate and webhook check. Each authorization is a Stripe-shaped `issuing_authorization.request` event, signed the way Stripe signs webhooks (HMAC-SHA256 `Stripe-Signature`) with the simulated network's own secret. It goes to the same authority webhook a Stripe authorization reaches, and that webhook checks the signature, mandate, amount, currency, merchant, single-use nonce and kill switch, declines by default and enforces the 2-second deadline. An over-mandate charge, a replayed nonce, a timeout and an engaged kill switch are all declined by the same webhook code that Stripe's authorizations reach.
- **How it is chosen:** each deployment sets the network explicitly (`CARD_NETWORK_MODE`). SpendWrit never switches to the simulated network by itself when Stripe fails.
- **Receipts** record `card_network: "simulated"` and the label "Simulated card network" in the signed record, so the Verifier shows it too.

All data is synthetic: Juniper Bakery Co., its suppliers, cards and amounts are fictional.
