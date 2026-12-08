#!/bin/bash
# Gera trellia.service a partir de trellia.service.in usando as variáveis do .env
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f .env ]; then
    echo "Erro: arquivo .env não encontrado."
    echo "Copie o exemplo e ajuste os valores: cp .env.example .env"
    exit 1
fi

# Carrega o .env
set -a
. ./.env
set +a

for var in TRELLIA_USER TRELLIA_GROUP TRELLIA_BIN TRELLIA_PATH; do
    if [ -z "${!var:-}" ]; then
        echo "Erro: variável $var não definida no .env"
        exit 1
    fi
done

sed -e "s|@TRELLIA_USER@|$TRELLIA_USER|g" \
    -e "s|@TRELLIA_GROUP@|$TRELLIA_GROUP|g" \
    -e "s|@TRELLIA_BIN@|$TRELLIA_BIN|g" \
    -e "s|@TRELLIA_PATH@|$TRELLIA_PATH|g" \
    trellia.service.in > trellia.service

echo "trellia.service gerado com sucesso (User=$TRELLIA_USER, ExecStart=$TRELLIA_BIN)."
echo ""
echo "Para instalar como serviço de sistema:"
echo "  sudo cp trellia.service /etc/systemd/system/"
echo "  sudo systemctl daemon-reload"
echo "  sudo systemctl enable --now trellia"