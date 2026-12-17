import * as Sentry from "@sentry/node";
import { getConfig } from "./config.js";

let enabled = false;

export function initErrorReporting(): void {
  const config = getConfig();
  // Explicit opt-in integration: an unset SENTRY_DSN disables reporting.
  // No DSN or environment value is ever invented.
  if (config.sentryDsn === undefined) return;

  Sentry.init({
    dsn: config.sentryDsn,
    environment: config.nodeEnv,
    beforeSend(event) {
      if (event.request) {
        event.request.data = undefined;
        event.request.cookies = undefined;
        event.request.headers = undefined;
        if (event.request.url) {
          event.request.url = event.request.url.split(/[?#]/, 1)[0];
        }
      }

      event.breadcrumbs = undefined;
      const secrets = [
        config.deepgramApiKey,
        config.groq?.apiKey,
        config.openai?.apiKey,
        config.cartesia?.apiKey,
        config.elevenLabs?.apiKey,
        config.jwtSecret,
      ].filter((secret): secret is string => Boolean(secret));
      const redact = (value: string) =>
        secrets.reduce((sanitized, secret) => sanitized.replaceAll(secret, "[REDACTED]"), value);

      if (event.message) event.message = redact(event.message);
      for (const exception of event.exception?.values ?? []) {
        if (exception.value) exception.value = redact(exception.value);
      }
      return event;
    },
  });
  enabled = true;
}

export function captureError(error: unknown, tags: Record<string, string> = {}): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    for (const [key, value] of Object.entries(tags)) scope.setTag(key, value);
    Sentry.captureException(error);
  });
}

export async function flushErrorReporting(): Promise<void> {
  if (enabled) await Sentry.flush(2000);
}
