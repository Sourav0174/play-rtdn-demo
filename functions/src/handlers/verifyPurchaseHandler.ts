import { onCall } from "firebase-functions/v2/https";
import { verifySubscriptionPurchase } from "../services/subscriptionRequestService.js";

/**
 * Authenticated callable function that verifies a Google Play subscription
 * purchase using `purchases.subscriptionsv2.get`, claims token ownership, and
 * persists the resulting entitlement in Firestore.
 */
export const verifyPlayPurchase = onCall(
  {
    timeoutSeconds: 90,
  },
  async (request) => {
    return verifySubscriptionPurchase("verify", request);
  },
);
