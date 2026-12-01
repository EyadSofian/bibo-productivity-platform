#!/usr/bin/env sh
# Generates a throwaway CA and an LDAP server certificate (SAN localhost,
# 127.0.0.1, openldap) for the local enterprise test environment, plus an
# unrelated "rogue" CA used to prove certificate verification fails closed.
set -eu
out="${1:-$(dirname "$0")/certs}"
mkdir -p "$out"
cd "$out"
[ -f ca.crt ] && [ -f ldap.crt ] && exit 0
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=BiBo Test CA" -keyout ca.key -out ca.crt >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout ldap.key -out ldap.csr >/dev/null 2>&1
printf "subjectAltName=DNS:localhost,DNS:openldap,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" > ext.cnf
openssl x509 -req -in ldap.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile ext.cnf -out ldap.crt >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Rogue CA" -keyout rogue.key -out rogue.crt >/dev/null 2>&1
chmod 644 ldap.key ldap.crt ca.crt
echo "certificates written to $out"
