import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import type { HTTPTransportContext } from "@x402/core/http";
import { ALEO_NETWORK } from "x402-aleo";
import { ExactAleoFacilitatorScheme, ExactAleoServerScheme, localFacilitatorClient, SellerStore } from "x402-aleo/seller";
import { config } from "./config.js";
import { Webhook } from "./webhook.js";

// Sells credits for private USDCx on behalf of a main app written in any language. The main app
// authenticates callers, forwards their top-up requests here with the account to credit, and gets a
// signed webhook for each payment that settles. It owns the balances; this service never spends them.

const store = new SellerStore(config.dbFile);
export const webhook = new Webhook(store, config.webhookUrl, config.webhookSecret);
export const facilitator = new ExactAleoFacilitatorScheme({
  privateKey: config.facilitatorKey,
  sellerViewKey: config.sellerViewKey,
  feeAuthorizationUrl: `${config.publicUrl}/fee-authorization`,
  minAmount: config.packages.map((p) => BigInt(Math.round(Number(p.usd) * 1e6))).reduce((a, b) => (a < b ? a : b)),
  store,
  dryRun: config.dryRun,
});

const packageAt = (path: string) => config.packages.find((p) => path === `/topup/${p.name}`);

const resourceServer = new x402ResourceServer(localFacilitatorClient(facilitator))
  .register(ALEO_NETWORK, new ExactAleoServerScheme())
  // Record whose payment this is before broadcasting it. If that fails, don't take the money.
  .onBeforeSettle(async ({ transportContext, paymentPayload }) => {
    const { adapter, path } = (transportContext as HTTPTransportContext).request;
    const request = randomUUID();
    try {
      const { id } = JSON.parse(paymentPayload.payload.transaction as string); // verified, so the id is genuine
      store.holdTopUp(request, { account: adapter.getHeader("x-account-id")!, credits: packageAt(path)!.credits, deliverable: true });
      if (store.bindTopUp(request, id)) return;
      return { abort: true, reason: "invalid_aleo_payment", message: "this payment was already used" };
    } catch (error) {
      console.error("couldn't record a payment, so it wasn't settled:", error);
      return { abort: true, reason: "settlement_failed", message: "couldn't record the payment" };
    } finally {
      store.cancelTopUp(request);
    }
  })
  .onAfterSettle(async ({ result }) => webhook.deliverOne(result.transaction));

const digest = (value: string) => createHash("sha256").update(value).digest();
const expectedToken = digest(config.serviceToken);

const app = express();

app.get("/healthz", (_req, res) => void res.json({ ok: true }));

// Everything else must come through the main app.
app.use((req, res, next) => {
  if (timingSafeEqual(digest(req.get("x-service-token") ?? ""), expectedToken)) return next();
  res.status(401).json({ error: "missing or wrong X-Service-Token" });
});

app.get("/topup", (_req, res) => {
  res.json({ currency: "USDCx", packages: config.packages.map((p) => ({ ...p, url: `${config.publicUrl}/topup/${p.name}` })) });
});

// Buyers call this between signing and proving, to get their payment's network fee sponsored.
app.post("/fee-authorization", express.json({ limit: "1mb" }), async (req, res) => {
  try {
    res.json({ feeAuthorization: await facilitator.authorizeFee(req.body) });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

// Exact paths only: the x402 middleware is more lenient than Express about slashes and case.
app.use((req, res, next) => {
  if (req.method !== "POST" || !packageAt(req.path)) return void res.status(404).json({ error: "no such package" });
  if (!req.get("x-account-id")) return void res.status(400).json({ error: "X-Account-Id is missing" });
  next();
});

app.use(
  paymentMiddleware(
    Object.fromEntries(
      config.packages.map((p) => [
        `POST /topup/${p.name}`,
        {
          accepts: { scheme: "exact", price: `$${p.usd}`, network: ALEO_NETWORK, payTo: config.payTo },
          resource: `${config.publicUrl}/topup/${p.name}`,
          description: `${p.credits} credits`,
          mimeType: "application/json",
        },
      ]),
    ),
    resourceServer,
  ),
);

// Only reached with a verified payment, and only sent once it has settled.
app.post("/topup/:name", (req, res) => void res.json({ purchased: packageAt(req.path)!.credits }));

// A payment is a ~16 KB header, and buyers go quiet for a minute or two while proving.
export const server = http.createServer({ maxHeaderSize: 64 * 1024 }, app);
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
if (!config.dryRun) facilitator.startReconciling(); // settles payments that confirm late
webhook.start();
server.listen(config.port, () => {
  console.log(`Aleo top-ups on port ${config.port}, for ${config.publicUrl}${config.dryRun ? " (DRY RUN: nothing is broadcast)" : ""}`);
  console.log(`  ${config.packages.map((p) => `${p.name}: $${p.usd} for ${p.credits} credits`).join(", ")}`);
  console.log(`  paid to ${config.payTo}, fees paid by ${facilitator.address}`);
});
