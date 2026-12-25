import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Account, AleoNetworkClient } from "@provablehq/sdk/mainnet.js";
import { withAgentIdentity } from "aleo-x402-buyer";
import { ExactAleoFacilitatorScheme } from "aleo-x402-seller";

// Runs the real server, x402 middleware included. Only the parts that need a proven transaction or
// the network are faked: a payment's `transaction` is just its id, and these tests decide whether
// it confirms.
const CREDITS = 10;
let url: string;
let server: import("node:http").Server;
let confirm: (id: string) => Promise<unknown>;
let broadcasts: string[];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "haiku-test-"))); // the server keeps .credits.json in its cwd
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
      return { id: () => payment.payload.transaction };
    },
  });
  Object.assign(AleoNetworkClient.prototype, {
    submitTransaction: async (tx: { id(): string }) => void broadcasts.push(tx.id()),
    waitForTransactionConfirmation: (id: string) => confirm(id),
  });

  ({ server } = await import("../src/server.js"));
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}/haiku`;
});

beforeEach(() => {
  broadcasts = [];
  confirm = () => sleep(100);
});

after(() => {
  server.close();
  server.closeAllConnections();
});

async function pay(payload: Record<string, unknown>, identity: Account) {
  const offer = await fetch(url);
  const { accepts } = JSON.parse(Buffer.from(offer.headers.get("payment-required")!, "base64").toString());
  const payment = { x402Version: 2, accepted: accepts[0], payload };
  const header = Buffer.from(JSON.stringify(payment)).toString("base64");
  return withAgentIdentity(fetch, identity)(url, { headers: { "payment-signature": header } });
}

function balance(identity: Account): number {
  const balances = existsSync(".credits.json") ? JSON.parse(readFileSync(".credits.json", "utf8")) : {};
  return balances[identity.address().to_string()] ?? 0;
}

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
  confirm = async () => {
    throw new Error("timed out");
  };
  assert.equal((await pay({ transaction: "retried" }, agent)).status, 402);
  assert.equal(balance(agent), 0);
  confirm = () => sleep(10);
  assert.equal((await pay({ transaction: "retried" }, agent)).status, 200);
  assert.equal(balance(agent), CREDITS - 1);
});
