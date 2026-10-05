#!/usr/bin/env sh
# make-certs.sh: the local CA and the fuuz-proxy server cert, with SANs for every name the gateway
# builds. Run from docker/:  sh fuuz-proxy/make-certs.sh
#
# The names come from the same .env values the compose aliases, the Caddyfile and the netctl cut use:
#   FUUZ_PAIR_HOST     (default react-in-fuuz.tail6b370b.ts.net)   -> api.<it>
#   FUUZ_UPSTREAM_API  (default api-react-in-fuuz.tail6b370b.ts.net) -> api.<it>
#   FUUZ_INTERNAL_HOST (default react-in-fuuz.mfgx.localhost)      -> <it> and api.<it>
# The CA is made once and kept, so the gateway's trust (NODE_EXTRA_CA_CERTS=ca.pem) survives a
# re-issue. The server cert is re-issued on every run, so re-run it after changing any of those
# values, then recreate fuuz-proxy. Keys stay in fuuz-proxy/certs/ (gitignored and dockerignored):
# never commit or copy them.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
env_file="$here/../.env"
# read only the variables we need from .env (no `source`: .env may hold values that are not shell-safe)
val() { [ -f "$env_file" ] && sed -n "s/^$1=//p" "$env_file" | tail -1 | tr -d '\r' || true; }
PAIR=${FUUZ_PAIR_HOST:-$(val FUUZ_PAIR_HOST)};          PAIR=${PAIR:-react-in-fuuz.tail6b370b.ts.net}
UPAPI=${FUUZ_UPSTREAM_API:-$(val FUUZ_UPSTREAM_API)};   UPAPI=${UPAPI:-api-react-in-fuuz.tail6b370b.ts.net}
INTERNAL=${FUUZ_INTERNAL_HOST:-$(val FUUZ_INTERNAL_HOST)}; INTERNAL=${INTERNAL:-react-in-fuuz.mfgx.localhost}

names="api.$PAIR api.$UPAPI api.$INTERNAL $INTERNAL"
san=$(for n in $names; do printf 'DNS:%s,' "$n"; done | sed 's/,$//')

mkdir -p "$here/certs"
cd "$here/certs"
umask 077
if [ ! -f ca.pem ] || [ ! -f ca-key.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout ca-key.pem -out ca.pem \
    -subj "/CN=plant-sim fuuz-proxy local CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  echo "made local CA: certs/ca.pem"
else
  echo "keeping existing CA: certs/ca.pem"
fi
openssl req -newkey rsa:2048 -nodes -keyout key.pem -out cert.csr -subj "/CN=api.$PAIR" 2>/dev/null
printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$san" > san.ext
openssl x509 -req -in cert.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 825 -out cert.pem -extfile san.ext 2>/dev/null
rm -f cert.csr
chmod 644 ca.pem cert.pem   # readable by the containers; keys stay 600
openssl verify -CAfile ca.pem cert.pem
echo "SANs: $san"
