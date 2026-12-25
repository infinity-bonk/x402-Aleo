import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Account, AleoNetworkClient } from "@provablehq/sdk/mainnet.js";
import { withAgentIdentity } from "aleo-x402-buyer";
import { ExactAleoFacilitatorScheme, SellerStore } from "aleo-x402-seller";

// Runs the real server, x402 middleware included. Only the parts that need a proven transaction or
// the network are faked: a payment's transaction holds nothing but its id, and these tests decide
// whether it confirms.
const CREDITS = 10;
let url: string;
let server: import("node:http").Server;
let confirm: (id: string) => Promise<unknown>;
let broadcasts: string[];
let statuses: Record<string, string>; // what the Aleo API says about each transaction
let facilitator: ExactAleoFacilitatorScheme;
let store: SellerStore; // a second connection to the server's database

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "haiku-test-"))); // the server keeps .seller.db in its cwd
  const seller = new Account();
  delete process.env.SELLER_ADDRESS; // no Base option, which would call x402.org
  delete process.env.PUBLIC_URL;
  delete process.env.ALEO_SETTLE;
  Object.assign(process.env, {
    PORT: "0",
    CREDITS_PER_TOPUP: String(CREDITS),
    ALEO_SELLER_ADDRESS: seller.address().to_string(),
    ALEO_SELLER_VIEW_KEY: seller.viewKey().to_string(),
    ALEO_FACILITATOR_PRIVATE_KEY: new Account().privateKey().to_string(),
  });

  Object.assign(ExactAleoFacilitatorScheme.prototype, {
    check: async (payment: { payload: { transaction: string } }) => {
      await sleep(5);
      const { id } = JSON.parse(payment.payload.transaction);
      return { id: () => id };
    },
  });
  Object.assign(AleoNetworkClient.prototype, {
    submitTransaction: async (tx: { id(): string }) => void broadcasts.push(tx.id()),
    waitForTransactionConfirmation: (id: string) => confirm(id),
  });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!target.startsWith("https://")) return realFetch(input, init);
    const status = statuses[target.split("/transaction/confirmed/")[1]];
    return status ? Response.json({ status }) : new Response("not found", { status: 404 });
  };
  statuses = {};

  ({ server, aleoFacilitator: facilitator } = await import("../src/server.js"));
  store = new SellerStore(".seller.db");
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}/haiku`;
});

beforeEach(() => {
  broadcasts = [];
  statuses = {};
  confirm = () => sleep(100);
});

after(() => {
  server.close();
  server.closeAllConnections();
});

async function pay({ transaction, ...rest }: { transaction: string; n?: number }, identity: Account) {
  const offer = await fetch(url);
  const { accepts } = JSON.parse(Buffer.from(offer.headers.get("payment-required")!, "base64").toString());
  const payment = { x402Version: 2, accepted: accepts[0], payload: { transaction: JSON.stringify({ id: transaction }), ...rest } };
  const header = Buffer.from(JSON.stringify(payment)).toString("base64");
  return withAgentIdentity(fetch, identity)(url, { headers: { "payment-signature": header } });
}

function balance(identity: Account): number {
  return store.balance(identity.address().to_string());
}

const timeOut = async () => {
  throw new Error("timed out");
};

const succeeded = (responses: Response[]) => responses.filter((r) => r.status === 200).length;

test("a payment buys one block of credits", async () => {
  const agent = new Account();
  assert.equal((await pay({ transaction: "single" }, agent)).status, 200);
  assert.equal(balance(agent), CREDITS - 1);
});

test("one transaction in several simultaneous payloads is credited once", async () => {
  const agent = new Account();
  const responses = await Promise.all([1, 2, 3, 4, 5].map((n) => pay({ transaction: "raced", n }, agent)));
  assert.equal(balance(agent), CREDITS - 1);
  assert.equal(succeeded(responses), 1);
  assert.deepEqual(broadcasts, ["raced"]);
});

test("a duplicate of an identical payment doesn't take or cancel the first one's credits", async () => {
  const agents = [new Account(), new Account()];
  const responses = await Promise.all(agents.map((agent) => pay({ transaction: "duplicated" }, agent)));
  assert.equal(succeeded(responses), 1);
  // Whoever was told it succeeded holds the credits.
  assert.deepEqual(agents.map(balance), responses.map((r) => (r.status === 200 ? CREDITS - 1 : 0)));
});

test("a settled transaction can't be used again", async () => {
  const agent = new Account();
  assert.equal((await pay({ transaction: "reused" }, agent)).status, 200);
  const other = new Account();
  assert.equal((await pay({ transaction: "reused", n: 2 }, other)).status, 402);
  assert.equal(balance(other), 0);
});

test("a payment that fails to settle adds no credits and can be retried", async () => {
  const agent = new Account();
  confirm = timeOut;
  assert.equal((await pay({ transaction: "retried" }, agent)).status, 402);
  assert.equal(balance(agent), 0);
  confirm = () => sleep(10);
  assert.equal((await pay({ transaction: "retried" }, agent)).status, 200);
  assert.equal(balance(agent), CREDITS - 1);
});

test("a payment that confirms after the server gave up is credited once", async () => {
  const agent = new Account();
  confirm = timeOut;
  assert.equal((await pay({ transaction: "late" }, agent)).status, 402);
  await facilitator.reconcile();
  assert.equal(balance(agent), 0);

  statuses.late = "accepted";
  await facilitator.reconcile();
  await facilitator.reconcile();
  assert.equal(balance(agent), CREDITS - 1);
  assert.equal((await withAgentIdentity(fetch, agent)(url)).status, 200); // spends a credit
  assert.equal(balance(agent), CREDITS - 2);
});

test("a payment that confirms just as the wait times out succeeds", async () => {
  const agent = new Account();
  confirm = timeOut;
  statuses.close = "accepted";
  assert.equal((await pay({ transaction: "close" }, agent)).status, 200);
  assert.equal(balance(agent), CREDITS - 1);
});

test("a payment the network rejects is forgotten", async () => {
  const agent = new Account();
  confirm = timeOut;
  statuses.rejected = "rejected";
  assert.equal((await pay({ transaction: "rejected" }, agent)).status, 402);
  assert.equal(balance(agent), 0);
  assert.ok(!store.unsettledPayments().includes("rejected"));
});

test("another agent can't take an unconfirmed payment's credits", async () => {
  const [agent, thief] = [new Account(), new Account()];
  confirm = timeOut;
  await pay({ transaction: "contested" }, agent);
  confirm = () => sleep(10);
  assert.equal((await pay({ transaction: "contested" }, thief)).status, 402);
  statuses.contested = "accepted";
  await facilitator.reconcile();
  assert.deepEqual([agent, thief].map(balance), [CREDITS - 1, 0]);
});

test("a first-time bearer-token caller gets its credits", async () => {
  const offer = await fetch(url);
  const { accepts } = JSON.parse(Buffer.from(offer.headers.get("payment-required")!, "base64").toString());
  const payment = { x402Version: 2, accepted: accepts[0], payload: { transaction: JSON.stringify({ id: "bearer" }) } };
  const header = Buffer.from(JSON.stringify(payment)).toString("base64");
  const response = await fetch(url, { headers: { "payment-signature": header } });
  const { credits } = (await response.json()) as { credits: { token: string } };
  assert.equal(store.balance(credits.token), CREDITS - 1);
});
