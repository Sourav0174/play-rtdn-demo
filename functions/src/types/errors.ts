import { FunctionsErrorCode, HttpsError } from "firebase-functions/v2/https";

export type PlayVerificationErrorCode =
  | "UNAUTHENTICATED"
  | "INVALID_INPUT"
  | "UNKNOWN_PRODUCT"
  | "PURCHASE_NOT_FOUND"
  | "PRODUCT_MISMATCH"
  | "INVALID_PLAY_REQUEST"
  | "INVALID_PLAY_RESPONSE"
  | "PLAY_API_AUTH_ERROR"
  | "PLAY_API_UNAVAILABLE"
  | "TOKEN_OWNERSHIP_CONFLICT"
  | "SUPERSEDED_PURCHASE_TOKEN";

const ERROR_CODE_TO_HTTPS: Record<PlayVerificationErrorCode, FunctionsErrorCode> = {
  UNAUTHENTICATED: "unauthenticated",
  INVALID_INPUT: "invalid-argument",
  UNKNOWN_PRODUCT: "invalid-argument",
  PURCHASE_NOT_FOUND: "not-found",
  PRODUCT_MISMATCH: "invalid-argument",
  INVALID_PLAY_REQUEST: "invalid-argument",
  INVALID_PLAY_RESPONSE: "failed-precondition",
  PLAY_API_AUTH_ERROR: "internal",
  PLAY_API_UNAVAILABLE: "unavailable",
  TOKEN_OWNERSHIP_CONFLICT: "permission-denied",
  SUPERSEDED_PURCHASE_TOKEN: "failed-precondition",
};

export class PlayVerificationError extends Error {
  readonly code: PlayVerificationErrorCode;
  readonly httpsCode: FunctionsErrorCode;
  readonly upstreamCode?: string;

  constructor(
    code: PlayVerificationErrorCode,
    message: string,
    upstreamCode?: string,
  ) {
    super(message);
    this.name = "PlayVerificationError";
    this.code = code;
    this.httpsCode = ERROR_CODE_TO_HTTPS[code];
    this.upstreamCode = upstreamCode;
  }

  toHttpsError(): HttpsError {
    return new HttpsError(this.httpsCode, this.message, {
      domainCode: this.code,
    });
  }
}
