# receipts benchmark: ES256 sign and verify CPU per receipt

Run on 21 Dec 2026 in a cloud dev container (shared vCPU) with `node packages/receipts/bench/run.mjs`. Nothing was deployed. The Worker numbers come from local workerd through Miniflare 5.20261216.0, the version wrangler 4.176.0 ships. Keys are generated at run time.

The workload (`bench/core.ts`) is the worst case: every receipt is the size of the judge-path `approval_decided` receipt, so verifying it means two ES256 verifies (the receipt and the approver signature) plus one JCS and one SHA-256.

## Results

| Operation | Node 22.23: CPU per op | workerd: in-Worker ms per op (median of 9 batches) |
|---|---|---|
| Seal one receipt (`sealReceipt`: JCS + SHA-256 + ES256 sign) | 0.24 ms | **0.07 ms** |
| Verify one receipt in a 50-receipt chain (keys already imported) | 0.46 ms | **0.21 ms** |
| Verify a 1-receipt chain with an empty key cache (2 key imports + 2 verifies) | 0.71 ms | **0.23 ms** |
| Verify the whole 50-receipt chain in one request | 22.8 ms | **≈ 10.3 ms** |

Keys are cached by RFC 7638 thumbprint, so each signature check adds one SHA-256 over the key. A re-run with that cache (same day) stayed within noise: workerd 0.214 ms per receipt in the 50-chain and 0.242 ms for the cold 1-receipt verify.

In Node, the CPU figure includes the libuv threads that WebCrypto runs on, so it reads higher than workerd. A single seal or a 1-receipt verify measured on its own in workerd rounds to 0 or 1 ms, because local workerd's clock only ticks in whole milliseconds.

## What this means for the 10 ms free-plan limit

- **Writing receipts is cheap.** Each step of the purchase flow appends one receipt, at about 0.07 ms of CPU in the Worker (under 1% of the 10 ms budget). The authority never needs to verify its own chain on the write path.
- **Verifying in a Worker is bounded by chain length.** At about 0.21 ms per approval-sized receipt, one request can verify about 40 worst-case receipts before it reaches 10 ms. Receipts without an approver signature need one ES256 verify instead of two, so they cost less (not measured separately). The 3-receipt judge path costs under 1 ms.
- **The Verifier site has no such limit.** It verifies in the visitor's browser (WebCrypto), not in a Worker.
- **MCP `verify_receipt` (WS8) runs in the authority Worker**, so it must not verify an ever-growing chain from the genesis on every call. Options, in order of preference:
  1. Verify the request's receipts from the latest verified checkpoint, using `expectGenesis: false` and `trustedPoints: [checkpoint]`. The authority records its own verified head as it appends.
  2. Cap the export with `maxReceipts` (default 5,000) and refuse longer exports with a clear error. Point the caller to the Verifier site for full-chain checks.
- `receiptsForRequest` returns everything from the genesis to the request's last receipt. That is fine for the demo chain (tens of receipts) but grows over time; WS8 should take option 1 before the chain passes about 40 receipts.

Deployed Workers freeze timers during a request, so these numbers can't be reproduced from inside a deployed Worker. As for policy-guard, read the real CPU time per request from Workers Logs after the first preview deploy.

## Reproduce

```
npm ci
node packages/receipts/bench/run.mjs   # prints JSON; build output goes to the OS temp directory
```
