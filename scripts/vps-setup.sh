#!/usr/bin/env bash
#
# ConvertIQ Sync - VPS Setup Script (Ubuntu 22.04 / 24.04)
#
# Run this script ONCE on a fresh Ubuntu VPS as a sudoer.
# It is idempotent: safe to re-run.
#
# What it does:
#   1. Installs Node.js 20, PostgreSQL, Nginx, certbot, ufw
#   2. Installs Playwright system dependencies
#   3. Creates the 'convertiq' system user and directories
#   4. Creates the PostgreSQL database and user
#   5. Configures the firewall (allow 22, 80, 443)
#
# After this:
#   - Clone/copy the app to /opt/convertiq-sync
#   - Fill in /opt/convertiq-sync/.env
#   - Run scripts/deploy.sh

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Re-running with sudo..."
  exec sudo bash "$0" "$@"
fi

echo "==> Updating apt"
apt-get update
apt-get upgrade -y

echo "==> Installing prerequisites"
apt-get install -y curl ca-certificates gnupg lsb-release ufw nginx certbot python3-certbot-nginx postgresql postgresql-contrib

echo "==> Installing Node.js 20"
if ! command -v node >/dev/null || [[ "$(node -v)" != v20.* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "Node version: $(node -v)"

echo "==> Installing Playwright system dependencies"
# Playwright provides these as runtime deps for Chromium
apt-get install -y \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libdbus-1-3 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
  libasound2 libpango-1.0-0 libcairo2 libatspi2.0-0 fonts-liberation \
  || apt-get install -y libasound2t64 # 24.04 transitional package name

echo "==> Creating convertiq system user"
if ! id convertiq >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash convertiq
fi

echo "==> Creating directories"
mkdir -p /opt/convertiq-sync
mkdir -p /var/log/convertiq-sync
mkdir -p /var/lib/convertiq-sync/playwright
chown -R convertiq:convertiq /opt/convertiq-sync /var/log/convertiq-sync /var/lib/convertiq-sync

echo "==> Setting up PostgreSQL"
sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='convertiq'" | grep -q 1 || \
  sudo -u postgres createuser convertiq
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='convertiq_sync'" | grep -q 1 || \
  sudo -u postgres createdb -O convertiq convertiq_sync
echo
echo "==> Postgres user 'convertiq' exists. SET A PASSWORD NOW:"
echo "Run this command to set the password, then put it into .env as DATABASE_URL:"
echo
echo "  sudo -u postgres psql -c \"ALTER USER convertiq WITH PASSWORD 'STRONG_PASSWORD_HERE';\""
echo

echo "==> Configuring firewall"
ufw --force enable
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw status

echo "==> Done with base setup."
cat <<'EOF'

NEXT STEPS:
1. Set the postgres password (see above)
2. Copy the app source to /opt/convertiq-sync (rsync or git clone)
3. Create /opt/convertiq-sync/.env from .env.example
4. Run /opt/convertiq-sync/scripts/deploy.sh
5. Configure nginx:
     sudo cp /opt/convertiq-sync/docker/nginx-convertiqdash.conf /etc/nginx/sites-available/convertiqdash.com
     sudo ln -sf /etc/nginx/sites-available/convertiqdash.com /etc/nginx/sites-enabled/
     sudo nginx -t && sudo systemctl reload nginx
     sudo certbot --nginx -d www.convertiqdash.com -d convertiqdash.com
EOF
