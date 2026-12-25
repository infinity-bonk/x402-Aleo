export type Package = { name: string; usd: string; credits: number };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} isn't set`);
  return value;
}

function secret(name: string): string {
  const value = required(name);
  if (value.length < 32) throw new Error(`${name} must be at least 32 characters`);
  return value;
}

// "starter=1:100,pro=10:1200" sells 100 credits for $1 and 1,200 for $10.
export function parsePackages(spec: string): Package[] {
  const packages = spec.split(",").map((entry) => {
    const match = entry.trim().match(/^([a-z0-9-]+)=(\d+(?:\.\d{1,6})?):([1-9]\d*)$/);
    if (!match || Number(match[2]) <= 0) throw new Error(`TOPUPS: can't read "${entry}", expected name=dollars:credits`);
    return { name: match[1], usd: match[2], credits: Number(match[3]) };
  });
  if (new Set(packages.map((p) => p.name)).size !== packages.length) throw new Error("TOPUPS: names must be unique");
  return packages;
}

export const config = {
  port: Number(process.env.PORT ?? 4022),
  dbFile: process.env.DB_FILE ?? "aleo-topup.db",
  publicUrl: required("PUBLIC_URL").replace(/\/+$/, ""), // where the main app exposes this service
  serviceToken: secret("SERVICE_TOKEN"), // proves a request came through the main app
  webhookUrl: required("WEBHOOK_URL"),
  webhookSecret: secret("WEBHOOK_SECRET"),
  packages: parsePackages(required("TOPUPS")),
  payTo: required("ALEO_SELLER_ADDRESS"),
  sellerViewKey: required("ALEO_SELLER_VIEW_KEY"),
  facilitatorKey: required("ALEO_FACILITATOR_PRIVATE_KEY"),
  dryRun: process.env.ALEO_SETTLE === "dry-run",
};
