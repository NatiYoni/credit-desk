#!/usr/bin/env bash
# Makes a throwaway certificate authority and a MySQL server certificate, for tests and the local cluster.
# Usage: scripts/dev-certs.sh DIRECTORY
set -euo pipefail
dir=$1
mkdir -p "$dir"
cd "$dir"
[[ -f server.pem ]] && exit 0

openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj '/CN=credit-desk local CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' \
  -keyout ca-key.pem -out ca.pem 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj '/CN=mysql' -keyout server-key.pem -out server.csr 2>/dev/null
openssl x509 -req -in server.csr -days 30 -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out server.pem \
  -extfile <(echo 'subjectAltName=DNS:mysql,DNS:localhost,IP:127.0.0.1') 2>/dev/null
rm ca-key.pem server.csr ca.srl
