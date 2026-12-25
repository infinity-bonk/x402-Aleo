import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import Database from "better-sqlite3";

const CLAIM_MS = 10 * 60_000; // longer than any settlement takes; only a crash leaves a claim to expire
const KEEP_UNCONFIRMED_MS = 24 * 60 * 60_000; // how long to wait for a payment that never confirms

type TopUp = { account: string; credits: number; deliverable: boolean };

// Everything a seller must remember, in one SQLite file: prepaid balances, payments being settled,
// sponsored fees and used request signatures. It survives restarts and crashes, and several
// processes on one machine can share the file. The default keeps it all in memory.
export class SellerStore {
  private readonly db: Database.Database;
  private readonly held = new Map<string, TopUp>(); // by HTTP request, until its payment settles

  constructor(file = ":memory:") {
    if (file !== ":memory:") closeSync(openSync(file, "a", 0o600)); // it holds bearer tokens
    this.db = new Database(file);
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL"); // a payment is on disk before it's broadcast
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS balances (account TEXT PRIMARY KEY, credits INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,                  -- the transaction id
        settled INTEGER NOT NULL DEFAULT 0,
        claimed_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        account TEXT,                         -- who its credits go to, if it buys any
        credits INTEGER,
        credited INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER NOT NULL DEFAULT 0  -- reported to an outside ledger, if the seller uses one
      );
      CREATE INDEX IF NOT EXISTS unsettled ON payments (created_at) WHERE settled = 0;
      CREATE TABLE IF NOT EXISTS sponsorships (serial_number TEXT PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signatures (signature TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    `);
    // Files made before payments could be delivered elsewhere lack this column.
    const columns = this.db.pragma("table_info(payments)") as { name: string }[];
    if (!columns.some((c) => c.name === "delivered")) this.db.exec("ALTER TABLE payments ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0");
  }

  close() {
    this.db.close();
  }

  // --- Prepaid credits. A balance belongs to an account: a signed agent identity (its Aleo
  // address) or a bearer token.

  balance(account: string): number {
    return this.get<{ credits: number }>("SELECT credits FROM balances WHERE account = ?", account)?.credits ?? 0;
  }

  has(account: string): boolean {
    return this.get("SELECT 1 FROM balances WHERE account = ?", account) !== undefined;
  }

  newToken(): string {
    return `cr_${randomBytes(24).toString("base64url")}`;
  }

  // Uses one credit. False if the account is missing, unknown or empty.
  spend(account: string | undefined): boolean {
    if (!account) return false;
    return this.run("UPDATE balances SET credits = credits - 1 WHERE account = ? AND credits > 0", account) === 1;
  }

  // --- Top-ups. The route handler holds one, and the x402 settle hooks bind, commit or cancel it.
  // `requestId` must be unique to the HTTP request, not derived from the payment: the same payment
  // can arrive on two requests at once, and one failing mustn't cancel the other's top-up.

  // `deliverable` is false for a token the caller doesn't have yet: it only learns it from a
  // successful response, so a payment that confirms after that response failed can't be credited.
  holdTopUp(requestId: string, topUp: TopUp) {
    this.held.set(requestId, topUp);
  }

  // Records whose credits `transaction` buys, before it's broadcast, so they aren't lost if it
  // confirms late or this process dies. False if it's already someone else's, settled or settling.
  bindTopUp(requestId: string, transaction: string): boolean {
    const topUp = this.held.get(requestId);
    if (!topUp) return true;
    return this.db
      .transaction(() => {
        const now = Date.now();
        this.run("INSERT OR IGNORE INTO payments (id, created_at) VALUES (?, ?)", transaction, now);
        const account = topUp.deliverable ? topUp.account : null;
        return (
          this.run(
            `UPDATE payments SET account = ?, credits = ?
             WHERE id = ? AND settled = 0 AND claimed_until <= ? AND (account IS NULL OR account = ?)`,
            account,
            account && topUp.credits,
            transaction,
            now,
            account,
          ) === 1
        );
      })
      .immediate();
  }

  // Adds a held top-up's credits, once per settled `transaction`.
  commitTopUp(requestId: string, transaction: string) {
    const topUp = this.held.get(requestId);
    if (!topUp) return;
    this.held.delete(requestId);
    this.db
      .transaction(() => {
        this.run("INSERT OR IGNORE INTO payments (id, created_at) VALUES (?, ?)", transaction, Date.now());
        this.run("UPDATE payments SET settled = 1 WHERE id = ?", transaction);
        this.credit(transaction, topUp.account, topUp.credits);
      })
      .immediate();
  }

  cancelTopUp(requestId: string) {
    this.held.delete(requestId);
  }

  // --- Payments, by transaction id.

  // Takes the sole right to settle a payment. False if it's settled or being settled.
  claimPayment(id: string): boolean {
    const now = Date.now();
    return (
      this.run(
        `INSERT INTO payments (id, created_at, claimed_until) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET claimed_until = excluded.claimed_until
         WHERE settled = 0 AND claimed_until <= ?`,
        id,
        now,
        now + CLAIM_MS,
        now,
      ) === 1
    );
  }

  // Marks a payment settled and credits the account bound to it, if that hasn't happened yet.
  settlePayment(id: string) {
    this.db
      .transaction(() => {
        this.run("UPDATE payments SET settled = 1 WHERE id = ?", id);
        const payment = this.get<{ account: string | null; credits: number }>("SELECT account, credits FROM payments WHERE id = ?", id);
        if (payment?.account) this.credit(id, payment.account, payment.credits);
      })
      .immediate();
  }

  // Gives up a claim on a payment that hasn't confirmed but still might.
  releasePayment(id: string) {
    this.run("UPDATE payments SET claimed_until = 0 WHERE id = ? AND settled = 0", id);
  }

  // Forgets a payment that will never settle.
  dropPayment(id: string) {
    this.run("DELETE FROM payments WHERE id = ? AND settled = 0", id);
  }

  isSettled(id: string): boolean {
    return this.get("SELECT 1 FROM payments WHERE id = ? AND settled = 1", id) !== undefined;
  }

  // Payments still waiting to confirm, after forgetting those that have waited too long.
  unsettledPayments(): string[] {
    const now = Date.now();
    this.run("DELETE FROM payments WHERE settled = 0 AND claimed_until <= ? AND created_at < ?", now, now - KEEP_UNCONFIRMED_MS);
    return (this.db.prepare("SELECT id FROM payments WHERE settled = 0 ORDER BY created_at").all() as { id: string }[]).map((p) => p.id);
  }

  // For sellers that keep balances somewhere else: settled top-ups not yet reported there, oldest
  // first. Report each until it's acknowledged, then mark it delivered.
  undeliveredTopUps(): { id: string; account: string; credits: number }[] {
    return this.db
      .prepare("SELECT id, account, credits FROM payments WHERE settled = 1 AND delivered = 0 AND account IS NOT NULL ORDER BY created_at")
      .all() as { id: string; account: string; credits: number }[];
  }

  markDelivered(id: string) {
    this.run("UPDATE payments SET delivered = 1 WHERE id = ?", id);
  }

  // --- Abuse limits.

  // Counts a sponsored fee against each record it spends. False if any has reached `max`.
  sponsor(serialNumbers: string[], max: number): boolean {
    return this.db
      .transaction(() => {
        const count = (sn: string) => this.get<{ count: number }>("SELECT count FROM sponsorships WHERE serial_number = ?", sn)?.count ?? 0;
        if (serialNumbers.some((sn) => count(sn) >= max)) return false;
        for (const sn of serialNumbers) {
          this.run("INSERT INTO sponsorships VALUES (?, 1) ON CONFLICT DO UPDATE SET count = count + 1", sn);
        }
        return true;
      })
      .immediate();
  }

  // Remembers a request signature until `expires`. False if it was already used.
  useSignature(signature: string, expires: number): boolean {
    this.run("DELETE FROM signatures WHERE expires < ?", Date.now());
    return this.run("INSERT OR IGNORE INTO signatures VALUES (?, ?)", signature, expires) === 1;
  }

  private credit(transaction: string, account: string, credits: number) {
    if (this.run("UPDATE payments SET credited = 1 WHERE id = ? AND credited = 0", transaction) === 0) return;
    this.run(
      "INSERT INTO balances VALUES (?, ?) ON CONFLICT DO UPDATE SET credits = credits + excluded.credits",
      account,
      credits,
    );
  }

  private get<T>(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private run(sql: string, ...params: unknown[]): number {
    return this.db.prepare(sql).run(...params).changes;
  }
}
