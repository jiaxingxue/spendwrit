# Submission notes (draft, for WS12)

There was no README or Devpost draft from WS12 on main when this was written, so these notes start one. WS12: fold them into `submission/` and the Devpost text (design section 10). Every sentence here must stay true of the deployed site.

## Simulated card network

SpendWrit pays suppliers with single-use cards, each bound to one approved mandate. Our Stripe Issuing sandbox can't be funded, so the demo runs on a **Simulated card network**. We label it that way in the UI, on receipts and here.

- **What is simulated:** the card network only. Cards are synthetic records with the same spending controls a Stripe Issuing card would get (capped at the mandate amount, merchant category and country locked, single use). No Stripe call is made, and no real card or money exists.
- **What is real:** every mandate and webhook check. Each authorization is a Stripe-shaped `issuing_authorization.request` event, signed the way Stripe signs webhooks (HMAC-SHA256 `Stripe-Signature`) with the simulated network's own secret. It goes to the same authority webhook a Stripe authorization reaches, and that webhook checks the signature, mandate, amount, currency, merchant, single-use nonce and kill switch, declines by default and enforces the 2-second deadline. An over-mandate charge, a replayed nonce, a timeout and an engaged kill switch are all declined, exactly as they would be with Stripe.
- **How it is chosen:** each deployment sets the network explicitly (`CARD_NETWORK_MODE`). SpendWrit never switches to the simulated network by itself when Stripe fails.
- **Receipts** record `card_network: "simulated"` and the label "Simulated card network" in the signed record, so the Verifier shows it too.

All data is synthetic: Juniper Bakery Co., its suppliers, cards and amounts are fictional.
