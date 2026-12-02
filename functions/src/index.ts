import { setGlobalOptions } from "firebase-functions/v2";
import { playConfig } from "./config/playConfig.js";

setGlobalOptions({
  region: playConfig.region,
  maxInstances: 10,
  serviceAccount:
    "play-billing-verifier@play-rtdn-demo-52b8a.iam.gserviceaccount.com",
});

export { verifyPlayPurchase } from "./handlers/verifyPurchaseHandler.js";
export { restorePlaySubscription } from "./handlers/restoreSubscriptionHandler.js";
export { handlePlayRtdn } from "./handlers/rtdnPubSubHandler.js";
