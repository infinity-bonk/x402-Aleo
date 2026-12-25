# Aleo top-ups for an existing app

A small service that sells your app's credits for private USDCx on Aleo. Your app can be in any language: this guide uses Go, and [`go/aleotopup.go`](go/aleotopup.go) is ready to copy in. Your app keeps its own credit balances, so card payments and Aleo payments add to the same ones.

> [!WARNING]
> Experimental and unaudited, and it moves real funds on Aleo mainnet. Start with small packages.

```
Card            ──► Stripe ──webhook──► your app ◄──signed webhook── aleo-topup ──► Aleo
Agent (x402)    ──────────────────────► your app ──────proxy───────► aleo-topup
```

It serves **agents**, or any program that can use `x402-aleo/buyer`. People paying from a wallet app aren't supported yet: wallets broadcast payments themselves, which x402 doesn't allow for.

## How a top-up works

1. The agent calls `POST /v1/aleo/topup/starter` on your app with its API key. Your app checks the key and forwards the request with the account's internal id.
2. The service answers `402` with the price. The agent signs a private payment, asks `/v1/aleo/fee-authorization` to cover the network fee, and spends about a minute proving it.
3. The agent repeats the request with the payment attached. The service verifies it, records which account it's for, and broadcasts it.
4. Once it settles, the service sends your app a signed webhook. Your app adds the credits.
5. The agent gets `200 {"purchased": 100}`. Its credits are normally there already.

If your app is down, the service resends the webhook every 15 seconds until it's accepted. If a payment takes over 2 minutes to confirm, the agent gets a `402`, but the service keeps watching for 24 hours and sends the webhook if it confirms.

## 1. Run the service

It must be reachable **only from your app**, not from the internet. From the repository root:

```sh
docker build -f services/aleo-topup/Dockerfile -t aleo-topup .
docker run --memory=1g --env-file topup.env -v aleo-topup:/data -p 127.0.0.1:4022:4022 aleo-topup
```

Run a single instance, and keep the `/data` volume: it holds payments that haven't been reported yet. `GET /healthz` is for health checks.

**Give it 1 GB of memory.** It uses about 200 MB when idle and 500 MB from the first payment on, when Aleo's cryptography loads. A 512 MB limit only just works, and 256 MB crashes on the first payment. Each payment takes about 0.5 s of CPU, or about 8 s for the first one after a restart. The image is about 510 MB. (Measured in Docker on one core, with payments one at a time.) Buyers do the heavy proving on their own machines.

| Variable | What it is |
| --- | --- |
| `PUBLIC_URL` | Where your app exposes the service, such as `https://api.example.com/v1/aleo` |
| `TOPUPS` | What's for sale, as `name=dollars:credits`: `starter=1:100,pro=10:1200` |
| `SERVICE_TOKEN` | Proves requests come from your app. At least 32 characters: `openssl rand -hex 32` |
| `WEBHOOK_URL` | Your app's internal webhook, such as `http://app:8080/internal/aleo-topup` |
| `WEBHOOK_SECRET` | Signs webhooks. At least 32 characters, and different from the token |
| `ALEO_SELLER_ADDRESS` | Where payments go |
| `ALEO_SELLER_VIEW_KEY` | Reads incoming payments. It can't spend them, but reveals every payment you receive |
| `ALEO_FACILITATOR_PRIVATE_KEY` | Pays network fees from its public ALEO balance, about 0.0046 ALEO per payment |
| `PORT`, `DB_FILE` | Optional: `4022` and `aleo-topup.db` (`/data/aleo-topup.db` in Docker) |
| `ALEO_SETTLE=dry-run` | Optional: checks payments but never broadcasts them |

`npm run aleo:keygen` in this repository creates the wallets, in `examples/haiku/.env`. Keep the seller's **private** key somewhere else: the service doesn't need it. Keep only a little ALEO in the facilitator account, and set an alert for when it runs low, because payments fail without it.

## 2. Connect your Go app

Copy [`go/aleotopup.go`](go/aleotopup.go) into your app. It has no dependencies.

```go
service, _ := url.Parse("http://aleo-topup:4022")

// Public. The prefix must match PUBLIC_URL.
mux.Handle("/v1/aleo/", http.StripPrefix("/v1/aleo",
	aleotopup.Proxy(service, os.Getenv("SERVICE_TOKEN"), func(r *http.Request) (string, bool) {
		return accountForAPIKey(r) // your auth: the account's internal id, not its API key
	})))

// Internal.
mux.Handle("/internal/aleo-topup", aleotopup.Webhook(os.Getenv("WEBHOOK_SECRET"), grantCredits))
```

**Add credits once per payment.** The same webhook can arrive twice, so record its id in the same database transaction as the credits. With Postgres:

```sql
CREATE TABLE credit_grants (
  source     TEXT NOT NULL,            -- 'aleo' or 'stripe'
  payment_id TEXT NOT NULL,            -- the Aleo transaction id, or Stripe's event id
  account_id TEXT NOT NULL,
  credits    BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, payment_id)
);
```

```go
func grantCredits(ctx context.Context, t aleotopup.TopUp) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `INSERT INTO credit_grants (source, payment_id, account_id, credits)
		VALUES ('aleo', $1, $2, $3) ON CONFLICT DO NOTHING`, t.ID, t.Account, t.Credits)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return nil // already granted
	}
	res, err = tx.ExecContext(ctx, `UPDATE accounts SET credits = credits + $1 WHERE id = $2`, t.Credits, t.Account)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return fmt.Errorf("no account %s", t.Account)
	}
	return tx.Commit()
}
```

Spend a credit atomically too: `UPDATE accounts SET credits = credits - 1 WHERE id = $1 AND credits > 0`, and refuse the lookup if no row changed.

**Check these before going live:**

- **Timeouts.** A paid request can take over 2 minutes. Set `http.Server.WriteTimeout`, and any proxy or load balancer in front, to at least 180 seconds for `/v1/aleo/`.
- **Header size.** A payment travels in a header of about 14 KB. Go allows 1 MB by default, but nginx and most load balancers need their limit raised to 32 KB or more.
- **Rate limits.** `/fee-authorization` takes no API key, because buyers call it without one. Limit it by IP address.
- **Logs.** Don't log the `PAYMENT-SIGNATURE` header.

## 3. Tell agents how to pay

`GET /v1/aleo/topup` lists the packages. An agent in TypeScript pays like this, once it has private USDCx and has saved its records (see the [quickstart](../../README.md#quickstart)):

```ts
import { Account, AleoKeyProvider, initThreadPool, LocalFileKeyStore, ProgramManager } from "@provablehq/sdk/mainnet.js";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { API_HOST } from "x402-aleo";
import { ExactAleoClientScheme, loadRecords, ownedRecords, saveRecords } from "x402-aleo/buyer";

await initThreadPool();
const wallet = new Account({ privateKey: process.env.ALEO_BUYER_PRIVATE_KEY! });
const keyProvider = new AleoKeyProvider();
keyProvider.useCache(true);
const programManager = new ProgramManager(API_HOST, keyProvider, undefined, undefined, new LocalFileKeyStore());

const records = loadRecords();
const aleo = new ExactAleoClientScheme(wallet, programManager, records);
const client = new x402Client().register("aleo:*", aleo).setSpendControls({ maxAmountPerPayment: "$10" }); // the default limit is $1

const response = await wrapFetchWithPayment(fetch, client)("https://api.example.com/v1/aleo/topup/pro", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.API_KEY}` },
});
console.log(response.status, await response.json());

if (response.ok && aleo.pending) {
  // Keep the change from this payment, so the next one can spend it.
  const { spent, transaction } = aleo.pending;
  saveRecords(records.filter((r) => r !== spent).concat(ownedRecords(transaction, wallet.viewKey())));
}
process.exit(0);
```

After a failed payment, an agent should check its balance again a few minutes later before paying again.

## What stays private

The payer, payee and amount are encrypted on-chain, though USDCx's issuer can read them. Your app is the weaker link: an email address, IP logs or a history of lookups can still identify someone. For customers who want privacy, create accounts from a random API key with no email, and keep as few logs as you can.

Aleo can't charge a wallet every month, so sell unlimited plans as fixed-length passes.
