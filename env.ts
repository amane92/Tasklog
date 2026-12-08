import { defineEnv, string, url } from 'void/env';

export default defineEnv({
  // The public URL of this Tasklog, for links in webhook payloads of events no browser request started, such as inbound mail.
  APP_URL: url().optional(),
  GITHUB_TOKEN: string().optional(),
  GITHUB_WEBHOOK_SECRET: string().optional(),
  RESEND_API_KEY: string().optional(),
  // When set, creating the first (admin) account on an empty deployment requires this value, so a stranger who
  // reaches a new deployment first cannot claim it.
  SETUP_TOKEN: string().optional(),
});
