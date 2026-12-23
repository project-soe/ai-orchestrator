export type Failure = "quota" | "transient" | "auth" | "unknown" | null;

/**
 * Normalize provider and CLI error output into the failure categories used
 * by the orchestration and failover policy.
 */
export function classifyFailure(output: string): Failure {
  const value = output.toLowerCase();

  // FreeLLMAPI may return HTTP 429 with free-tier key-pause wording instead
  // of the conventional "quota exceeded" phrase.
  if (
    /\\b429\\b|too many requests|rate.?limit|quota.?exceeded|usage.?limit|billing.?limit|out of.*credits|insufficient.*credits|capacity.*limit|you.ve reached.*limit|weekly limit|monthly limit|free.?tier.*limit|free.?limits?|keys?[^\\n]{0,100}paused[^\\n]{0,100}(?:limit|quota)|paused[^\\n]{0,100}provider free limits?/.test(value)
  ) return "quota";

  if (
    /invalid api key|unauthorized|authentication failed|permission denied|invalid.*credential|\\b401\\b|\\b403\\b/.test(value)
  ) return "auth";

  if (
    /econnreset|econnrefused|etimedout|network error|service unavailable|502 bad gateway|503 service unavailable|504 gateway timeout|\\b502\\b|\\b503\\b|\\b504\\b/.test(value)
  ) return "transient";

  return null;
}
