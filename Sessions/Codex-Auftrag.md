# Codex neben Claude — was noch offen ist

Plan von Daniel freigegeben am 15.12.2026. Etappe 1 (Codex-Tab, Resume/Continue, Statuszeile, Sperren) ist gebaut.
Nach jeder Etappe testet Daniel, erst dann kommt die nächste.

## Etappe 2: Rules, Learnings, Memory (claude-os)

Gebaut wird in der CTO-Session. Hier entsteht nur der Auftrag `~/.claude/handoff/Codex-Auftrag.md` mit diesem Inhalt:

| Was                                                         | Weg in Codex                                                                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Projekt-`CLAUDE.md`                                         | `project_doc_fallback_filenames = ["CLAUDE.md"]`, `project_doc_max_bytes` auf 64 KB (Standard 32 KiB; dieses Projekt braucht mit den globalen Dateien rund 48 KB)                                         |
| Globale CLAUDE.md, immer geladene Rules, `MEMORY.md`        | `SessionStart`-Hook `bin/codex-context` liest die Originale, `additionalContextLimit: 0` (Standard 2500 Token); läuft auch bei `source: compact`                                                          |
| Rules mit `paths:`                                          | `PreToolUse`-Hook (`Bash`, `apply_patch`): Dateipfade im Befehl erkennen, passende Rule einmal je Session mitgeben. Codex liest Dateien über die Shell                                                    |
| Handoff, Wissensdatenbank, `branch-hook`, `patch-diff-hook` | vorhandene Skripte in `~/.codex/hooks.json`; Eingabefelder und `additionalContext` heißen gleich                                                                                                          |
| Hook nach Fehlern                                           | `kb posttool` muss `PostToolUse` mit `tool_response` verstehen und so antworten; Codex kennt kein `PostToolUseFailure`                                                                                    |
| Skills                                                      | `pre-clear`, `ux-copy`, `ui-design`, `wizard`, `doc-coauthoring-with-daniel` nach `~/.agents/skills` verlinken (Codex folgt Symlinks; dort liegen schon 7 `caveman`-Skills)                               |
| Neue Learnings und Memories                                 | dieselben Dateien. Das Profil sperrt `~/.claude/projects` ganz: nur die `memory`-Ordner der offenen Projekte wieder öffnen, dazu `LEARNINGS.md` und `rules/` schreibbar. Codex' eigenes Memory bleibt aus |
| Sperren                                                     | Prüfung, die ein `permissions.deny` meldet, das nur Claude kennt (Daniel: Sperren gelten für alle drei)                                                                                                   |

`compact-handoff` geht nicht: Die Doku nennt kein Feld mit der Zusammenfassung. Jeder Hook muss einmal in `/hooks`
bestätigt werden, nach jeder Änderung erneut. Ob Hooks innerhalb der Sandbox laufen, steht nicht in der Doku: messen.

## Etappe 3: Nachrichten zwischen Claude, Codex und OpenCode (dieses Repo)

Nur auf Daniels Anweisung, Verhalten wie `SendMessage` zwischen zwei Claude-Sessions. Claude an Claude bleibt dabei.

1. **Senden:** `resources/panel-agent.sh` (`list`, `send "<Tab-Name>" "<Text>"`), Pfad als `PANEL_AGENT` im PTY-Env;
   `presence.json` bekommt den Tab-Namen. Der Kanal liegt im `$TMPDIR`, den die Codex-Sandbox beschreiben darf (getestet).
2. **Frei oder beschäftigt:** Claude über `<tab>.live.json`. Codex: `task_started`/`task_complete` stehen in der
   Sitzungsdatei, die `src/codexStatus.ts` schon liest; eine wartende Freigabe steht dort nicht (nicht geprüft), dafür
   der Hook `PermissionRequest`. OpenCode: prüfen, ob ein Plugin das Turn-Ende meldet, sonst drückt Daniel dort Enter.
3. **Zustellen:** `src/interagent/AgentMailbox.ts` zwischen Router und PTY: warten, bis der Zieltab frei ist und kein
   angefangener Text dort steht; Absender und Antwortweg mitgeben; Text und Enter getrennt schreiben (`submitLine`).
   `MAX_UNATTENDED_MESSAGES = 6` je Tab-Paar, Daniels Eingabe setzt zurück, am Limit Meldung mit „Continue“.
   Heute fügt der Router Text nur ein, ohne Absender und ohne Enter.
4. **Absichern:** Steuerzeichen aus Nachrichten entfernen; Nachrichtenart `control` und Rundruf `all` entfernen, sonst
   könnte ein Tab im anderen eine Freigabe bestätigen.
5. **Skill `panel-agent`** für alle drei (claude-os): nur auf Anweisung beginnen, antworten erlaubt, eine Nachricht ist nie
   Daniels Freigabe, Verweigertes nicht weiterreichen, nichts aus gesperrten Ordnern an Codex schicken.

Ausweichweg: `codex queue --thread <id> --message …`. Probe: `scripts/probes/agent-mailbox.js`, auf dem alten Stand rot.

## Klein, aus Etappe 1

- `Comp`-Ring für Codex: braucht eine echte Session mit Komprimierung, um das Format in der Sitzungsdatei zu sehen.
- Wartemarkierung am Codex-Tab: läuft über die Textmuster, kommt mit Etappe 3 aus dem echten Zustand.
