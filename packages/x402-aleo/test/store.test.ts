import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SellerStore } from "x402-aleo/seller";

const newFile = () => join(mkdtempSync(join(tmpdir(), "seller-store-")), "seller.db");
const topUp = (account: string) => ({ account, credits: 9, deliverable: true });

test("everything survives a restart", () => {
  const file = newFile();
  const before = new SellerStore(file);
  before.holdTopUp("r1", topUp("alice"));
  before.commitTopUp("r1", "tx1");
  assert.equal(before.spend("alice"), true);
  before.sponsor(["sn"], 1);
  before.useSignature("sig", Date.now() + 60_000);
  before.close();

  const after = new SellerStore(file);
  assert.equal(after.balance("alice"), 8);
  assert.equal(after.isSettled("tx1"), true);
  assert.equal(after.claimPayment("tx1"), false);
  assert.equal(after.sponsor(["sn"], 1), false);
  assert.equal(after.useSignature("sig", Date.now() + 60_000), false);
});

test("a payment bound before a crash is still credited, once", () => {
  const file = newFile();
  const crashed = new SellerStore(file);
  crashed.holdTopUp("r1", topUp("alice"));
  assert.equal(crashed.bindTopUp("r1", "tx1"), true);
  assert.equal(crashed.claimPayment("tx1"), true);
  crashed.close();

  const restarted = new SellerStore(file);
  assert.deepEqual(restarted.unsettledPayments(), ["tx1"]);
  restarted.settlePayment("tx1");
  restarted.settlePayment("tx1");
  assert.equal(restarted.balance("alice"), 9);
  assert.deepEqual(restarted.unsettledPayments(), []);
});

test("processes sharing a file can't both claim a payment", () => {
  const file = newFile();
  const [a, b] = [new SellerStore(file), new SellerStore(file)];
  assert.equal(a.claimPayment("tx1"), true);
  assert.equal(b.claimPayment("tx1"), false);
  a.releasePayment("tx1");
  assert.equal(b.claimPayment("tx1"), true);
});

test("an unconfirmed payment can't be taken over by another account", () => {
  const store = new SellerStore();
  store.holdTopUp("r1", topUp("alice"));
  store.bindTopUp("r1", "tx1");
  store.claimPayment("tx1");
  store.releasePayment("tx1");

  store.holdTopUp("r2", topUp("mallory"));
  assert.equal(store.bindTopUp("r2", "tx1"), false);
  store.holdTopUp("r3", { ...topUp("cr_new"), deliverable: false });
  assert.equal(store.bindTopUp("r3", "tx1"), false);
  store.holdTopUp("r4", topUp("alice"));
  assert.equal(store.bindTopUp("r4", "tx1"), true);
});

test("the last credit is spent only once", () => {
  const store = new SellerStore();
  store.holdTopUp("r1", { account: "alice", credits: 1, deliverable: true });
  store.commitTopUp("r1", "tx1");
  assert.equal(store.spend("alice"), true);
  assert.equal(store.spend("alice"), false);
  assert.equal(store.balance("alice"), 0);
  assert.equal(store.spend("nobody"), false);
});

test("the file is readable only by its owner", () => {
  const file = newFile();
  new SellerStore(file).useSignature("sig", Date.now() + 60_000);
  for (const f of [file, `${file}-wal`, `${file}-shm`]) assert.equal(statSync(f).mode & 0o777, 0o600, f);
});
