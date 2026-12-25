import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Account, AleoNetworkClient } from "@provablehq/sdk/mainnet.js";
import { ExactAleoFacilitatorScheme } from "x402-aleo/seller";

// Runs the real service against a stand-in main app. Only transaction checks and the Aleo network
// are faked: a payment's transaction holds nothing but its id.
const TOKEN = "service-token-0123456789-0123456789";
const SECRET = "webhook-secret-0123456789-0123456789";
type Received = { signature: string; body: string };
let url: string;
let service: typeof import("../src/server.js");
let sign: typeof import("../src/webhook.js").sign;
let received: Received[];
let appStatus: number;
let confirms: boolean;
let statuses: Record<string, string>;

const app = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  received.push({ signature: String(req.headers["x-topup-signature"]), body });
  res.writeHead(appStatus).end();
});
const listening = (s: http.Server) => new Promise<number>((resolve) => {
  const done = () => resolve((s.address() as AddressInfo).port);
  s.listening ? done() : s.once("listening", done);
});

before(async () => {
  const seller = new Account();
  delete process.env.ALEO_SETTLE;
  Object.assign(process.env, {
    PORT: "0",
    DB_FILE: join(mkdtempSync(join(tmpdir(), "topup-test-")), "topup.db"),
    PUBLIC_URL: "https://api.example.com/v1/aleo/",
    SERVICE_TOKEN: TOKEN,
    WEBHOOK_SECRET: SECRET,
    WEBHOOK_URL: `http://localhost:${await listening(app.listen(0))}/hook`,
    TOPUPS: "starter=1:100,pro=10.50:1200",
    ALEO_SELLER_ADDRESS: seller.address().to_string(),
    ALEO_SELLER_VIEW_KEY: seller.viewKey().to_string(),
    ALEO_FACILITATOR_PRIVATE_KEY: new Account().privateKey().to_string(),
  });
  Object.assign(ExactAleoFacilitatorScheme.prototype, {
    check: async (payment: { payload: { transaction: string } }) => {
      const { id } = JSON.parse(payment.payload.transaction);
      return { id: () => id };
    },
  });
  Object.assign(AleoNetworkClient.prototype, {
    submitTransaction: async () => {},
    waitForTransactionConfirmation: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (!confirms) throw new Error("timed out");
    },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!target.startsWith("https://")) return realFetch(input, init);
    const status = statuses[target.split("/transaction/confirmed/")[1]];
    return status ? Response.json({ status }) : new Response("", { status: 404 });
  };
  statuses = {};
  received = [];
  ({ sign } = await import("../src/webhook.js"));
  service = await import("../src/server.js");
  url = `http://localhost:${await listening(service.server)}`;
});

beforeEach(async () => {
  appStatus = 200;
  await service.webhook.deliverAll();
  received = [];
  confirms = true;
});

after(() => {
  for (const s of [service.server, app]) {
    s.close();
    s.closeAllConnections();
  }
});

const call = (path: string, headers: Record<string, string> = {}, method = "POST") =>
  fetch(url + path, { method, headers: { "x-service-token": TOKEN, "x-account-id": "acct_1", ...headers } });

async function offer(name: string) {
  const response = await call(`/topup/${name}`);
  assert.equal(response.status, 402);
  return JSON.parse(Buffer.from(response.headers.get("payment-required")!, "base64").toString());
}

async function pay(name: string, id: string, account = "acct_1") {
  const { accepts } = await offer(name);
  const payment = { x402Version: 2, accepted: accepts[0], payload: { transaction: JSON.stringify({ id }) } };
  return call(`/topup/${name}`, { "x-account-id": account, "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") });
}

const bodies = () => received.map((r) => JSON.parse(r.body));

test("only the main app can call it, and only for an account", async () => {
  assert.equal((await call("/topup/starter", { "x-service-token": "" })).status, 401);
  assert.equal((await call("/fee-authorization", { "x-service-token": "wrong" })).status, 401);
  assert.equal((await call("/topup/starter", { "x-account-id": "" })).status, 400);
  assert.equal((await call("/topup/nope")).status, 404);
  for (const path of ["/topup/STARTER", "/topup/starter/", "/topup//starter"]) assert.equal((await call(path)).status, 404, path);
});

test("each package has its own price, and points buyers at the public address", async () => {
  const [starter, pro] = [await offer("starter"), await offer("pro")];
  assert.equal(starter.accepts[0].amount, "1000000");
  assert.equal(pro.accepts[0].amount, "10500000");
  assert.equal(pro.accepts[0].extra.feeAuthorizationUrl, "https://api.example.com/v1/aleo/fee-authorization");
  assert.equal(pro.resource.url, "https://api.example.com/v1/aleo/topup/pro");
});

test("the main app hears about a payment, signed, before the buyer is answered", async () => {
  const response = await pay("pro", "tx-pro", "acct_7");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { purchased: 1200 });
  assert.deepEqual(bodies(), [{ type: "topup.settled", id: "tx-pro", account: "acct_7", credits: 1200 }]);
  const { signature, body } = received[0];
  assert.equal(signature, sign(SECRET, Number(signature.match(/t=(\d+)/)![1]), body));
  await service.webhook.deliverAll();
  assert.equal(received.length, 1);
});

test("one payment sent many times at once is reported once", async () => {
  const responses = await Promise.all([1, 2, 3, 4].map((n) => pay("starter", "tx-raced", `acct_${n}`)));
  assert.equal(responses.filter((r) => r.status === 200).length, 1);
  assert.equal(received.length, 1);
});

test("it keeps reporting until the main app accepts", async () => {
  appStatus = 500;
  assert.equal((await pay("starter", "tx-down")).status, 200);
  await service.webhook.deliverAll();
  appStatus = 200;
  await service.webhook.deliverAll();
  await service.webhook.deliverAll();
  assert.deepEqual(bodies().map((b) => b.id), ["tx-down", "tx-down", "tx-down"]);
});

test("a payment that confirms late is reported to whoever made it", async () => {
  confirms = false;
  assert.equal((await pay("starter", "tx-late", "acct_1")).status, 402);
  confirms = true;
  assert.equal((await pay("starter", "tx-late", "acct_thief")).status, 402);
  assert.equal(received.length, 0);
  statuses["tx-late"] = "accepted";
  await service.facilitator.reconcile();
  await service.webhook.deliverAll();
  assert.deepEqual(bodies().map((b) => [b.id, b.account, b.credits]), [["tx-late", "acct_1", 100]]);
});

test("the signature matches the Go receiver's test vector", () => {
  assert.equal(
    sign("test-secret", 1766700000, '{"type":"topup.settled","id":"at1x","account":"acct_1","credits":100}'),
    "t=1766700000,v1=1b3c425e7618e55a886ef4fcb5065ee9c51ad8c402f6b25f8c612141537cd63a",
  );
});
