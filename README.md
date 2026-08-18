# Node.js Load Tester (virtual-user flow simulation)

Simulates many concurrent "virtual users," each running a realistic multi-step
flow (browse → log in → view product → add to cart → checkout) with its own
cookie/session, just like real visitors. Reports throughput, latency
percentiles, and error rates so you can find your site's breaking point.

## 1. Setup

```bash
npm install
cp config.example.json config.json
```

Edit `config.json`:
- `baseUrl`: your site
- `scenarios`: the flows to simulate (see comments below)
- `users`, `durationSeconds`, `rampUpSeconds`: load shape

## 2. Run

```bash
node loadtest.js --config config.json --i-own-this-site
```

CLI flags override the config file:

```bash
node loadtest.js --config config.json \
  --users 5000 --duration 120 --ramp-up 60 \
  --base-url https://staging.your-site.example.com \
  --proxies "http://user:pass@host1:8080,http://user:pass@host2:8080" \
  --i-own-this-site
```

`--i-own-this-site` is required on every run — it's a deliberate guardrail so
this can't be casually pointed at a domain you don't control.

## 3. Simulating distinct visitors (proxy rotation)

Site analytics usually show load-test traffic as a single "unique visitor"
because every request comes from your machine's one IP address, and the bot
never runs JavaScript so no analytics cookie (like Google's `_ga`) is ever set.
To make each virtual user look like a genuinely different visitor, route them
through different proxy IPs:

```json
"proxies": [
  "http://user:pass@proxy1.example.com:8080",
  "http://user:pass@proxy2.example.com:8080",
  "socks5://user:pass@proxy3.example.com:1080"
]
```

Or override on the command line (comma-separated):

```bash
node loadtest.js --config config.json \
  --users 500 --duration 120 --ramp-up 60 \
  --proxies "http://user:pass@host1:8080,http://user:pass@host2:8080" \
  --i-own-this-site
```

How it works:

- Each virtual user is assigned one proxy (round-robin) and keeps it for its
  whole session, so all of that visitor's page views come from the same IP —
  exactly how a real visitor behaves.
- Supported proxy protocols: `http`, `https`, `socks`, `socks4`, `socks4a`,
  `socks5`, `socks5h`. Username/password go in the URL.
- To see N distinct unique visitors you need roughly N distinct IPs in your
  proxy list; more users than proxies just means IPs get reused.
- Free/open proxies are slow and unreliable — many will time out or block,
  which shows up as errors in the report. For realistic results use a paid
  residential or datacenter proxy pool sized to your concurrency.
- Cookie/session isolation per virtual user still applies on top of IP
  rotation, so login flows keep working per user.

Still only ever point this at domains you own — that's what `--i-own-this-site`
is for.

## 4. Writing scenarios

Each scenario is a named, weighted flow made of `steps`. Weight controls how
often that scenario is picked relative to others (e.g. most visitors just
browse; fewer complete a purchase).

```json
{
  "name": "login_and_purchase",
  "weight": 3,
  "steps": [
    { "name": "login_page", "method": "GET", "path": "/login",
      "extract": { "csrfToken": { "regex": "name=\"csrf_token\" value=\"([^\"]+)\"" } } },
    { "name": "login_submit", "method": "POST", "path": "/login",
      "body": "email=...&csrf_token={{csrfToken}}",
      "expectStatus": [200, 302] }
  ]
}
```

- `extract` pulls a value out of a response (e.g. a CSRF token) with a regex
  and stores it on that virtual user's context.
- `{{varName}}` in a later step's `path`/`body`/`headers` gets substituted
  with the extracted value.
- `expectStatus` / `expectBodyContains` mark a step as failed (and logged) if
  the response doesn't match — this is what gives you "functionality"
  checking, not just raw throughput.
- Cookies (session IDs, auth tokens) persist automatically per virtual user
  across all steps in a run, same as a browser.

## 5. Reading results

The console prints a live progress bar, then a summary:
- Overall throughput (req/s) and error rate
- Latency min/avg/max and p50/p90/p95/p99
- Per-step breakdown (which specific page/action is slow or failing)
- Error counts grouped by type (status code or connection error)

A full JSON report (`report-<timestamp>.json`) is also written for you to
diff between runs or feed into a dashboard.

## 6. Running "thousands" of virtual users responsibly

A few things matter once you go beyond a few hundred concurrent users:

- **Run it near your infra, not from a laptop on home wifi.** At thousands of
  concurrent connections, *your* machine's bandwidth/file-descriptor limits
  become the bottleneck before your server's does. A small cloud VM (in the
  same region as your site) gives you a cleaner, more accurate test.
- **Raise OS file-descriptor limits** on the machine running the test:
  `ulimit -n 65535` (Linux/macOS) before running, since each virtual user can
  hold an open socket.
- **Ramp up, don't spike.** Use `rampUpSeconds` so load increases gradually —
  this mirrors real traffic growth and makes it much easier to see *where*
  things start degrading, rather than everything failing at once.
- **Warn your host/CDN/WAF first if relevant.** Cloudflare, AWS, and similar
  providers may flag a sudden spike in traffic to your own domain as an
  attack and start blocking it (which will look like your site "failing"
  when it's actually just their protection working). If you're on shared or
  managed hosting, check your provider's load-testing policy — some require
  advance notice.
- **Test against staging first** if you have it, especially for the
  login/purchase flow, so you're not creating thousands of test orders or
  accounts in production. If you must test in production, use dedicated test
  accounts/products you can easily clean up afterward.
- **Only ever point this at domains you own or have explicit permission to
  test.** That's what `--i-own-this-site` is there to make you confirm.

## 7. Browser mode (real visitors — cookies & fingerprints)

Plain HTTP load testing doesn't run JavaScript, so analytics cookies are never
set and every request comes from one IP — a counter that tracks unique
visitors via cookies and browser/device fingerprinting will lump all traffic
into a single "unique visitor". For that case, use the Playwright-based
browser mode:

```bash
node playwright-loadtest.js --config config.json --users 20 --duration 60 --ramp-up 30 --i-own-this-site
```

How it differs from `loadtest.js`:

- Each virtual user is a real headless Chromium context that runs the page's
  JavaScript, so analytics cookies get set exactly like a real visitor's.
- The per-visitor device fingerprint is randomized and stays consistent for
  the user's whole session: User-Agent, screen size, timezone, language, color
  scheme, and device scale factor. Cookie + fingerprinting counters will count
  each user as a distinct visitor.
- GET steps are real page navigations; POST steps (login, add to cart, ...)
  go through the same cookie jar via the context's API client.
- Same config file (`config.json`) and report format as the HTTP runner
  (reports are written as `browser-report-<timestamp>.json`).
- Proxies work the same way (`proxies` in config or `--proxies`) and are worth
  adding if the site also uses IP signals.
- Pass `--headed` to watch the browser windows (useful for debugging).

Trade-offs:

- Headless browsers are heavy: roughly 150–200 MB per context. Keep
  concurrency in the tens of users (10–50); don't use this for
  thousands-of-users throughput testing — that's what `loadtest.js` is for.
- First run needs a browser. Either download the bundled one once:

  ```bash
  npx playwright install chromium
  ```

  or use the browser you already have installed — pass `--channel chrome`
  (or `msedge`) and no download is needed.

- Hardware-level fingerprint signals (canvas, WebGL, fonts) come from your
  machine and are identical across every context, so a serious anti-fraud
  fingerprinting service could still group them. Cookie + software-fingerprint
  counters (typical WordPress analytics plugins) will see distinct users.

## Files

- `loadtest.js` — the HTTP test runner
- `playwright-loadtest.js` — the browser-mode runner (real JS + device fingerprints)
- `config.example.json` — example scenario config (copy to `config.json`)
- `package.json` — dependencies (axios, tough-cookie, commander, cli-progress, chalk, playwright)


## Command to start and run the bot 

node loadtest.js --config config.json --users 200 --duration 60 --ramp-up 30 --i-own-this-site

## For Playwright 
