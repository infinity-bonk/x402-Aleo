# x402-aleo

Private [x402](https://x402.org) payments for agent-to-agent APIs, in USDCx on Aleo mainnet. The payer, the payee and the amount are encrypted on-chain, though USDCx's issuer can read them.

> **Experimental and unaudited.** It moves real funds. Use small amounts, and don't run it in production as it is.

| Import | For |
| --- | --- |
| `x402-aleo/buyer` | Agents that pay: the x402 client scheme, signed requests, record helpers |
| `x402-aleo/seller` | APIs that get paid: the x402 server scheme, a facilitator that sponsors network fees, prepaid credits |
| `x402-aleo` | Shared: network and asset identifiers, Aleo API helpers |

It needs Node.js 20.6 or later, and it's an ES module. It plugs into the official x402 v2 SDK: buyers also install `@x402/fetch`, and sellers `@x402/express`.

```ts
import { ExactAleoClientScheme, identityFor, withAgentIdentity } from "x402-aleo/buyer";
import { ExactAleoFacilitatorScheme, ExactAleoServerScheme, SellerStore } from "x402-aleo/seller";
```

Apache-2.0. It depends on Provable's Aleo SDK (`@provablehq/sdk`), which is licensed separately under GPL-3.0.
