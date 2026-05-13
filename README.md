# ConvertIQ Sync

Vendor portal state-sync engine for Boberdoo-based lead distribution. Bridges your Boberdoo system (buyers / filter sets) to upstream vendor portals (Fuego, etc.) so that vendor sources are automatically paused or unpaused based on real-time buyer demand and funding.

## What it does

- Listens to Boberdoo webhooks (filter-set state, partner state, balance, daily/monthly caps)
- Maintains a real-time picture of buyer demand per **Filter Set Label**
- Resolves each Filter Set Label to one or more **vendor sources** via a mapping table
- For each vendor source, evaluates: *is at least one mapped buyer active AND funded AND not capped?*
- Drives vendor portals via headless-browser automation (Playwright) to keep them in sync
- Provides a dashboard at `https://www.convertiqdash.com` with status, manual overrides, kill switch, audit log

## Architecture

```
                                  ┌──────────────────────────────────┐
   Boberdoo  ──webhooks──▶        │   ConvertIQ Sync (Node + Postgres)│
   Boberdoo  ──poll (API)──▶      │                                  │
                                  │   ┌─────────────┐                │
                                  │   │ Demand engine│                │
                                  │   └──────┬──────┘                │
                                  │          │ changes               │
                                  │          ▼                       │
                                  │   ┌─────────────┐                │
                                  │   │Sync executor│──Playwright───▶│──▶ Fuego portal
                                  │   └─────────────┘                │──▶ Other vendor portals (future)
                                  │                                  │
                                  │   Dashboard (express + html)     │◀── you (browser)
                                  └──────────────────────────────────┘
```

## Quick deploy

```bash
# On a fresh Ubuntu 22.04 / 24.04 VPS, as a sudoer:
git clone <your-repo> /tmp/convertiq-sync   # or rsync the files in
sudo bash /tmp/convertiq-sync/scripts/vps-setup.sh
sudo rsync -a /tmp/convertiq-sync/ /opt/convertiq-sync/
sudo chown -R convertiq:convertiq /opt/convertiq-sync
sudo -u convertiq cp /opt/convertiq-sync/.env.example /opt/convertiq-sync/.env
sudo -u convertiq nano /opt/convertiq-sync/.env       # fill in all CHANGE_ME values
sudo chmod 600 /opt/convertiq-sync/.env

# Set postgres password (must match DATABASE_URL in .env)
sudo -u postgres psql -c "ALTER USER convertiq WITH PASSWORD 'YOUR_STRONG_PASSWORD';"

# Build, migrate, install systemd, start
sudo bash /opt/convertiq-sync/scripts/deploy.sh

# Create the first admin user
cd /opt/convertiq-sync
sudo -u convertiq npx tsx src/scripts/create-admin.ts admin 'a_long_strong_password' you@yourdomain.com

# Configure nginx + TLS
sudo cp /opt/convertiq-sync/docker/nginx-convertiqdash.conf /etc/nginx/sites-available/convertiqdash.com
sudo ln -sf /etc/nginx/sites-available/convertiqdash.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d www.convertiqdash.com -d convertiqdash.com
```

See `docs/DEPLOYMENT.md` for the long-form guide.

## Boberdoo webhook setup

In your Boberdoo system at Settings → Webhooks/Notifications, create webhooks pointing to:

```
https://www.convertiqdash.com/webhooks/boberdoo/<event-type>?secret=YOUR_WEBHOOK_SHARED_SECRET
```

Notification Type: **Post** with `Content-Type: application/json`. Include these magic strings in the JSON body (names map to either snake_case or camelCase variants — the receiver normalizes both):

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

Events to subscribe (event-type can be anything you want in the URL path — it's just for logging):
- Filter Set Updated → `/webhooks/boberdoo/filter-set-updated`
- Account activated / deactivated → `/webhooks/boberdoo/account-status`
- Account activated from negative balance → `/webhooks/boberdoo/balance-restored`
- Broker transaction failed → `/webhooks/boberdoo/transaction-failed`
- Daily limit reached → `/webhooks/boberdoo/daily-limit`
- Monthly max spend reached → `/webhooks/boberdoo/monthly-max`

## Testing the Fuego adapter

```bash
# From the VPS, as convertiq user:
cd /opt/convertiq-sync
sudo -u convertiq env $(cat .env | grep -v '^#' | xargs) PLAYWRIGHT_HEADLESS=true npx tsx src/scripts/test-fuego.ts read
sudo -u convertiq env $(cat .env | grep -v '^#' | xargs) PLAYWRIGHT_HEADLESS=true npx tsx src/scripts/test-fuego.ts active
sudo -u convertiq env $(cat .env | grep -v '^#' | xargs) PLAYWRIGHT_HEADLESS=true npx tsx src/scripts/test-fuego.ts paused
```

## Dry run mode

The dashboard has a **Dry Run** toggle. When ON, the system logs every action it WOULD take but does not actually click anything in vendor portals. Recommended for the first few days while you verify the logic matches your intent.

## Adding a new vendor

1. Create a new adapter class in `src/integrations/vendors/<vendor>.ts` implementing `VendorAdapter`.
2. Register it in `src/integrations/vendors/registry.ts`.
3. Add the vendor + sources to the database via the dashboard (or SQL).
4. Add filter set mappings.

For Boberdoo-based vendor portals, you can subclass / mostly-clone `FuegoAdapter` — the page structure should be similar.

## Files

```
src/
├── api/                  HTTP API routes (auth, dashboard, server)
├── core/                 Demand engine, sync executor
├── db/                   Postgres pool, types, audit logging
├── integrations/
│   ├── boberdoo/         Boberdoo API client
│   └── vendors/          Vendor portal adapters (Fuego)
├── jobs/                 Background poller
├── webhooks/             Boberdoo webhook receiver
├── dashboard/            Static HTML/JS dashboard
├── scripts/              Test, hydrate, create-admin
├── utils/                Logger, notifications
├── config.ts             Environment loader
└── index.ts              Entry point
migrations/               Database migrations
scripts/                  VPS setup, deploy
docker/                   Systemd service, nginx config
```
