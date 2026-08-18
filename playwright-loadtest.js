#!/usr/bin/env node
/**
 * Browser-mode virtual-user load tester (Playwright).
 *
 * Same config format and report shape as loadtest.js, but each virtual user is
 * a real headless Chromium context that runs JavaScript. This matters when the
 * target counts "unique visitors" via analytics cookies and browser/device
 * fingerprinting: a fresh context gets its own analytics cookie, and the
 * per-visitor fingerprint (User-Agent, screen size, timezone, language, ...)
 * is randomized so each user looks like a different device.
 *
 * Trade-off: headless browsers are far heavier than plain HTTP, so use this
 * with modest concurrency (tens of users, not thousands). For raw throughput
 * and breaking-point testing, use loadtest.js instead.
 *
 * Usage:
 *   node playwright-loadtest.js --config config.json --users 20 --duration 60 --i-own-this-site
 *   node playwright-loadtest.js --config config.json --proxies "http://u:p@host:8080,..." --headed
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { Command } = require('commander');
const cliProgress = require('cli-progress');
const chalk = require('chalk');

// ---------- CLI ----------
const program = new Command();
program
  .requiredOption('-c, --config <path>', 'path to scenario config JSON (same format as loadtest.js)')
  .option('-u, --users <n>', 'override concurrent virtual users', parseInt)
  .option('-d, --duration <seconds>', 'override test duration in seconds', parseInt)
  .option('-r, --ramp-up <seconds>', 'override ramp-up period in seconds', parseInt)
  .option('-b, --base-url <url>', 'override baseUrl in config')
  .option('--proxies <list>', 'comma-separated proxy URLs, rotated per virtual user (e.g. http://user:pass@host:port,socks5://host:port)')
  .option('--headed', 'show the browser windows (default is headless)')
  .option('--channel <name>', 'use an installed browser channel (e.g. chrome, msedge) instead of bundled chromium')
  .option('--i-own-this-site', 'confirm you are authorized to load-test this target (required)')
  .parse(process.argv);

const opts = program.opts();

if (!opts.iOwnThisSite) {
  console.error(chalk.red(
    '\nRefusing to run: pass --i-own-this-site to confirm you own or are ' +
    'authorized to load-test the target. Never point this at a site you ' +
    "don't control — uninvited load testing against third-party " +
    'infrastructure can be indistinguishable from a DoS attack and may be illegal.\n'
  ));
  process.exit(1);
}

// ---------- Load config ----------
const configPath = path.resolve(opts.config);
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const baseUrl = opts.baseUrl || config.baseUrl;
const totalUsers = opts.users || config.users || 100;
const durationSec = opts.duration || config.durationSeconds || 30;
const rampUpSec = opts.rampUp ?? config.rampUpSeconds ?? Math.min(10, durationSec);
const thinkTimeMs = config.thinkTimeMs || [200, 800]; // [min, max] pause between steps
const postLoadWaitMs = config.postLoadWaitMs || [500, 1500]; // extra wait after page load so analytics JS runs
const scenarios = config.scenarios;

if (!baseUrl) throw new Error('config.baseUrl is required');
if (!scenarios || !scenarios.length) throw new Error('config.scenarios must be a non-empty array');

// ---------- Proxies ----------
const validProxyProtocols = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);

function normalizeProxies(list) {
  const urls = (list || []).map((s) => String(s).trim()).filter(Boolean);
  for (const u of urls) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      throw new Error(`Invalid proxy URL: "${u}" — expected e.g. http://user:pass@host:port or socks5://host:port`);
    }
    if (!validProxyProtocols.has(parsed.protocol)) {
      throw new Error(`Unsupported proxy protocol "${parsed.protocol}" in "${u}" — supported: http, https, socks, socks4, socks4a, socks5, socks5h`);
    }
    if (!parsed.hostname) {
      throw new Error(`Invalid proxy URL (missing host): "${u}"`);
    }
  }
  return urls;
}

const proxies = normalizeProxies(opts.proxies ? opts.proxies.split(',') : config.proxies);

// ---------- Per-visitor device fingerprints ----------
// Each virtual user gets a consistent (deterministic per userId) mix of these,
// so every visitor looks like a different browser/device to cookie +
// fingerprinting counters. Hardware-level signals (canvas/WebGL/fonts) come
// from the real machine and are identical across contexts; proxies are the
// only way to vary the IP as well.
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
];
const VIEWPORTS = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1920, height: 1080 },
  { width: 1280, height: 720 },
  { width: 1600, height: 900 },
];
const LOCALES = ['en-US', 'en-GB', 'en-AU', 'en-CA', 'de-DE', 'fr-FR', 'es-ES', 'nl-NL'];
const TIMEZONES = [
  'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'America/Denver',
  'Europe/London', 'Europe/Berlin', 'Europe/Paris', 'Asia/Kolkata', 'Australia/Sydney',
];

function fingerprintFor(userId) {
  return {
    userAgent: USER_AGENTS[userId % USER_AGENTS.length],
    viewport: VIEWPORTS[userId % VIEWPORTS.length],
    locale: LOCALES[userId % LOCALES.length],
    timezoneId: TIMEZONES[userId % TIMEZONES.length],
    colorScheme: userId % 3 === 0 ? 'dark' : 'light',
    deviceScaleFactor: userId % 2 === 0 ? 1 : 2,
  };
}

// ---------- Metrics ----------
const metrics = {
  requests: 0,
  successes: 0,
  failures: 0,
  latencies: [], // ms, per request
  errorsByType: {}, // "status:404" or "error:ECONNRESET" -> count
  byStep: {}, // "scenarioName:stepName" -> { count, failures, latencies: [] }
  startTime: null,
  endTime: null,
};

function recordResult({ scenarioName, stepName, ok, ms, errorKey }) {
  metrics.requests += 1;
  metrics.latencies.push(ms);
  const key = `${scenarioName}:${stepName}`;
  if (!metrics.byStep[key]) metrics.byStep[key] = { count: 0, failures: 0, latencies: [] };
  metrics.byStep[key].count += 1;
  metrics.byStep[key].latencies.push(ms);

  if (ok) {
    metrics.successes += 1;
  } else {
    metrics.failures += 1;
    metrics.byStep[key].failures += 1;
    metrics.errorsByType[errorKey] = (metrics.errorsByType[errorKey] || 0) + 1;
  }
}

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1;
  return sortedArr[Math.max(0, Math.min(idx, sortedArr.length - 1))];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

// weighted scenario picker
function pickScenario() {
  const totalWeight = scenarios.reduce((sum, s) => sum + (s.weight || 1), 0);
  let r = Math.random() * totalWeight;
  for (const s of scenarios) {
    r -= (s.weight || 1);
    if (r <= 0) return s;
  }
  return scenarios[scenarios.length - 1];
}

// substitute {{var}} placeholders in strings using a per-VU context object
function interpolate(str, ctx) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{\{(\w+)\}\}/g, (_, key) => (ctx[key] !== undefined ? ctx[key] : ''));
}

function deepInterpolate(obj, ctx) {
  if (typeof obj === 'string') return interpolate(obj, ctx);
  if (Array.isArray(obj)) return obj.map((v) => deepInterpolate(v, ctx));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const k of Object.keys(obj)) out[k] = deepInterpolate(obj[k], ctx);
    return out;
  }
  return obj;
}

// ---------- Virtual user runner ----------
async function runVirtualUser(browser, userId, stopAt) {
  const fp = fingerprintFor(userId);
  const proxyUrl = proxies.length ? proxies[userId % proxies.length] : undefined;
  const context = await browser.newContext({
    userAgent: fp.userAgent,
    viewport: fp.viewport,
    locale: fp.locale,
    timezoneId: fp.timezoneId,
    colorScheme: fp.colorScheme,
    deviceScaleFactor: fp.deviceScaleFactor,
    ...(proxyUrl ? { proxy: { server: proxyUrl } } : {}),
  });
  const page = await context.newPage();
  const api = context.request; // shares cookies with the browser context

  const ctx = { userId }; // per-run variable store for extracted values
  const [minPostWait, maxPostWait] = postLoadWaitMs;
  const [minThink, maxThink] = thinkTimeMs;

  while (Date.now() < stopAt) {
    const scenario = pickScenario();

    for (const step of scenario.steps) {
      if (Date.now() >= stopAt) break;

      const method = (step.method || 'GET').toLowerCase();
      const url = new URL(interpolate(step.path, ctx), baseUrl).toString();
      const data = step.body ? deepInterpolate(step.body, ctx) : undefined;
      const headers = step.headers ? deepInterpolate(step.headers, ctx) : undefined;

      const t0 = Date.now();
      let ok = true;
      let errorKey = null;

      try {
        let status;
        let bodyStr;
        if (method === 'get') {
          // Real navigation: runs the page's JS, so analytics cookies get set.
          const response = await page.goto(url, { waitUntil: 'load', timeout: config.requestTimeoutMs || 30000 });
          status = response ? response.status() : 0;
          bodyStr = await page.content();
          // Give analytics scripts a moment to run and fire their beacon.
          if (maxPostWait > 0) await sleep(randomBetween(minPostWait, maxPostWait));
        } else {
          // API-style steps (POST login, add to cart, ...) share the context's cookies.
          const response = await api.fetch(url, { method: method.toUpperCase(), data, headers });
          status = response.status();
          bodyStr = await response.text();
        }

        const expectedStatus = step.expectStatus || [200, 201, 202, 204, 301, 302];
        const statusOk = Array.isArray(expectedStatus)
          ? expectedStatus.includes(status)
          : status === expectedStatus;

        if (!statusOk) {
          ok = false;
          errorKey = `status:${status}`;
        } else if (step.expectBodyContains) {
          if (!bodyStr.includes(step.expectBodyContains)) {
            ok = false;
            errorKey = `content-mismatch:${step.name || url}`;
          }
        }

        // extract values (e.g. CSRF token, IDs) from page/response content
        if (ok && step.extract) {
          for (const [varName, extractor] of Object.entries(step.extract)) {
            try {
              const re = new RegExp(extractor.regex);
              const m = bodyStr.match(re);
              if (m) ctx[varName] = m[extractor.group ?? 1];
            } catch (e) { /* extraction is best-effort */ }
          }
        }
      } catch (err) {
        ok = false;
        errorKey = `error:${err.code || err.message}`;
      }

      const ms = Date.now() - t0;
      recordResult({ scenarioName: scenario.name, stepName: step.name || url, ok, ms, errorKey });

      if (maxThink > 0) await sleep(randomBetween(minThink, maxThink));
    }
  }

  await context.close();
}

// ---------- Ramp-up scheduler ----------
async function run() {
  console.log(chalk.bold(`\nBrowser-mode load test: ${baseUrl}`));
  console.log(`  Virtual users : ${totalUsers} (headless ${opts.headed ? 'OFF — windows visible' : 'Chromium'})`);
  console.log(`  Duration      : ${durationSec}s (+ ${rampUpSec}s ramp-up)`);
  console.log(`  Proxies       : ${proxies.length ? `${proxies.length} (rotated per virtual user)` : 'direct connection'}`);
  console.log(`  Scenarios     : ${scenarios.map((s) => s.name).join(', ')}`);
  if (totalUsers > 50) {
    console.log(chalk.yellow('  Note: browser mode is heavy — consider 10–50 users for realistic memory/CPU use.'));
  }
  console.log('');

  const bar = new cliProgress.SingleBar({
    format: 'Progress |{bar}| {percentage}% | {value}/{total}s | requests: {requests} | errors: {failures}',
  }, cliProgress.Presets.shades_classic);

  const totalRunSec = rampUpSec + durationSec;
  bar.start(totalRunSec, 0, { requests: 0, failures: 0 });

  metrics.startTime = Date.now();
  const testEndsAt = metrics.startTime + rampUpSec * 1000 + durationSec * 1000;

  const browser = await chromium.launch({
    headless: !opts.headed,
    channel: opts.channel, // e.g. 'chrome' uses the installed Google Chrome, no browser download needed
    args: ['--disable-blink-features=AutomationControlled'], // best-effort: hide automation hints
  });

  const userPromises = [];
  const rampStepMs = totalUsers > 0 ? (rampUpSec * 1000) / totalUsers : 0;

  for (let i = 0; i < totalUsers; i++) {
    const startDelay = rampStepMs * i;
    userPromises.push(
      sleep(startDelay).then(() => runVirtualUser(browser, i, testEndsAt))
    );
  }

  const progressInterval = setInterval(() => {
    const elapsed = Math.min(totalRunSec, Math.round((Date.now() - metrics.startTime) / 1000));
    bar.update(elapsed, { requests: metrics.requests, failures: metrics.failures });
  }, 1000);

  await Promise.all(userPromises);
  await browser.close();
  clearInterval(progressInterval);
  bar.update(totalRunSec, { requests: metrics.requests, failures: metrics.failures });
  bar.stop();

  metrics.endTime = Date.now();
  printReport();
}

// ---------- Reporting ----------
function printReport() {
  const wallSec = (metrics.endTime - metrics.startTime) / 1000;
  const sorted = [...metrics.latencies].sort((a, b) => a - b);
  const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;

  console.log(chalk.bold('\n=== Results ==='));
  console.log(`Total requests : ${metrics.requests}`);
  console.log(`Successes      : ${chalk.green(metrics.successes)}`);
  console.log(`Failures       : ${metrics.failures > 0 ? chalk.red(metrics.failures) : 0} (${((metrics.failures / Math.max(1, metrics.requests)) * 100).toFixed(2)}%)`);
  console.log(`Throughput     : ${(metrics.requests / wallSec).toFixed(1)} req/s`);
  console.log('');
  console.log(chalk.bold('Latency (ms)'));
  console.log(`  min / avg / max : ${sorted[0] || 0} / ${avg.toFixed(0)} / ${sorted[sorted.length - 1] || 0}`);
  console.log(`  p50 / p90 / p95 / p99 : ${percentile(sorted, 50)} / ${percentile(sorted, 90)} / ${percentile(sorted, 95)} / ${percentile(sorted, 99)}`);

  console.log(chalk.bold('\nPer-step breakdown'));
  for (const [key, s] of Object.entries(metrics.byStep)) {
    const stepSorted = [...s.latencies].sort((a, b) => a - b);
    const failRate = ((s.failures / s.count) * 100).toFixed(1);
    console.log(`  ${key}`);
    console.log(`    requests: ${s.count}, failures: ${s.failures} (${failRate}%), p95: ${percentile(stepSorted, 95)}ms, avg: ${(stepSorted.reduce((a,b)=>a+b,0)/stepSorted.length || 0).toFixed(0)}ms`);
  }

  if (Object.keys(metrics.errorsByType).length) {
    console.log(chalk.bold('\nErrors by type'));
    for (const [k, v] of Object.entries(metrics.errorsByType)) {
      console.log(`  ${k}: ${v}`);
    }
  }

  // write machine-readable report too
  const outPath = path.join(process.cwd(), `browser-report-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    mode: 'browser', baseUrl, totalUsers, durationSec, rampUpSec,
    requests: metrics.requests, successes: metrics.successes, failures: metrics.failures,
    throughputReqPerSec: metrics.requests / wallSec,
    latency: {
      min: sorted[0] || 0, avg, max: sorted[sorted.length - 1] || 0,
      p50: percentile(sorted, 50), p90: percentile(sorted, 90),
      p95: percentile(sorted, 95), p99: percentile(sorted, 99),
    },
    byStep: Object.fromEntries(Object.entries(metrics.byStep).map(([k, s]) => {
      const ss = [...s.latencies].sort((a, b) => a - b);
      return [k, { count: s.count, failures: s.failures, p95: percentile(ss, 95) }];
    })),
    errorsByType: metrics.errorsByType,
  }, null, 2));
  console.log(chalk.dim(`\nFull JSON report written to ${outPath}\n`));
}

run().catch((err) => {
  console.error(chalk.red('Fatal error:'), err);
  process.exit(1);
});
