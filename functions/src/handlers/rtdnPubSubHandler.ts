import { onMessagePublished } from "firebase-functions/v2/pubsub";
import { playConfig } from "../config/playConfig.js";
import { processRtdnMessage } from "../services/rtdnService.js";

/**
 * Second-generation Pub/Sub handler for Google Play Real-Time Developer
 * Notifications (RTDN). Validates the envelope, deduplicates by Pub/Sub
 * messageId, re-verifies state via Google Play subscriptionsv2.get, and
 * persists entitlements through the shared transactional store.
 */
export const handlePlayRtdn = onMessagePublished(
  {
    topic: playConfig.rtdnTopic,
    // Keep max execution time strictly below the 120s processing lease.
    timeoutSeconds: 60,
  },
  async (event) => {
    await processRtdnMessage({
      messageId: event.data.message.messageId,
      data: event.data.message.data,
    });
  },
);
