import { onMessagePublished } from "firebase-functions/v2/pubsub";
import { playConfig } from "../config/playConfig.js";
import {
  ProcessRtdnResult,
  processRtdnMessage,
  RtdnMessageEnvelope,
  RtdnServiceDeps,
} from "../services/rtdnService.js";

export const RTDN_PUBSUB_OPTIONS = {
  topic: playConfig.rtdnTopic,
  // Keep max execution time strictly below the 120s processing lease.
  timeoutSeconds: 60,
  retry: true,
} as const;

/**
 * Executes RTDN processing for a Pub/Sub delivery and rejects `DUPLICATE_IN_FLIGHT`
 * deliveries so Pub/Sub NACKs and retries instead of dropping a message if the
 * active worker crashes or times out before releasing its lease.
 */
export async function handlePlayRtdnEvent(
  envelope: RtdnMessageEnvelope,
  deps: RtdnServiceDeps = {},
): Promise<ProcessRtdnResult> {
  const result = await processRtdnMessage(envelope, deps);
  if (result.outcome === "DUPLICATE_IN_FLIGHT") {
    throw new Error(
      `RTDN message ${result.messageId} is currently in flight; requesting Pub/Sub retry.`,
    );
  }
  return result;
}

/**
 * Second-generation Pub/Sub handler for Google Play Real-Time Developer
 * Notifications (RTDN). Validates the envelope, deduplicates by Pub/Sub
 * messageId, re-verifies state via Google Play subscriptionsv2.get, and
 * persists entitlements through the shared transactional store.
 */
export const handlePlayRtdn = onMessagePublished(
  RTDN_PUBSUB_OPTIONS,
  async (event) => {
    await handlePlayRtdnEvent({
      messageId: event.data.message.messageId,
      data: event.data.message.data,
    });
  },
);
