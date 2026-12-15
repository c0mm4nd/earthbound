export const WORMHOLE_QUOTE_UNAVAILABLE = "Could not read the Wormhole route. Retry the quote.";

export function bridgeQuoteError(error: unknown, fallback = "Could not get a quote. Retry the quote.") {
  const raw = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  const message = raw.replace(/\s+/g, " ").trim();
  if (/reload the page to continue/i.test(message)) return "The external quote provider rejected this request.";
  if (!message || message.length > 240 ||
      /missing revert data|\b(?:CALL_EXCEPTION|SERVER_ERROR|UNKNOWN_ERROR|NETWORK_ERROR|UNSUPPORTED_OPERATION|BAD_DATA)\b|\b(?:requestBody|responseBody|requestUrl|invocation)\s*[:=]/i.test(message)) {
    return fallback;
  }
  return message;
}
