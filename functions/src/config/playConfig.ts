export interface PlayConfig {
  readonly packageName: string;
  readonly allowedProductIds: ReadonlySet<string>;
  readonly rtdnTopic: string;
  readonly region: string;
  readonly grantGracePeriodEntitlement: boolean;
  readonly minPurchaseTokenLength: number;
  readonly maxPurchaseTokenLength: number;
}

const DEFAULT_PACKAGE_NAME = "com.sourav.playrtdndemo";
const DEFAULT_PRODUCT_IDS = "papertrade.pro.monthly,papertrade.pro.yearly";
const DEFAULT_RTDN_TOPIC = "play-rtdn-notifications";
const DEFAULT_REGION = "us-central1";

function parseAllowedProductIds(raw: string): ReadonlySet<string> {
  const ids = raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return new Set(ids);
}

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return defaultValue;
}

export const playConfig: PlayConfig = {
  packageName: process.env.PLAY_PACKAGE_NAME?.trim() || DEFAULT_PACKAGE_NAME,
  allowedProductIds: parseAllowedProductIds(
    process.env.PLAY_ALLOWED_PRODUCT_IDS || DEFAULT_PRODUCT_IDS,
  ),
  rtdnTopic: process.env.PLAY_RTDN_TOPIC?.trim() || DEFAULT_RTDN_TOPIC,
  region: process.env.FUNCTIONS_REGION?.trim() || DEFAULT_REGION,
  grantGracePeriodEntitlement: parseBooleanEnv(
    process.env.PLAY_GRANT_GRACE_PERIOD_ENTITLEMENT,
    true,
  ),
  minPurchaseTokenLength: 10,
  maxPurchaseTokenLength: 2048,
};

export function isAllowedProductId(productId: string): boolean {
  return playConfig.allowedProductIds.has(productId);
}
