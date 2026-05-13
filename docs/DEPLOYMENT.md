# ConvertIQ Sync — Deployment Guide

End-to-end walkthrough for deploying to your Hostinger VPS at `31.220.50.150` (user `convertiq`, domain `www.convertiqdash.com`).

> Run every command in this guide from your **own** terminal SSH'd into the VPS. Do NOT paste credentials into the Claude chat.

---

## 0. Prerequisites checklist

- [ ] VPS provisioned (Ubuntu 22.04 or 24.04 recommended)
- [ ] DNS A record for `www.convertiqdash.com` (and apex `convertiqdash.com`) points to `31.220.50.150` — verify with `dig +short www.convertiqdash.com`
- [ ] You can SSH in: `ssh convertiq@31.220.50.150`
- [ ] `convertiq` user has sudo (test: `sudo -v`)
- [ ] You have a Boberdoo API key created with read access to partner and filter-set functions, IP-whitelisted to `31.220.50.150`
- [ ] You have the Fuego portal username and password ready
- [ ] You have an SMTP account (any provider — Mailgun, SES, Postmark, Gmail app password) for alert emails

## 1. Upload the project to the VPS

From your local machine where you have the `convertiq-sync` directory:

```bash
# Option A: rsync (recommended)
rsync -avz --exclude node_modules --exclude dist convertiq-sync/ convertiq@31.220.50.150:/tmp/convertiq-sync/

# Option B: scp a tarball
tar czf convertiq-sync.tar.gz convertiq-sync/
scp convertiq-sync.tar.gz convertiq@31.220.50.150:/tmp/
ssh convertiq@31.220.50.150 'cd /tmp && tar xzf convertiq-sync.tar.gz'
```

SSH in:

```bash
ssh convertiq@31.220.50.150
```

## 2. Run the base VPS setup

```bash
sudo bash /tmp/convertiq-sync/scripts/vps-setup.sh
```

This installs Node 20, PostgreSQL, Nginx, certbot, ufw, and all Playwright system deps. It also creates the `convertiq` system user (separate from your login user — this one runs the service), creates the database and role, and opens the firewall on 22/80/443. Safe to re-run.

When it finishes, **set the Postgres password** (it tells you to):

```bash
# Pick a strong password and remember it — you'll put it in .env
sudo -u postgres psql -c "ALTER USER convertiq WITH PASSWORD 'PUT_YOUR_STRONG_PG_PASSWORD_HERE';"
```

## 3. Move the app into place

```bash
sudo rsync -a /tmp/convertiq-sync/ /opt/convertiq-sync/
sudo chown -R convertiq:convertiq /opt/convertiq-sync
```

## 4. Generate secrets

You need two random 64-char hex strings for `SESSION_SECRET` and `WEBHOOK_SHARED_SECRET`:

```bash
echo "SESSION_SECRET=$(openssl rand -hex 32)"
echo "WEBHOOK_SHARED_SECRET=$(openssl rand -hex 32)"
```

Copy both values. The webhook secret goes into Boberdoo too (see step 9).

## 5. Create and fill in `.env`

```bash
sudo -u convertiq cp /opt/convertiq-sync/.env.example /opt/convertiq-sync/.env
sudo -u convertiq nano /opt/convertiq-sync/.env
```

Required values to fill in:

| Variable | Value |
|---|---|
| `DATABASE_URL` | `postgres://convertiq:YOUR_PG_PASSWORD@localhost:5432/convertiq_sync` |
| `SESSION_SECRET` | the first hex string from step 4 |
| `WEBHOOK_SHARED_SECRET` | the second hex string from step 4 |
| `BOBERDOO_BASE_URL` | your Boberdoo system root, e.g. `https://yourbiz.leadportal.com` |
| `BOBERDOO_API_KEY` | from Boberdoo → Settings → API Keys |
| `FUEGO_USERNAME` | your Fuego portal login |
| `FUEGO_PASSWORD` | your Fuego portal password |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | your SMTP credentials |
| `ALERT_EMAIL_RECIPIENTS` | your email |
| `SLACK_WEBHOOK_URL` | optional — leave blank to skip Slack |

Lock down permissions:

```bash
sudo chmod 600 /opt/convertiq-sync/.env
sudo chown convertiq:convertiq /opt/convertiq-sync/.env
```

## 6. Deploy

```bash
sudo bash /opt/convertiq-sync/scripts/deploy.sh
```

This runs `npm ci`, installs Playwright's Chromium binary, compiles TypeScript, runs the database migrations (which seeds the Fuego vendor and Fire Shared mapping), installs the systemd service, and starts it.

Verify it's running:

```bash
sudo systemctl status convertiq-sync
sudo journalctl -u convertiq-sync -f
# Should see: HTTP server listening on port 3000
# Ctrl+C to stop tailing logs
```

## 7. Create your dashboard admin user

```bash
cd /opt/convertiq-sync
sudo -u convertiq env $(grep -v '^#' .env | xargs -d '\n') \
  npx tsx src/scripts/create-admin.ts admin 'YOUR_DASHBOARD_PASSWORD_AT_LEAST_12_CHARS' you@yourdomain.com
```

## 8. Configure Nginx + TLS

```bash
sudo cp /opt/convertiq-sync/docker/nginx-convertiqdash.conf /etc/nginx/sites-available/convertiqdash.com
sudo ln -sf /etc/nginx/sites-available/convertiqdash.com /etc/nginx/sites-enabled/
# If a default site is in the way:
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

Get TLS certs (certbot will modify the nginx config in place):

```bash
sudo certbot --nginx -d www.convertiqdash.com -d convertiqdash.com
```

Pick option `2` to auto-redirect HTTP to HTTPS.

Visit `https://www.convertiqdash.com` — you should see the login page. Log in with the user you created in step 7.

## 9. Configure Boberdoo webhooks

In your Boberdoo system, go to **Settings → Webhooks/Notifications** and create one webhook per event below. For each:

- **URL**: `https://www.convertiqdash.com/webhooks/boberdoo/<event-slug>?secret=YOUR_WEBHOOK_SHARED_SECRET`
- **Method**: POST
- **Content-Type**: `application/json`
- **Body** (paste this exact template, Boberdoo will substitute the `%magic%` strings):

```json
{
  "filter_set_id": "%filter_set_id%",
  "filter_set_label": "%filter_set_label%",
  "partner_id": "%partner_id%",
  "partner_name": "%partner_name%",
  "is_active": "%filter_set_status%",
  "balance": "%account_balance%"
}
```

Subscribe these events (event-slug in the URL can be anything — it's just used for audit log labeling):

| Event in Boberdoo | URL slug suggestion |
|---|---|
| Filter Set Updated | `filter-set-updated` |
| Partner account activated | `account-activated` |
| Partner account deactivated | `account-deactivated` |
| Balance restored from negative | `balance-restored` |
| Broker transaction failed | `transaction-failed` |
| Daily limit reached | `daily-limit` |
| Monthly max reached | `monthly-max` |

After saving each one, send a test from Boberdoo. In the dashboard's **Audit Log** tab you should see "Received <event-type>" entries within seconds.

## 10. Test the Fuego adapter

While dry-run mode is still ON (default), exercise the adapter:

```bash
cd /opt/convertiq-sync
# Read current state of all sources visible in the portal
sudo -u convertiq env $(grep -v '^#' .env | xargs -d '\n') PLAYWRIGHT_HEADLESS=true \
  npx tsx src/scripts/test-fuego.ts read

# Toggle to paused
sudo -u convertiq env $(grep -v '^#' .env | xargs -d '\n') PLAYWRIGHT_HEADLESS=true \
  npx tsx src/scripts/test-fuego.ts paused

# Toggle back to active
sudo -u convertiq env $(grep -v '^#' .env | xargs -d '\n') PLAYWRIGHT_HEADLESS=true \
  npx tsx src/scripts/test-fuego.ts active
```

The `read` output should include `Dozer Health - Shared Health Leads` with its current state. If you don't see it, the portal source label in the database doesn't exactly match what Fuego shows — update `vendor_sources.portal_source_name` to match exactly (the dashboard Sources tab shows what's configured).

## 11. Hydrate initial buyer state

```bash
cd /opt/convertiq-sync
sudo -u convertiq env $(grep -v '^#' .env | xargs -d '\n') npm run hydrate
```

This pulls the current partner balances and filter set statuses from Boberdoo's API. If the API functions aren't available on your install, the script will tell you — in that case, webhooks alone will populate the data over time, or you can SQL-insert known state into `buyer_filter_sets` manually.

## 12. Run for a few days in dry-run

Watch the dashboard. The **Demand** tab shows what the engine *would* do. The **Audit Log** shows every webhook received and every dry-run action. When you're satisfied the decisions match your intent, flip the **Dry Run** toggle OFF and the system goes live.

## Operational commands

```bash
# Restart service
sudo systemctl restart convertiq-sync

# View live logs
sudo journalctl -u convertiq-sync -f

# Tail app log
sudo tail -f /var/log/convertiq-sync/app.log

# Deploy code update
cd /opt/convertiq-sync
git pull   # or rsync new files
sudo bash scripts/deploy.sh   # idempotent, safe to re-run

# Backup database
sudo -u postgres pg_dump convertiq_sync | gzip > /home/convertiq/backup-$(date +%F).sql.gz
```

## Adding the other 2 Boberdoo vendors

Once Fuego is working, the two other Boberdoo-based vendor portals should be quick wins because they share the underlying DOM structure. For each:

1. Provide the portal URL (e.g. `vendorname.leadportal.com`)
2. Provide a screen recording of the pause/unpause flow (to confirm any UI differences)
3. We'll add a new adapter class (mostly a clone of `fuego.ts` with different base URL and source labels)
4. Register it in `src/integrations/vendors/registry.ts`
5. Add the vendor and sources to the database, plus filter-set mappings, via the dashboard or SQL

For non-Boberdoo vendors, each needs a custom adapter — same interface, different selectors. Plan ~1-2 hours of adapter work per vendor once we have a screen recording.

## Troubleshooting

**Service won't start**: `sudo journalctl -u convertiq-sync -n 100`. Most common: bad `DATABASE_URL` (wrong password) or missing required env var.

**Login page loads but credentials don't work**: re-run the `create-admin` script — it upserts the user.

**Webhook 401**: secret mismatch between Boberdoo and `.env`.

**Webhook 200 but data not showing**: check the **Audit Log** for "Could not normalize" — your Boberdoo's magic-string keys may differ. Open the **webhook_events** table to see raw payloads: `sudo -u postgres psql convertiq_sync -c "SELECT event_type, payload FROM webhook_events ORDER BY id DESC LIMIT 5;"`

**Fuego adapter fails to find login fields**: portal may have a custom theme. SSH in and run `test-fuego.ts read` with `PLAYWRIGHT_HEADLESS=false` to watch what happens — but only if you have X-forwarding / VNC. Otherwise, share the login page's HTML and we'll adjust the selectors.

**Vendor marked `in_error_state`**: after 10 failed retries, the engine pauses just that vendor. Click "Clear Error" on the Sources tab in the dashboard after fixing the underlying issue.
