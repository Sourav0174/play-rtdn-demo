import { onCall } from "firebase-functions/v2/https";
import { verifySubscriptionPurchase } from "../services/subscriptionRequestService.js";

/**
 * Authenticated callable function that restores and re-verifies an existing
 * Google Play subscription purchase via `purchases.subscriptionsv2.get`.
 */
export const restorePlaySubscription = onCall(
  {
    timeoutSeconds: 90,
  },
  async (request) => {
    return verifySubscriptionPurchase("restore", request);
  },
);
