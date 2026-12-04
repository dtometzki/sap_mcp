# SAP Notes: MCP und Web

Zwei eigenständige Anwendungen für Suche, Note-Abruf und Anhänge im geschützten
SAP-Support-Bereich. Beide greifen über Playwright direkt auf SAP zu und können
unabhängig auf verschiedenen Rechnern installiert werden.

| Paket | Aufgabe | Anleitung |
|---|---|---|
| `@sap-notes/mcp` | MCP-Server über stdio, Login-CLI und Diagnose | [MCP](packages/mcp/README.md) |
| `@sap-notes/web` | Lokale Oberfläche, HTTP-Server, Tresor, Favoriten und Verlauf | [Web](packages/web/README.md) |
| `@sap-notes/core` | Gemeinsame SAP-Bibliothek | [Core](packages/core/README.md) |

## Separate Installation

Die CI stellt nach erfolgreichen Tests unter **Actions → CI → Artifacts** zwei
Archive bereit: `sap-notes-mcp-<Version>.tar.gz` und `sap-notes-web-<Version>.tar.gz`.
Das gewünschte Archiv entpacken und im enthaltenen Ordner ausführen:

```bash
npm ci --omit=dev
npm run browser:install
npm start
```

Node.js ab 20, npm und Internetzugang zur Installation sind erforderlich.
Auf Linux können zusätzliche Chromium-Systembibliotheken erforderlich sein:
`npx --no-install playwright install --with-deps chromium`.
Die Core-Bibliothek liegt jedem Archiv bei; eine Registry für eigene Pakete oder
Installation der anderen Anwendung ist nicht nötig. Alle Pakete erhalten dieselbe
Versionsnummer. Updates erfolgen durch Entpacken der neuen Version in einen eigenen
Ordner, Installation und Umstellen des Startpfads; eine eigene `.env` bei Bedarf
übernehmen oder mit `SAP_ENV_FILE` referenzieren.

MCP benötigt anschließend die Anmeldung über `npm run login` oder konfigurierte
Auto-Login-Zugangsdaten. Web wird unter `http://127.0.0.1:3210` bedient und verwaltet
SAP-Zugang und Sessions ausschließlich im verschlüsselten Tresor.

## Docker Compose (Linux)

Ein Image enthält beide Anwendungen samt Chromium. Daten liegen in Volumes,
nicht im Image; `.env`, Tresore und Sessions werden nicht ins Image kopiert.

```bash
docker compose build
docker compose up -d web                 # http://127.0.0.1:3210
docker compose ps                        # Status inkl. Healthcheck
docker compose down                      # sperrt den Tresor (SIGTERM)
```

Die Web-App lauscht auf genau einer Adresse und prüft den Host-Header exakt.
Deshalb nutzt der Dienst `network_mode: host` statt eines Port-Mappings; das
funktioniert nur unter Linux. Adresse und Port kommen aus der `.env` neben
`compose.yaml`; der Tresor liegt im Volume `web-data` unter `/data/web`.

Für den Zugriff über einen WireGuard-Tunnel die Tunnel-IP des Servers eintragen und
die App danach unter genau dieser Adresse aufrufen (nicht über `127.0.0.1`):

```dotenv
SAP_WEB_HOST=10.66.0.1
SAP_WEB_PORT=3299
```

Die Schnittstelle muss beim Start existieren; sonst bricht er mit einer Meldung ab
und `restart: unless-stopped` versucht es erneut.

Für Cloudflare Tunnel + Zero Trust zusätzlich in der `.env` setzen und im Tunnel den
Public Hostname auf `http://10.66.0.1:3299` zeigen lassen (Access-Application mit
Policy für die eigene Identität vorher anlegen):

```dotenv
SAP_WEB_PUBLIC_ORIGIN=https://notes.example.com
SAP_WEB_ACCESS_TEAM_DOMAIN=team.cloudflareaccess.com
SAP_WEB_ACCESS_AUD=<AUD-Tag>
```

Die App prüft das Access-Token selbst; Details in der [Web-Anleitung](packages/web/README.md).

MCP läuft pro Client-Aufruf als eigener Container über stdio. Vorher einmalig
`mkdir attachments` (Ziel der Anhänge, alternativ `SAP_ATTACHMENT_HOST_DIR`):

```json
{
  "mcpServers": {
    "sap-notes": {
      "command": "docker",
      "args": ["compose", "-f", "/absoluter/pfad/compose.yaml", "run", "--rm", "-i", "-T", "mcp"]
    }
  }
}
```

Die MCP-Session liegt im Volume `mcp-data`. Anmeldung entweder per Auto-Login mit
`SAPUSER`/`SAPPASSWORD` in der `.env` neben `compose.yaml` oder interaktiv mit MFA
über einen sichtbaren Browser auf dem X11/XWayland-Display des Hosts:

```bash
xhost +SI:localuser:$(id -un)
docker compose -f compose.yaml -f compose.gui.yaml run --rm mcp-login
```

Mit `compose.gui.yaml` kann auch die Web-App „SAP-Anmeldung abschließen“ sichtbar
anzeigen (`docker compose -f compose.yaml -f compose.gui.yaml up -d web`). Der
Container läuft als UID/GID 1000; bei einem anderen Host-Benutzer gehören Anhänge
und X11-Freigabe entsprechend angepasst. Ohne Git-Metadaten zeigt **About** beim
Commit „Nicht verfügbar“.

## Entwicklung im Repository

```bash
npm ci
npx --no-install playwright install chromium
npm run build
npm run lint
npm test
npm run typecheck
```

TypeScript Project References bauen Core vor den Anwendungen. Selektiv:

```bash
npm run build --workspace @sap-notes/mcp
npm test --workspace @sap-notes/mcp
npm run build --workspace @sap-notes/web
npm test --workspace @sap-notes/web
```

Tests verwenden temporäre Datenverzeichnisse und lokale SAP-Ersatzdaten.
Sie senden keine Anfragen an SAP. CI verlangt erfolgreiche Browser-Tests;
lokal werden diese bei nicht verfügbarem Chromium übersprungen.

## Bestehende Starts bleiben gültig

```bash
npm run login
npm start
npm run web
npm run web:start
npm run web:status
npm run web:stop
npm run web:restore-vault
npm run web:cloud-start
```

Der Root-Build erzeugt Weiterleitungen für `dist/server.js`, `dist/login.js`,
`dist/test-search.js`, `dist/diagnose-search.js`, `dist/web/main.js` und
`dist/web/daemon.js`. Vorhandene MCP-Client-Konfigurationen können unverändert bleiben.
Direkt ist auch `node packages/mcp/dist/server.js` möglich.

Alte Root-Einstiege suchen `.env` im Repository-Root und danach im Arbeitsverzeichnis.
Direkte Paket-Einstiege suchen zuerst im App-Verzeichnis, dann gegebenenfalls im
Workspace-Root, zuletzt im Arbeitsverzeichnis. Die erste vorhandene Datei gewinnt;
Prozessvariablen haben Vorrang. `SAP_ENV_FILE` bleibt exklusiv.

MCP speichert seine Session weiterhin unter `~/.sap-notes-mcp/session.json`;
Web verwendet `~/.sap-notes-web`. Beide können parallel laufen. Bestehende Daten
benötigen keine Migration. Der Web-Server bleibt standardmäßig auf `127.0.0.1` beschränkt
(`SAP_WEB_HOST`, siehe [Web-Anleitung](packages/web/README.md)).

## Archive erstellen und prüfen

```bash
npm run package
npm run test:archives
```

`artifacts/` enthält die beiden Archive. Sie enthalten gebauten Code, eine
Installations-Lockdatei und die passende Core-Bibliothek, beim Web zusätzlich
Oberfläche und Betriebsskripte. Quelltests, lokale `.env`, Tresore und Sessions
werden nicht übernommen. Archivtests installieren beide Anwendungen außerhalb des
Repositorys und prüfen Start, Protokoll, Assets, Abhängigkeiten und Parallelbetrieb.
Die Installation und der Abhängigkeitsaudit benötigen Internetzugang.

## Cursor Cloud

Der bestehende Einstieg `scripts/cloud-web-start.sh` leitet an das Web-Paket weiter.
Die vier Secrets `SAP_WEB_VAULT_B64_1` bis `_4` werden weiterhin automatisch
wiederhergestellt; fehlt ein Teil, bricht der Start ab. Inhalte werden nicht geloggt.
Weitere Betriebsdetails stehen in der [Web-Anleitung](packages/web/README.md).

## Release

[CHANGELOG.md](CHANGELOG.md) dokumentiert gemeinsame Releases. Root und alle drei
Pakete werden zusammen versioniert; die Lockdatei und Core-Abhängigkeiten müssen
dieselbe Version enthalten. Änderungen werden über einen geprüften PR nach `main`
bereitgestellt.
