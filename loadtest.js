#!/usr/bin/env node
/**
 * Virtual-user load tester.
 *
 * Simulates many concurrent "users" each running a multi-step scenario
 * (e.g. load homepage -> log in -> view product -> add to cart -> checkout),
 * with cookies/session persisted per virtual user, just like a real browser
 * session. Reports latency percentiles, error rates, and throughput.
 *
 * Usage:
 *   node loadtest.js --config config.json
 *   node loadtest.js --config config.json --users 2000 --duration 60 --ramp-up 20
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { Command } = require('commander');
const axios = require('axios');
const { CookieJar } = require('tough-cookie');
const { HttpCookieAgent, HttpsCookieAgent, createCookieAgent } = require('http-cookie-agent/http');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const cliProgress = require('cli-progress');
const chalk = require('chalk');

// ---------- CLI ----------
const program = new Command();
program
  .requiredOption('-c, --config <path>', 'path to scenario config JSON')
  .option('-u, --users <n>', 'override concurrent virtual users', parseInt)
  .option('-d, --duration <seconds>', 'override test duration in seconds', parseInt)
  .option('-r, --ramp-up <seconds>', 'override ramp-up period in seconds', parseInt)
  .option('-b, --base-url <url>', 'override baseUrl in config')
  .option('--proxies <list>', 'comma-separated proxy URLs, rotated per virtual user (e.g. http://user:pass@host:port,socks5://host:port)')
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
const thinkTimeMs = config.thinkTimeMs || [200, 800]; // [min, max] random pause between steps
const scenarios = config.scenarios;

if (!baseUrl) throw new Error('config.baseUrl is required');
if (!scenarios || !scenarios.length) throw new Error('config.scenarios must be a non-empty array');

// ---------- Proxies ----------
// Each virtual user gets one proxy (round-robin) and keeps it for its whole
// session, so all of that user's steps come from the same IP — which is what
// makes the site's analytics count them as a distinct visitor.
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

// Agent options shared by every virtual user's cookie-aware agent.
// keepAlive + high maxSockets let Node handle thousands of concurrent
// connections efficiently instead of opening/closing sockets per request.
const agentOpts = { keepAlive: true, maxSockets: Infinity };
const httpsAgentOpts = { ...agentOpts, rejectUnauthorized: config.rejectUnauthorized !== false };

// Cookie-aware agents. Without a proxy these wrap Node's http/https agents;
// with a proxy they wrap the proxy agents, so each virtual user keeps its own
// cookie jar *and* exits through its own IP.
const HttpCookieProxyAgent = createCookieAgent(HttpProxyAgent);
const HttpsCookieProxyAgent = createCookieAgent(HttpsProxyAgent);
const SocksCookieProxyAgent = createCookieAgent(SocksProxyAgent);

function buildAgents(jar, proxyUrl) {
  if (proxyUrl) {
    const protocol = new URL(proxyUrl).protocol;
    // A SOCKS proxy tunnels both plain and TLS traffic, so one agent covers both.
    if (protocol.startsWith('socks')) {
      const agent = new SocksCookieProxyAgent(proxyUrl, { cookies: { jar }, ...agentOpts });
      return { httpAgent: agent, httpsAgent: agent };
    }
    return {
      httpAgent: new HttpCookieProxyAgent(proxyUrl, { cookies: { jar }, ...agentOpts }),
      httpsAgent: new HttpsCookieProxyAgent(proxyUrl, { cookies: { jar }, ...httpsAgentOpts }),
    };
  }
  return {
    httpAgent: new HttpCookieAgent({ cookies: { jar }, ...agentOpts }),
    httpsAgent: new HttpsCookieAgent({ cookies: { jar }, ...httpsAgentOpts }),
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
async function runVirtualUser(userId, stopAt) {
  const jar = new CookieJar();
  const proxyUrl = proxies.length ? proxies[userId % proxies.length] : undefined;
  const { httpAgent, httpsAgent } = buildAgents(jar, proxyUrl);
  const client = axios.create({
    baseURL: baseUrl,
    withCredentials: true,
    timeout: config.requestTimeoutMs || 15000,
    httpAgent,
    httpsAgent,
    validateStatus: () => true, // we handle status checks ourselves
    headers: { 'User-Agent': `LoadTester-VU-${userId}` },
  });

  while (Date.now() < stopAt) {
    const scenario = pickScenario();
    const ctx = { userId }; // per-run variable store for extracted values

    for (const step of scenario.steps) {
      if (Date.now() >= stopAt) break;

      const method = (step.method || 'GET').toLowerCase();
      const url = interpolate(step.path, ctx);
      const data = step.body ? deepInterpolate(step.body, ctx) : undefined;
      const headers = step.headers ? deepInterpolate(step.headers, ctx) : undefined;

      const t0 = Date.now();
      let ok = true;
      let errorKey = null;
      let response = null;

      try {
        response = await client.request({ method, url, data, headers });
        const expectedStatus = step.expectStatus || [200, 201, 202, 204, 301, 302];
        const statusOk = Array.isArray(expectedStatus)
          ? expectedStatus.includes(response.status)
          : response.status === expectedStatus;

        if (!statusOk) {
          ok = false;
          errorKey = `status:${response.status}`;
        } else if (step.expectBodyContains) {
          const bodyStr = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
          if (!bodyStr.includes(step.expectBodyContains)) {
            ok = false;
            errorKey = `content-mismatch:${step.name || url}`;
          }
        }

        // extract values (e.g. CSRF token, IDs) from response for later steps
        if (ok && step.extract) {
          for (const [varName, extractor] of Object.entries(step.extract)) {
            try {
              const bodyStr = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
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

      const [minThink, maxThink] = thinkTimeMs;
      if (maxThink > 0) await sleep(randomBetween(minThink, maxThink));
    }
  }
}

// ---------- Ramp-up scheduler ----------
async function run() {
  console.log(chalk.bold(`\nLoad test: ${baseUrl}`));
  console.log(`  Virtual users : ${totalUsers}`);
  console.log(`  Duration      : ${durationSec}s (+ ${rampUpSec}s ramp-up)`);
  console.log(`  Proxies       : ${proxies.length ? `${proxies.length} (rotated per virtual user)` : 'direct connection'}`);
  console.log(`  Scenarios     : ${scenarios.map((s) => s.name).join(', ')}\n`);

  const bar = new cliProgress.SingleBar({
    format: 'Progress |{bar}| {percentage}% | {value}/{total}s | requests: {requests} | errors: {failures}',
  }, cliProgress.Presets.shades_classic);

  const totalRunSec = rampUpSec + durationSec;
  bar.start(totalRunSec, 0, { requests: 0, failures: 0 });

  metrics.startTime = Date.now();
  const testEndsAt = metrics.startTime + rampUpSec * 1000 + durationSec * 1000;

  const userPromises = [];
  const rampStepMs = totalUsers > 0 ? (rampUpSec * 1000) / totalUsers : 0;

  for (let i = 0; i < totalUsers; i++) {
    const startDelay = rampStepMs * i;
    userPromises.push(
      sleep(startDelay).then(() => runVirtualUser(i, testEndsAt))
    );
  }

  const progressInterval = setInterval(() => {
    const elapsed = Math.min(totalRunSec, Math.round((Date.now() - metrics.startTime) / 1000));
    bar.update(elapsed, { requests: metrics.requests, failures: metrics.failures });
  }, 1000);

  await Promise.all(userPromises);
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
  const outPath = path.join(process.cwd(), `report-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    baseUrl, totalUsers, durationSec, rampUpSec,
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
