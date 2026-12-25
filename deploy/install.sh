#!/bin/bash
# 최초 1회: sudo bash deploy/install.sh
set -euo pipefail
cd "$(dirname "$0")"
SITE=tools.nanu.ly

install -m 644 nanuly-tools.service /etc/systemd/system/nanuly-tools.service
systemctl daemon-reload
systemctl enable nanuly-tools
systemctl restart nanuly-tools
for _ in $(seq 30); do curl -fso /dev/null http://127.0.0.1:3100/ko && break; sleep 0.5; done
curl -fso /dev/null http://127.0.0.1:3100/ko || { journalctl -u nanuly-tools -n 30 --no-pager; exit 1; }

# 이미 있는 vhost는 덮어쓰지 않음
[ -e /etc/apache2/sites-available/$SITE.conf ] || install -m 644 $SITE.conf /etc/apache2/sites-available/
a2ensite $SITE
apache2ctl configtest
systemctl reload apache2

certbot --apache -d $SITE --redirect
curl -sS --resolve "$SITE:443:222.122.47.156" -o /dev/null -w "https://$SITE/ko -> %{http_code}\n" https://$SITE/ko
