# Handoff — 2026-12-15 10:46

Arbeitsverzeichnis: /Users/danielmartin/claude-terminal-panel

## Stand

Codex läuft als dritte CLI neben Claude Code und OpenCode im Panel (Etappe 1 von 3). Daniel hat den Tab getestet:
„Codex funktioniert“. Danach kam auf seinen Wunsch die Statuszeile für Codex-Tabs dazu (`src/codexStatus.ts`):
Modell, Effort, Kontextring, Limit, Ordner. Mit echtem Codex im Terminal geprüft, gebaut und installiert; im Panel
hat Daniel sie noch nicht gesehen. Codex 0.177.4 liegt in `~/.local/bin`, Anmeldung steht, Konto im Free-Plan.
HEAD: 21ad2b1

## Mitten drin

- `designdone-termin`: neue Dateien `opencode.json` und `.codex/rules/claude-denies.rules` (Sperren für OpenCode und
  Codex). Die Codex-Regeln laden erst, wenn Daniel das Projekt beim ersten Codex-Start als vertrauenswürdig bestätigt.

## Nächster Schritt

Daniel nach dem Neuladen fragen, ob die Zeile im Codex-Tab passt, ob das Grün `#10a37f` bleibt und ob Codex bei
Hell/Dunkel lesbar bleibt. Danach `~/.claude/handoff/Codex-Auftrag.md` schreiben, Inhalt aus
`Sessions/Codex-Auftrag.md` § Etappe 2. Nur der Auftrag, gebaut wird in der CTO-Session.

## Schon probiert, geht nicht

- `codex` ohne `--no-daemon`: startet einen Hintergrunddienst samt Updater, der den Tab überlebt.
- Text und Enter in einem Schreibvorgang an Codex: gilt als Einfügen, wird nicht abgeschickt (`submitLine`).
- Neue Sitzung nach `/clear` an der Datei erkennen: sie entsteht erst mit dem nächsten Prompt; die Sperrdatei zählt.
- Codex-Zahlen über `StatusLineWatcher`: würde OpenAI-Limits in Claudes Ringe mischen.
- OpenCode-Doku beschreibt V2 (`permissions`); installiert ist 1.18.25 mit V1 (`permission`).

## Was Daniel entschieden hat

- Nachrichten zwischen Claude, Codex und OpenCode nur auf seine Anweisung, Verhalten wie `SendMessage`, Halt nach 6.
- Sperren für Claude gelten auch für Codex und OpenCode.

## Erledigt und vom Tisch

- Startsperre für Codex in privaten Ordnern: will er nicht, Ordner öffnen ist seine Entscheidung.
- Einzelantwort-Regel und `--dialog` für Nachrichten: verworfen zugunsten des Verhaltens von `SendMessage`.
