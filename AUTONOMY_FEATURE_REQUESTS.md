# trio-oref — Feature Requests Richtung vollautonomer Algorithmus

Stand: 2026-12-19 · Basis-Commit: `8282ce7` · Analysebasis: `lib/`, `tests/`, `bin/oref0-determine-basal.js`

---

## 1. Ist-Analyse (Kurzfassung)

**Architektur.** Der Algorithmus ist ein *zustandsloser* 5-Minuten-Regler. Pro Zyklus bekommt
`determine_basal()` (`lib/determine-basal/determine-basal.js`, 1643 Zeilen) alles als Input
(`glucose_status`, `currenttemp`, `iob_data`, `profile`, `autosens_data`, `meal_data`,
`trio_custom_variables`, `middleWare`) und liefert ein `rT`-Objekt mit TBR + optionalem SMB.
Webpack bündelt neun Entry-Points nach `dist/bundle/`, die Trio (Swift) per JavaScriptCore ausführt.

**Regelkreis heute:**

| Baustein | Umsetzung | Autonomiegrad |
|---|---|---|
| Wahrnehmung BG | `glucose-get-last.js`: 3 Deltas (5/15/45 min), `noise`-Flag | niedrig — kein Filter, kein Sensormodell |
| Wahrnehmung Kohlenhydrate | `meal/total.js` + `cob.js`: COB nur aus **angekündigten** Carbs, Deviation-basierte Absorption | **mittel-niedrig — Ankündigung ist Pflicht** |
| Wahrnehmung Aktivität | keine — nur manuelle Temp-Targets / Overrides | **keine** |
| Adaption | `autosens.js` (Perzentil-Ratio 8/24 h), dynISF (log/sigmoid, TDD-basiert), `tddAdjBasal` | mittel, aber hart gedeckelt auf `autosens_min/max` |
| Profil-Lernen | `autotune/` existiert, läuft aber **offline/CLI**, nicht im Loop | **keine Rückkopplung** |
| Prädiktion | 4 Kurven (IOB/COB/UAM/ZT), 48 × 5 min, deterministisch | mittel — keine Unsicherheit, keine Szenariogewichtung |
| Regelung | Heuristik-Kaskade: feste 30-min-TBR + SMB = `insulinReq × smb_delivery_ratio` gedeckelt auf `maxSMBBasalMinutes` | **niedrig — kein Optimierer, keine Horizont-Planung** |
| Sicherheit | `threshold`, `max_iob`, `getMaxSafeBasal()`, `minGuardBG`, `maxDelta`-Guard | gut, aber verstreut in der Dosierlogik |
| Evaluierbarkeit | `tests/determine-basal.test.js` (728 Z.), keine Replay-/Sim-Umgebung | **blockiert jede Autonomie-Erweiterung** |

**Die fünf strukturellen Autonomie-Blocker:**

1. **Kein Gedächtnis.** Der Algorithmus kann zwischen zwei Zyklen nichts lernen — jede Adaption muss
   in 5 Minuten aus Rohdaten rekonstruiert werden. Autosens/dynISF sind deshalb nur gleitende
   Fenster-Statistiken, keine Schätzer.
2. **Kohlenhydrat-Ankündigung ist Pflicht.** UAM ist ein Notnagel (lineare Deviation-Extrapolation
   über 3 h, `slopeFromDeviations`), kein Mahlzeitdetektor.
3. **Keine Optimierung.** Die Dosis ist eine Kette von `if`-Zweigen mit `return` — der erste
   passende Zweig gewinnt. Es gibt keine Kostenfunktion, keinen Planungshorizont, keine
   Abwägung zwischen Hypo- und Hyper-Risiko.
4. **Keine Unsicherheitsrepräsentation.** `eventualBG` ist ein Punktwert. Aggressivität wird über
   statische Nutzer-Settings gedrosselt (`smb_delivery_ratio`, `maxSMBBasalMinutes`), nicht über
   Vorhersagekonfidenz.
5. **Keine Evaluationsschleife.** Ohne Replay-Harness lässt sich kein Autonomie-Feature sicher
   validieren → jede Änderung ist ein Feldexperiment an Patient:innen.

---

## 2. Feature Requests

Jeder FR ist so formuliert, dass er 1:1 als GitHub-Issue (`.github/ISSUE_TEMPLATE/feature-request.md`)
eingestellt werden kann. Reihenfolge = empfohlene Umsetzungsreihenfolge.

### Tier 0 — Fundament (ohne das geht nichts)

---

#### FR-01 · Replay-/Simulations-Harness für Algorithmus-Regression

**Problem.** Es gibt keine Möglichkeit, eine Algorithmusänderung gegen reale Verläufe zu testen.
`tests/determine-basal.test.js` prüft Einzelzyklen mit handgeschriebenen Fixtures; Autosens, COB und
dynISF werden nicht end-to-end durchlaufen.

**Lösung.**
- `bin/oref0-replay.js`: lädt einen Zeitraum (Nightscout-Export oder Trio-Log-Dump: `glucose`,
  `pumphistory`, `treatments`, `profile`) und fährt den vollständigen Zyklus
  (`profile` → `iob` → `meal` → `autosens` → `determine_basal`) in 5-Minuten-Schritten nach.
- Zwei Modi: **(a) open-loop replay** (historische Dosierung bleibt, nur Empfehlung wird protokolliert
  → Differenz-Report) und **(b) closed-loop sim** gegen ein Patientenmodell (Bergman/Hovorka-Minimalmodell
  in `lib/sim/`), damit geänderte Dosierung auch auf den BG-Verlauf wirkt.
- Metrik-Report: TIR 70–180, TBR <70/<54, TAR >180/>250, GRI, mittlere TDD, SMB-Anzahl, LGS-Minuten,
  `carbsReq`-Events.
- `tests/scenarios/` mit eingecheckten, anonymisierten Referenzverläufen (Mahlzeit ohne Ankündigung,
  Fettmahlzeit, Sport, Sensorrauschen, Sensorwechsel, Nacht-Dawn) + Schwellwerten in CI.

**Akzeptanzkriterien.** `npm run replay -- --scenario fat-meal` liefert reproduzierbar identische
Metriken; CI bricht ab, wenn TBR<54 in einem Szenario steigt oder TIR um >2 %-Punkte fällt.

**Nutzen für Autonomie.** Voraussetzung für FR-05 bis FR-14. Ohne Harness ist jedes Lernverfahren
nicht verantwortbar.

---

#### FR-02 · Persistenter Adaptionszustand (`adaptive_state` Round-Trip)

**Problem.** `determine_basal()` ist zustandslos. Lernverfahren (Kalman-Filter, Absorptionsmodelle,
Insulinmodell-Schätzung, Zirkadianprofile) brauchen einen Zustand über Tage.

**Lösung.**
- Neuer Input `adaptive_state` (JSON) und neues Ausgabefeld `rT.adaptive_state`; Trio persistiert es
  wie `autosens.json`.
- Schema mit `version`, `updated_at`, versionierter Migration und **Plausibilitäts-Reset**:
  Zustand älter als X h / Schema-Mismatch / NaN ⇒ Fallback auf heutiges Verhalten.
- Alle Lernfeatures müssen mit leerem Zustand exakt das heutige Verhalten zeigen
  (Regression über FR-01 nachweisbar).

**Akzeptanzkriterien.** `adaptive_state = {}` ⇒ bit-identische Ausgabe zu heute in allen
Szenarien von FR-01.

---

#### FR-03 · Strukturierte Telemetrie statt `reason`-String

**Problem.** Entscheidungsgründe werden in einen gewachsenen String (`rT.reason`) konkateniert, der
gleichzeitig UI-Text, Log und De-facto-API ist. Für Autonomie (Post-hoc-Analyse, Shadow-Mode-Vergleich,
Nutzertransparenz) ist das unbrauchbar.

**Lösung.** Zusätzliches `rT.decision = { branch: "<id>", inputs: {...}, limits_hit: [...], predictions: {...}, adaptation: {...} }`.
Jeder `return`-Pfad in `determine-basal.js` bekommt eine stabile `branch`-ID
(z. B. `lgs.pred_low`, `smb.capped_by_uam_minutes`, `tbr.maxSafeBasal`). `reason` bleibt für
Abwärtskompatibilität unverändert.

**Akzeptanzkriterien.** Jeder der ~25 Rückgabepfade ist eindeutig identifizierbar; Replay-Report
(FR-01) kann Branch-Histogramme ausgeben.

---

#### FR-04 · Korrektheits- und Hygiene-Bugfixes in `determine-basal.js`

**Problem.** Mehrere Defekte verfälschen heute schon Entscheidungen und würden jedes Lernverfahren
auf verrauschten Daten trainieren:

| Ort | Befund |
|---|---|
| `determine-basal.js:53` | `let currentHour = new Date(time.getHours())` — ein `Date` aus einer Stundenzahl; anschließende Vergleiche mit `start`/`end` sind numerisch sinnlos ⇒ **SMB-Zeitfenster funktioniert nicht wie dokumentiert** |
| `:1276` | `round(60*worstCaseInsulinReq / profile.current_basal*overrideFactor)` — Präzedenz: `overrideFactor` wird **multipliziert statt dividiert** (gleiches Muster `:1359`, `:1555`) ⇒ falsche Zero-Temp-Dauer bei aktivem Override |
| `:484` | `max_bg = profileTarget` — `profile.max_bg` wird ignoriert, der Zielbereich kollabiert auf einen Punkt; `Math.min(eventualBG,minPredBG) < max_bg` (`:1419`) ist dadurch semantisch tot |
| `:614` | Log nutzt `new_target_bg`, das bei gesetztem Temp-Target `undefined` ist |
| `:610` | `var maxRaw = Math.min(250, profile.maxRaw)` — `maxRaw` ist in `profile/index.js` auskommentiert und die Variable wird nie verwendet (toter Code) |
| `:276`, `:796`, `:518` | `tdd_before`, `csf`, `sensitivityRatio` ohne Deklaration ⇒ implizite Globals (unter JavaScriptCore zustandsübergreifend riskant) |
| `:723`/`:877` | `minPredBG` doppelt deklariert; `rT.current_target` zweimal mit unterschiedlicher Einheit/Rundung gesetzt (`:741`, `:1156`) |
| `:905` ff. | Dynamische ISF in den Prädiktionen **nur im logarithmischen Modus**; im Sigmoid-Modus laufen IOB/ZT/UAM-Kurven auf statischer ISF ⇒ Prädiktion und Dosierung widersprechen sich |

**Lösung.** Fixes einzeln, jeweils mit Replay-Diff (FR-01) belegt; `'use strict'` + ESLint-Regel
`no-undef`/`no-implicit-globals` für `lib/determine-basal/`.

---

### Tier 1 — Wahrnehmung (ohne Nutzer-Input besser sehen)

---

#### FR-05 · CGM-Zustandsschätzer (Filter statt Rohdeltas)

**Problem.** `glucose-get-last.js` mittelt drei Deltafenster; Rauschen, Komprimierungs-Lows,
Sensor-Warmup und Kalibriersprünge führen zu Fehlreaktionen. Heutige Antwort ist binär:
`noise >= 3` ⇒ Loop pausiert, `maxDelta > 20 % BG` ⇒ SMB aus.

**Lösung.**
- Kalman-/Double-Exponential-Smoothing über BG mit Schätzung von Level **und** Rate inklusive
  Varianz; Ausgabe `glucose_status.rate`, `rate_sigma`, `level_sigma`.
- Ausreißer-/Komprimierungs-Erkennung (plötzlicher Abfall mit anschließender Rückkehr) statt
  Komplettabschaltung.
- Sensorwechsel-Erkennung (aus `pumphistory`/CGM-Session-Start) ⇒ Warmup-Fenster markieren und
  Aggressivität temporär reduzieren statt Loop zu stoppen.
- Abwärtskompatibilität: `delta`, `short_avgdelta`, `long_avgdelta` bleiben erhalten.

**Nutzen.** Liefert die Unsicherheit, die FR-11 (risikobasierte Dosierung) braucht.

---

#### FR-06 · Mahlzeitendetektor (Carb-Announcement optional machen)

**Problem.** Das ist der zentrale Autonomieblocker. COB entsteht ausschließlich aus eingegebenen
Carbs (`meal/total.js`); UAM extrapoliert nur die aktuelle Deviation linear und wird zusätzlich
durch den `maxDelta`-Guard (`:1227`) genau dann abgeschaltet, wenn ein Mahlzeitenanstieg beginnt.

**Lösung.**
- Detektor in `lib/meal/detect.js`: Deviation-Sequenz + geschätzte BG-Rate (FR-05) ⇒
  Hypothese „Absorptionsereignis gestartet bei t₀ mit Rate r“ (CUSUM / Likelihood-Ratio auf dem
  Deviation-Residuum, nicht nur Schwellwert auf `minDelta - bgi`).
- Ausgabe: `detected_meal = { t0, confidence, estimated_cob, absorption_rate }` → fließt als
  **eigene Prädiktionskurve** ein, nicht als fiktiver COB-Eintrag (damit `carbsReq` und
  Nutzer-COB unverfälscht bleiben).
- Klassifikation der Eventform (schnell/langsam/fett-protein-verzögert) über den
  Deviation-Verlauf; steuert `remainingCATime` adaptiv statt der heutigen Heuristik
  „3 h + 1,5 × lastCarbAge“ (`:824`).
- Explizit konservativ: Detektor darf Dosis nur bis zu einem eigenen, separaten Deckel
  (`maxDetectedMealSMBBasalMinutes`) erhöhen und wirkt nie unterhalb von `target_bg`.

**Akzeptanzkriterien.** Szenario „40 g unangekündigt“ in FR-01: Peak-BG und Zeit >180 messbar
reduziert, **ohne** Zunahme von TBR<70 in den Szenarien „Sport“ und „Sensorrauschen“.

---

#### FR-07 · Aktivitäts-/Kontextkanal (Herzfrequenz, Schritte, Schlaf)

**Problem.** Sport wird heute ausschließlich über manuelle Temp-Targets/Overrides abgebildet
(`high_temptarget_raises_sensitivity`, `half_basal_exercise_target`). Das ist der häufigste Grund
für Nutzerinteraktion — also das Gegenteil von autonom.

**Lösung.**
- Neues Input-Objekt `context_data = { hr, hr_baseline, steps_5m, sleep_state, source, confidence }`
  (Trio liefert es aus HealthKit; oref0 bleibt reine Funktion).
- Ableitung eines `activityFactor`, der wie ein automatisches Temp-Target wirkt: Zielanhebung +
  Sensitivitätsfaktor, zeitlich asymmetrisch (schnell rein, langsam raus — Post-Exercise-Sensitivität
  hält Stunden an).
- Harte Deckelung auf `autosens_min/max`; Feature per Preference abschaltbar; bei fehlendem/altem
  Kontext exakt heutiges Verhalten.

---

### Tier 2 — Adaption (Profil selbst lernen)

---

#### FR-08 · Autotune im Loop (kontinuierliches Profil-Lernen mit Grenzen)

**Problem.** `lib/autotune/` + `lib/autotune-prep/` berechnen bereits Basal, ISF und CR aus der
Historie — das Ergebnis wird aber nie automatisch wirksam. Autonomie heißt: das Profil pflegt sich selbst.

**Lösung.**
- Nächtlicher Autotune-Lauf schreibt in `adaptive_state` (FR-02) statt in ein separates Profil.
- `determine_basal()` nutzt die gelernten Werte nur **innerhalb eines Vertrauenskorridors**:
  max. ±X % gegenüber dem Nutzerprofil (Default konservativ, z. B. 20 %), max. Y % Änderung pro Tag,
  nur bei ausreichender Datendichte (CGM-Abdeckung, Anzahl Mahlzeiten/Nächte).
- Getrennte Korridore für Basal / ISF / CR — CR am konservativsten (Mahlzeitdaten sind am
  verrauschtesten).
- Transparenz: `rT.decision.adaptation.autotune = { basal_factor, isf_factor, cr_factor, confidence }`;
  Trio zeigt Änderungen an und erlaubt Einspruch/Reset.

**Abgrenzung.** Ersetzt nicht dynISF — dynISF reagiert kurzfristig auf BG/TDD, Autotune verschiebt
die Baseline. Interaktion muss in FR-01 explizit getestet werden (Doppeladaption vermeiden!).

---

#### FR-09 · Autosens/dynISF zu einem Bayes'schen Sensitivitätsschätzer zusammenführen

**Problem.** Heute konkurrieren drei Mechanismen um dieselbe Größe: `autosens.ratio`
(Perzentil über 8/24 h), dynISF (BG-/TDD-Formel, überschreibt `autosens_data.ratio` direkt in
`:342`) und `tddAdjBasal`. Die Logik ab `:500` ist eine Kette von Sonderfällen inkl. Deaktivierung
von dynISF bei bestimmten Autosens-Settings (`:195`) und bei hohem Temp-Target (`:240`).

**Lösung.**
- Ein Schätzer in `lib/sensitivity/estimate.js`: Zustand `sens_ratio` mit Unsicherheit, Update aus
  Deviation-Residuen (Prozessrauschen = langsame Drift, Messrauschen aus FR-05), Prior aus TDD-Trend.
- Die heutigen Formeln (log/sigmoid) bleiben als **Prior/Fallback**, nicht als konkurrierende Pfade.
- Ergebnis: ein `sensitivityRatio` + `sensitivityConfidence`, nachvollziehbar in `rT.decision`.
- Migration in zwei Schritten: erst Shadow-Mode (nur Logging, FR-01-Vergleich), dann Opt-in-Preference.

---

#### FR-10 · Adaptives Insulinmodell (Peak/DIA statt fester Kurve)

**Problem.** `lib/iob/calculate.js` nutzt feste Kurven (`rapid-acting`/`ultra-rapid`, Peak 65/50 min)
bzw. einen manuellen `insulinPeakTime`. Der gleiche Wert steckt auch in dynISF
(`insulinFactor = 120 - peak`, `:268`). Reale Absorption variiert nach Katheterliegedauer,
Infusionsstelle und Dosisgröße.

**Lösung.**
- Schätzung einer effektiven Peakzeit aus dem Bolus-Response-Residuum (Deviation nach großen,
  isolierten Boli) → `adaptive_state.insulin_model`.
- Zusätzlich: Erkennung „Katheterproblem“ (anhaltend positive Deviation bei hohem IOB, Zeit seit
  `Rewind`/Site-Change) → Flag `rT.site_failure_suspected` für Nutzerhinweis statt stiller
  Dauer-Überdosierung.
- Enge Grenzen (z. B. Peak 45–90 min) und gemeinsame Nutzung durch IOB-Berechnung **und** dynISF,
  damit beide konsistent bleiben.

---

#### FR-11 · Zirkadiane Mustererkennung (Dawn-Phänomen automatisch)

**Problem.** Tageszeitliche Muster müssen heute händisch in Basal-/ISF-Profile gegossen werden.

**Lösung.** Lernen eines tageszeitlichen Deviation-/Sensitivitätsprofils (z. B. 48 Halbstunden-Bins,
exponentiell gewichtet über ~14 Tage, Wochentag/Wochenende getrennt) in `adaptive_state`; wirkt als
multiplikativer Faktor auf den Sensitivitätsschätzer (FR-09), begrenzt und protokolliert.
Setzt FR-08 voraus (sonst doppelte Adaption über Autotune-Basal).

---

### Tier 3 — Regelung (von Heuristik zu Optimierung)

---

#### FR-12 · Receding-Horizon-Optimierer (MPC) über die vorhandenen Prädiktionskurven

**Problem.** Die Dosierung ist eine `if`-Kaskade mit festen 30-Minuten-Temps und
`SMB = insulinReq × 0.5`. Es wird nie geprüft, ob eine *andere* Dosisfolge über den Horizont besser
wäre; „insulinReq“ ist eine reine Ein-Schritt-Korrektur auf `min(minPredBG, eventualBG)`.

**Lösung.**
- Optimierer in `lib/control/mpc.js`: Entscheidungsvariable = Insulinabgabe der nächsten N × 5 min
  (nur das erste Intervall wird umgesetzt), Prädiktionsmodell = die bestehenden IOB/COB/UAM/ZT-Kurven
  (keine neue Physiologie nötig).
- Kostenfunktion: quadratische Abweichung vom Ziel + **asymmetrische** Hypo-Strafe (Risiko unter
  `threshold` sehr teuer) + Strafe für Dosisvariabilität.
- Harte Nebenbedingungen = exakt die heutigen Safety-Caps: `max_iob`, `getMaxSafeBasal()`,
  `maxSMBBasalMinutes`/`maxUAMSMBBasalMinutes`, `bolus_increment`, `SMBInterval`.
- Pragmatisch lösbar: Gitter-/Liniensuche über den ersten Schritt (klein genug für JavaScriptCore,
  deterministisch, auditierbar) — kein Solver nötig.
- Rollout: zuerst Shadow-Mode (MPC-Empfehlung wird nur geloggt und in FR-01 gegen die Heuristik
  verglichen), dann Opt-in.

**Akzeptanzkriterien.** Über alle FR-01-Szenarien: TIR ≥ Heuristik, TBR<70 ≤ Heuristik, keine
Verletzung einer harten Nebenbedingung in 100 % der Zyklen.

---

#### FR-13 · Risiko-/konfidenzbasierte Aggressivität statt statischer Ratios

**Problem.** `smb_delivery_ratio` (0.5), `maxSMBBasalMinutes` (30) und `maxDelta_bg_threshold` (0.2)
sind statische Nutzer-Settings, die gleichzeitig zu zahm (ruhige Nacht, saubere Daten) und zu
aggressiv (Rauschen, Sportnachlauf, unsichere Absorption) sind.

**Lösung.** Ableitung eines `aggressionFactor ∈ [0,1]` aus Prädiktionsunsicherheit
(`rate_sigma` FR-05, `sensitivityConfidence` FR-09, Detektor-Confidence FR-06, Datenalter, Sensor-Warmup,
Aktivitätsnachlauf FR-07). Nutzer-Settings bleiben die **Obergrenze** — der Faktor kann nur dämpfen
oder bis zur eingestellten Grenze aufdrehen, nie darüber. Ersetzt die harten Abschaltungen
(`maxDelta`-Guard, `minGuardBG < threshold` ⇒ SMB komplett aus) durch stetige Dämpfung.

---

#### FR-14 · Autonome Hypo-Prävention über die Zero-Temp-Heuristik hinaus

**Problem.** Unterhalb der Zielzone kennt der Regler nur „Null-Temp + `carbsReq`-Meldung“
(`:1245`, Grenze `carbsReqThreshold`). Dauer und Timing der Null-Temp sind grob gerastert
(30-Minuten-Raster, Cap 120 min).

**Lösung.**
- Zero-Temp-Dauer aus dem Optimierer (FR-12) statt aus `round(durationReq/30)*30`.
- Frühzeitigere, abgestufte Carb-Empfehlung mit Zeitfenster und Menge
  (`rT.carbsReq`, `rT.carbsReqWithin`, `rT.carbsReqConfidence`) — inkl. Vorhersage
  „in 45 min 8 g nötig, wenn Trend anhält“, damit der Mensch nur noch bei echtem Bedarf einspringt.
- Automatisches, zeitlich begrenztes Temp-Target nach erkannter Aktivität (FR-07) statt
  Nutzeraktion.

---

### Tier 4 — Sicherheit & Governance (Pflicht für höhere Autonomie)

---

#### FR-15 · Safety-Supervisor als eigene Schicht

**Problem.** Sicherheitsgrenzen sind über die gesamte Dosierlogik verteilt (Threshold-Checks,
`max_iob`, `maxSafeBasal` in `basal-set-temp.js`, SMB-Caps, `bwFound`-Guards, CGM-Alterschecks).
Mit jedem Autonomiefeature wächst die Chance, eine Grenze auf einem neuen Pfad zu umgehen.

**Lösung.**
- `lib/safety/supervisor.js` prüft **jedes** `rT` unmittelbar vor der Rückgabe gegen einen
  geschlossenen Invariantenkatalog: Rate ≤ `maxSafeBasal`, SMB ≤ Cap, IOB-Projektion ≤ `max_iob`,
  kein SMB wenn `bg ≤ threshold`, Datenalter, `deliverAt`-Plausibilität, keine NaN/undefined in
  `rate`/`duration`/`units`.
- Verletzung ⇒ Clamping auf den sicheren Wert + `rT.decision.safety_violation` (Telemetrie, FR-03),
  nicht stiller Fix.
- Property-based Tests (fast-check): zufällige Inputs über weite Bereiche ⇒ **keine** Ausgabe darf
  je eine Invariante verletzen.

---

#### FR-16 · Shadow-Mode & gestufter Autonomie-Level

**Problem.** Neue Adaptions-/Regelungsfeatures lassen sich heute nur „an oder aus“ ausrollen.

**Lösung.**
- `autonomy_level` als Preference: `0` = heutiges Verhalten, `1` = Wahrnehmung aktiv
  (FR-05/06/07, nur Logging), `2` = Adaption aktiv (FR-08/09/10/11), `3` = Optimierer aktiv (FR-12/13).
- Shadow-Mode: höhere Stufe wird parallel berechnet und in `rT.decision.shadow` protokolliert,
  ohne zu dosieren → Nutzer/Entwickler sehen über Wochen reale Differenzen, bevor etwas aktiv wird.
- Automatischer Rückfall auf die nächstniedrigere Stufe bei fehlenden/alten Eingangsdaten
  (Kontextkanal weg, `adaptive_state` korrupt, CGM-Lücke).

---

#### FR-17 · Formalisierte Policy-/Middleware-Schnittstelle

**Problem.** `middleWare` wird aktuell nur als String in `reason` protokolliert (`:369`) — eine
undefinierte Erweiterungsstelle, über die Nutzer faktisch Algorithmuslogik injizieren.

**Lösung.** Definierter Hook-Vertrag: Middleware erhält einen read-only Snapshot und darf nur
deklarative, *begrenzende* Anpassungen zurückgeben (Zielanhebung, Aggressivitätsdämpfung,
SMB-Sperre) — niemals Grenzen erweitern. Supervisor (FR-15) läuft danach. Ergebnis in
`rT.decision.middleware` statt im Freitext.

---

## 3. Empfohlene Reihenfolge

```
FR-01 Replay-Harness ─┬─ FR-04 Bugfixes ─┐
FR-02 adaptive_state ─┤                  ├─ FR-05 CGM-Filter ─┬─ FR-06 Meal-Detect ─┐
FR-03 Telemetrie    ──┘                  │                    ├─ FR-07 Kontext ─────┤
                                         │                    └─ FR-09 Sens-Schätzer┤
                       FR-15 Supervisor ─┘                                          │
                                                   FR-08 Autotune-Loop ─ FR-11 ──────┤
                                                                     FR-10 Insulin ──┤
                                                                                     ├─ FR-12 MPC
                                                                                     ├─ FR-13 Risiko
                                                                                     └─ FR-14 Hypo
                                                   FR-16 Shadow/Level, FR-17 Policy ─┘
```

**Größter Autonomiegewinn pro Aufwand:** FR-06 (Mahlzeitendetektor) — er eliminiert die häufigste
Pflichtinteraktion. Er ist aber ohne FR-01, FR-05 und FR-15 nicht verantwortbar umsetzbar.

**Größter Risikoposten:** FR-12 (MPC) — ersetzt erprobte Heuristik durch Optimierung; nur mit
Shadow-Mode (FR-16) und vollständigem Invariantenkatalog (FR-15) ausrollen.

---

## 4. Hinweis

Dieses Dokument ist eine technische Vorschlagsliste für einen DIY-Algorithmus und keine
medizinische Empfehlung. Jede der beschriebenen Änderungen verändert Insulindosierung und muss
vor Feldeinsatz simulativ (FR-01) und anschließend im Shadow-Mode (FR-16) validiert werden.
