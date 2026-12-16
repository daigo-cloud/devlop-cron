const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");

const endpoint = "https://portal.esco-duct.com/api/sales/plaud-sync";
const enabled = () => process.env.SALES_PLAUD_TIMER_ENABLED === "true";

async function fail(reason) {
  // Do not forward response bodies, exceptions, or request details.
  const message = `Sales Plaud sync failed (${reason})`;
  const webhook = process.env.MONITORING_TEAMS_WEBHOOK_URL;
  if (webhook) {
    await postFailureCard(webhook, { title: "devlop cron 失敗検知", body: message })
      .catch(() => {});
  }
  throw new Error(message);
}

async function sync(timer, context, minute) {
  if (!enabled()) return;

  // Do not replay missed calls or run outside the current slot after a restart.
  const now = new Date();
  const hourJst = (now.getUTCHours() + 9) % 24;
  const delay = now.getUTCMinutes() - minute;
  // The monitored "next" is advanced after invocation. Compare the date too:
  // a cold start can be minutes late, or be replaying the previous day's slot.
  const next = timer.scheduleStatus?.next;
  const slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), minute);
  const stale = next == null ? timer.isPastDue : Date.parse(next) !== slot;
  if (stale || hourJst < 8 || hourJst > 22 || (hourJst === 22 && minute === 47)
      || delay < 0 || delay >= 10) {
    context.warn("Sales Plaud sync missed its scheduled slot");
    return;
  }

  const secret = process.env.CRON_SECRET;
  if (!secret?.trim()) return fail("missing configuration");
  let result;
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Bearer ${secret}` },
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    if (response.status !== 200) return fail(`HTTP ${response.status}`);
    result = await response.json();
  } catch {
    return fail("request or JSON error");
  }

  if (result?.ok !== true || result.errors !== 0 ||
      ![result.imported, result.upstreamErrors].every(n => Number.isSafeInteger(n) && n >= 0)) {
    return fail("invalid or unsuccessful response");
  }
  if (result.skipped) {
    context.warn("Sales Plaud sync skipped by portal");
    return;
  }
  const summary = `Sales Plaud sync imported=${result.imported} upstreamErrors=${result.upstreamErrors}`;
  if (result.upstreamErrors > 0) context.warn(summary);
  else context.log(summary);
}

// Enable only after pausing the GitHub schedule and draining outstanding runs.
// Re-index triggers on setting changes. UTC 23:17–13:17 = JST 08:17–22:17.
if (enabled()) {
  for (const [minute, endHour] of [[17, 13], [47, 12]]) {
    app.timer(`salesPlaudSync${minute}`, {
      schedule: `0 ${minute} 0-${endHour},23 * * *`,
      runOnStartup: false,
      useMonitor: true,
      handler: (timer, context) => sync(timer, context, minute),
    });
  }
}
