# AutoDeploy V3

CLI em JavaScript puro para deploy incremental e seguro em VPS Linux. Funciona diretamente no PowerShell: a máquina local precisa apenas de Node.js e de uma chave SSH; não usa `rsync`, WSL, MSYS2, `scp` nem o executável `ssh` local.

O transporte é feito com `ssh2` (SSH + SFTP), e cada release tem um manifest SHA-256. Depois do primeiro deploy, só arquivos adicionados ou modificados são enviados; a nova release começa como cópia da release ativa e recebe as alterações.

## Instalação

```powershell
npm install
npm link
autodeploy deploy --dry-run
autodeploy deploy
```

Na VPS continuam necessários `curl` para health checks e PM2 ou Docker Compose conforme o runtime escolhido.

## Configuração V3

Crie `deploy.config.json` na raiz do projeto:

```json
{
  "name": "project-botchat",
  "host": "122.122.122.122",
  "user": "user",
  "port": 22,
  "privateKey": "~/.ssh/id",
  "localPath": ".",
  "remotePath": "/var/www/project-botchat",
  "runtime": "docker",
  "ignore": ["node_modules", ".git", ".next", "dist", ".env", ".env.*"],
  "commands": { "build": [] },
  "docker": { "projectName": "project-botchat", "composeFile": "docker-compose.yml", "build": true, "force": false },
  "health": { "url": "http://127.0.0.1:3002/status", "timeout": 30000, "interval": 2000 },
  "releases": { "keep": 5 }
}
```

Se `privateKey` for omitido, a CLI procura `~/.ssh/id_ed25519` e depois `~/.ssh/id_rsa`. O conteúdo da chave nunca é registrado em logs. Há exemplos completos para PM2 e Docker nos arquivos `deploy.config.*.example.json`.

Configs V2 permanecem aceitas: `afterUpload`, `healthCheck` e `keepReleases` continuam funcionando. As novas equivalências são `commands.build`, `health` e `releases.keep`.

## Fluxo

1. Lê a release apontada por `current` e seu `.autodeploy-manifest.json`.
2. Escaneia os arquivos locais com SHA-256 por stream e mostra A/M/D e o total estimado de upload.
3. Cria `releases/YYYYMMDD-HHmmss`; se houver release anterior, faz `cp -a` dela dentro da VPS.
4. Cria os diretórios necessários e envia apenas A/M via SFTP, com até quatro uploads simultâneos.
5. Remove D apenas da nova release, grava o manifest e liga `shared/.env` como `.env` da release quando existir.
6. Executa o build, atualiza `current`, reinicia o runtime e aguarda o health check na VPS.
7. Se reinício ou health check falhar, restaura `current` para a release anterior e reinicia novamente. Releases antigas são limpas somente após sucesso.

No primeiro deploy, todos os arquivos são tratados como adicionados. Sem mudanças, nenhuma release é criada. Em `--dry-run`, nada é criado, enviado, removido, construído, reiniciado ou ativado.

## Segurança

- `remotePath` deve ser um caminho absoluto específico; caminhos como `/`, `/var`, `/var/www`, `/root` e `/tmp` são bloqueados.
- Todos os caminhos de arquivos remotos passam por validação de pertencimento à release, bloqueando traversal (`..`).
- `.env` e `.env.*` são protegidos por padrão. Antes do deploy interativo, a CLI pergunta se devem ser enviados; responda `s` para incluí-los na release ou use `--include-env`. Quando enviados, eles não sobrescrevem os arquivos em `shared/`.
- A release ativa nunca é alterada durante upload ou build.

## Runtime

Para PM2, informe `pm2.script` (ou `pm2.restartCommand`). Para Docker, informe `docker.projectName` e opcionalmente `docker.composeFile`. Defina `docker.force: true` para reconstruir todas as imagens sem usar cache: a CLI executará `docker compose build --no-cache` antes de `docker compose up -d`. O comando Docker e o PM2 executam a partir de `current`, portanto o rollback usa a release anterior corretamente.
