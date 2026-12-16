const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = path.join(__dirname, "../src/functions/salesPlaudSync.js");
const workflow = path.join(__dirname, "../../.github/workflows/sales-plaud-sync.yml");
const success = { ok: true, errors: 0, upstreamErrors: 0, imported: 7 };

function fixture({ enabled = "true", secret = "fake", status = 200, body = success, networkError = false } = {}) {
  const timers = new Map(), requests = [], alerts = [], logs = [];
  const env = { SALES_PLAUD_TIMER_ENABLED: enabled, CRON_SECRET: secret, MONITORING_TEAMS_WEBHOOK_URL: "mock" };
  let now;
  vm.runInNewContext(fs.readFileSync(source, "utf8"), {
    require(id) {
      if (id === "@azure/functions") return { app: { timer(name, options) { timers.set(name, options); } } };
      if (id === "../lib/notifyTeams") return { postFailureCard: async (_, card) => { alerts.push(card); return 200; } };
      throw new Error("Unexpected import");
    },
    Date: class extends Date { constructor() { super(now); } static now() { return now; } },
    process: { env },
    AbortSignal,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (networkError) throw new Error("sensitive");
      return { status, json: async () => body };
    },
  });
  const log = (message) => logs.push(message);
  async function run(time = "08:17", isPastDue = false, minute = 17, next) {
    now = Date.parse("2026-12-20T" + time + ":02+09:00");
    const timer = [...timers.values()].find(t => Number(t.schedule.split(" ")[1]) === minute);
    await timer.handler({ isPastDue, scheduleStatus: { next } }, { log, warn: log, error: log });
  }
  return { timers, requests, alerts, logs, env, run };
}

test("GitHub keeps the previous schedule and manual fallback", () => {
  const yaml = fs.readFileSync(workflow, "utf8");
  assert.match(yaml.replace(/^ +#.*$/gm, ""), /sync:\s+if: github.event_name == 'workflow_dispatch' \|\| vars.SALES_PLAUD_GITHUB_PAUSED != 'true'/);
  assert.match(yaml, /workflow_dispatch:/);
  assert.doesNotMatch(yaml, /^concurrency:/m);
  assert.match(yaml, /^    concurrency:\n      group: .*\n      cancel-in-progress: true$/m);
  assert.deepEqual([...yaml.matchAll(/- cron: "([^"]+)"/g)].map(m => m[1]),
    ["17,47 23 * * *", "17,47 0-12 * * *", "17 13 * * *"]);
});

test("enabled timers cover exactly 29 distinct slots including Sunday and UTC rollover", async () => {
  const f = fixture();
  assert.equal(f.timers.size, 2);
  const slots = [];
  for (const t of f.timers.values()) {
    assert.equal(t.runOnStartup, false);
    assert.equal(t.useMonitor, true);
    const [, minute, end] = /^0 (17|47) 0-(\d+),23 \* \* \*$/.exec(t.schedule);
    for (let jst = 8; jst <= Number(end) + 9; jst++) {
      slots.push(jst * 60 + Number(minute));
      await f.run(String(jst).padStart(2, "0") + ":" + minute, false, Number(minute));
    }
  }
  assert.deepEqual(slots.sort((a,b) => a-b), Array.from({ length: 29 }, (_, i) => 497 + 30 * i));
  assert.equal(f.requests.length, 29);
  const { url, options } = f.requests[0];
  assert.equal(url, "https://portal.esco-duct.com/api/sales/plaud-sync");
  assert.equal(options.headers.Authorization, "Bearer fake");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(f.alerts.length, 0);
});

test("no timers by default and fail closed on deactivation", async () => {
  for (const enabled of ["", "false", "1"]) assert.equal(fixture({enabled}).timers.size, 0);
  const f = fixture();
  delete f.env.SALES_PLAUD_TIMER_ENABLED;
  await f.run();
  assert.equal(f.requests.length + f.alerts.length, 0);
});

test("no catch-up, outside-hours or cross-slot calls", async () => {
  const f = fixture();
  await f.run("08:17", true);
  await f.run("07:17");
  await f.run("22:47", false, 47);
  await f.run("23:17");
  await f.run("14:47");
  await f.run("14:35");
  assert.equal(f.requests.length, 0);
});

test("allow short cold starts but reject stale, future and malformed timer data", async () => {
  const f = fixture();
  await f.run("08:20", true, 17, "2026-12-19T23:17:00Z");
  assert.equal(f.requests.length, 1);
  await f.run("08:20", true, 17, "2026-12-18T23:17:00Z");
  await f.run("08:20", false, 17, "2026-12-18T23:17:00Z");
  await f.run("08:20", true, 17, "2026-12-20T00:17:00Z");
  await f.run("08:20", true, 17, "invalid");
  await f.run("08:27", true, 17, "2026-12-19T23:17:00Z");
  assert.equal(f.requests.length, 1);
});

for (const [name, opts] of Object.entries({
  missingCredential: { secret: "" }, unavailable: { status: 503 }, timeout: { networkError: true },
  badPayload: { body: "sensitive" }, rejected: { body: { ...success, ok: false } },
  errors: { body: { ...success, errors: 1 } },
})) {
  test(name + " fails safely without retrying or disclosing values", async () => {
    const f = fixture(opts);
    await assert.rejects(f.run(), e => !/fake|sensitive/.test(e.message));
    assert.equal(f.requests.length, opts.secret === "" ? 0 : 1);
    assert.equal(f.alerts.length, 1);
    assert.doesNotMatch(JSON.stringify([f.alerts, f.logs]), /fake|sensitive/);
  });
}

test("portal skip and upstream errors are visible without disclosing the response", async () => {
  for (const fields of [{ skipped: true, reason: "sensitive" }, { upstreamErrors: 1 }]) {
    const f = fixture({body: { ...success, ...fields }});
    await f.run();
    assert.match(f.logs.join(" "), /skipped|upstreamErrors=1/);
    assert.doesNotMatch(f.logs.join(" "), /sensitive/);
    assert.equal(f.alerts.length, 0);
  }
});
