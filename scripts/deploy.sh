#!/usr/bin/env bash
#
# ConvertIQ Sync - App Deployment Script
#
# Run this from /opt/convertiq-sync after copying source files and creating .env.
# This script:
#   1. Installs npm dependencies
#   2. Installs Playwright Chromium
#   3. Builds TypeScript -> dist/
#   4. Runs database migrations
#   5. Installs and enables the systemd service
#
# Re-run after any code update. Safe to run repeatedly.

set -euo pipefail

cd /opt/convertiq-sync

if [[ ! -f .env ]]; then
  echo "ERROR: /opt/convertiq-sync/.env does not exist. Create it from .env.example first."
  exit 1
fi

# Ensure correct ownership
sudo chown -R convertiq:convertiq /opt/convertiq-sync

echo "==> Installing npm dependencies"
sudo -u convertiq npm ci --omit=dev=false

echo "==> Installing Playwright Chromium"
sudo -u convertiq npx playwright install chromium

echo "==> Building TypeScript"
sudo -u convertiq npm run build

echo "==> Running database migrations"
# Load DATABASE_URL from .env
set -a; source .env; set +a
sudo -u convertiq env DATABASE_URL="$DATABASE_URL" npx node-pg-migrate -m migrations up

echo "==> Installing systemd service"
sudo cp docker/convertiq-sync.service /etc/systemd/system/convertiq-sync.service
sudo systemctl daemon-reload
sudo systemctl enable convertiq-sync.service
sudo systemctl restart convertiq-sync.service

sleep 2
sudo systemctl status convertiq-sync.service --no-pager || true

echo
echo "==> Deployment complete."
echo "Tail logs with:   sudo journalctl -u convertiq-sync -f"
echo "                  tail -f /var/log/convertiq-sync/app.log"
