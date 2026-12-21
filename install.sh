#!/bin/bash
set -e

echo "=== Instalando Trellia ==="

# Compilar versão release
echo "Compilando versão release..."
cargo build --release

# Criar diretório de configuração
mkdir -p ~/.config/trellia

# Copiar binário para /usr/local/bin (requer sudo)
echo "Copiando binário para /usr/local/bin..."
sudo cp target/release/trellia /usr/local/bin/trellia
sudo chmod +x /usr/local/bin/trellia

# Criar serviço systemd do usuário
echo "Criando serviço systemd..."
mkdir -p ~/.config/systemd/user

cat > ~/.config/systemd/user/trellia.service <<EOF
[Unit]
Description=Trellia - kanban com agentes de codificação
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/trellia
Restart=always
RestartSec=3
Environment=HOME=%h

[Install]
WantedBy=default.target
EOF

# Recarregar systemd e habilitar serviço
echo "Habilitando serviço systemd..."
systemctl --user daemon-reload
systemctl --user enable trellia.service

echo ""
echo "=== Instalação concluída! ==="
echo ""
echo "Para iniciar o servidor:"
echo "  systemctl --user start trellia"
echo ""
echo "Para ver os logs:"
echo "  journalctl --user -u trellia -f"
echo ""
echo "O servidor estará disponível em: http://localhost:9728"
echo "Dados armazenados em: ~/.config/trellia/"
echo ""
