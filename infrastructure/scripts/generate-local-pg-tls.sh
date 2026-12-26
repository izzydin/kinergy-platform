#!/usr/bin/env bash
set -euo pipefail

# Local-only self-signed TLS certificate generator for docker-compose.production.local.yml.
# Never commit generated private keys or use these certificates outside local verification.

TLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../docker" && pwd)/.local-tls"
mkdir -p "$TLS_DIR"

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TLS_DIR/server.key" \
  -out "$TLS_DIR/server.crt" \
  -days 7 \
  -subj "/CN=postgres" \
  -addext "subjectAltName=DNS:postgres,DNS:localhost,IP:127.0.0.1"

chmod 600 "$TLS_DIR/server.key"
chmod 644 "$TLS_DIR/server.crt"
echo "Generated local-only PostgreSQL TLS certificate in $TLS_DIR"
