import { createHmac } from "node:crypto";
import type { SellerStore } from "x402-aleo/seller";

// Stripe's scheme: an HMAC-SHA256 of "<unix seconds>.<body>".
export function sign(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

// Tells the main app about settled top-ups, again and again until it answers 2xx. It can hear about
// one more than once (say, if its answer gets lost), so it must add credits once per `id`.
export class Webhook {
  private readonly sending = new Set<string>();

  constructor(
    private readonly store: SellerStore,
    private readonly url: string,
    private readonly secret: string,
  ) {}

  async deliverAll(): Promise<void> {
    for (const topUp of this.store.undeliveredTopUps()) await this.deliver(topUp);
  }

  // The payment that just settled, so its credits are normally there before the buyer is answered.
  async deliverOne(id: string): Promise<void> {
    const topUp = this.store.undeliveredTopUps().find((t) => t.id === id);
    if (topUp) await this.deliver(topUp);
  }

  start(intervalMs = 15_000) {
    const run = async () => {
      await this.deliverAll().catch((error) => console.error("delivering top-ups failed:", error));
      setTimeout(run, intervalMs).unref();
    };
    void run();
  }

  private async deliver(topUp: { id: string; account: string; credits: number }) {
    if (this.sending.has(topUp.id)) return;
    this.sending.add(topUp.id);
    try {
      const body = JSON.stringify({ type: "topup.settled", ...topUp });
      const response = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-topup-signature": sign(this.secret, Math.floor(Date.now() / 1000), body) },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.store.markDelivered(topUp.id);
    } catch (error) {
      console.error(`top-up ${topUp.id} not delivered, will retry: ${(error as Error).message}`);
    } finally {
      this.sending.delete(topUp.id);
    }
  }
}
