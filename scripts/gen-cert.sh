#!/usr/bin/env bash
# 生成本地自签 HTTPS 证书（CA + 服务器证书），供手机信任后用语音输入。
# 零 npm 依赖，用系统 openssl（Git Bash 自带）。重跑会覆盖旧证书。
# 用法（在项目根）：bash scripts/gen-cert.sh
set -e
export MSYS2_ARG_CONV_EXCL="*"   # 防止 Git Bash 把 -subj "/CN=..." 转成 Windows 路径
cd "$(dirname "$0")/.."
mkdir -p certs

# 收集所有非内网 IPv4（含虚拟网卡——手机可能连其中任一 IP）
IPS=$(node -e "const os=require('os');const o=[];for(const n of Object.values(os.networkInterfaces()))for(const i of (n||[]))if(i&&!i.internal&&i.family==='IPv4'&&!i.address.startsWith('169.254.'))o.push(i.address);console.log(o.join(' '))")
if [ -z "$IPS" ]; then echo "未发现局域网 IPv4，退出"; exit 1; fi

SAN="DNS:localhost"
for ip in $IPS 127.0.0.1; do SAN="$SAN,IP:$ip"; done
echo "SAN = $SAN"

cat > certs/openssl.cnf <<EOF
[req]
distinguished_name = req_dn
[req_dn]
[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[SAN]
subjectAltName = $SAN
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
EOF

echo "openssl: $(openssl version)"
# 1) 本地 CA（手机装这个 ca.crt 为根信任）
openssl genrsa -out certs/ca.key 2048 2>/dev/null
openssl req -x509 -new -nodes -key certs/ca.key -sha256 -days 3650 \
  -subj "/CN=Kanban Local CA" -out certs/ca.crt \
  -config certs/openssl.cnf -extensions v3_ca 2>/dev/null
# 2) 服务器证书（server.js 用 server.key + server.crt）
openssl genrsa -out certs/server.key 2048 2>/dev/null
openssl req -new -key certs/server.key -subj "/CN=kanban-local" \
  -out certs/server.csr -config certs/openssl.cnf 2>/dev/null
openssl x509 -req -in certs/server.csr -CA certs/ca.crt -CAkey certs/ca.key \
  -CAcreateserial -out certs/server.crt -days 825 -sha256 \
  -extfile certs/openssl.cnf -extensions SAN 2>/dev/null

echo "✓ 生成完成："
ls -la certs/server.key certs/server.crt certs/ca.crt
echo "--- 服务器证书 SAN ---"
openssl x509 -in certs/server.crt -noout -ext subjectAltName 2>/dev/null
echo ""
echo "下一步：手机装信任 certs/ca.crt（或访问 http://<本机IP>:4321/ca.crt 下载）"
