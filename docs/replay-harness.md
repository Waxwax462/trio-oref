# Replay harness

Regression testing for algorithm changes (issue #1 / FR-01).

Before this harness existed, `tests/determine-basal.test.js` checked single
cycles against hand-written fixtures. Nothing exercised the pipeline as a whole,
so every change to dosing behaviour was effectively tested in the field. The
harness runs the complete chain in 5-minute steps and reports what the change did
to glucose and insulin.

```
npm run replay                                  # all scenarios, metric tables
npm run replay -- --scenario meal-unannounced   # one scenario
npm run replay:check                            # non-zero exit on a regression
npm run replay -- --json replay-out/run.json    # full per-cycle record
npm run replay -- --compare replay-out/base.json
npm run replay -- --scenario sensor-noise --verbose
```

## What is real and what is simulated

Real production code, unmodified:
`lib/glucose-get-last`, `lib/iob` (reading a synthesized Medtronic-style
pumphistory), `lib/meal` + `lib/determine-basal/cob`, `lib/basal-set-temp`,
`lib/determine-basal/determine-basal`.

Simulated: the pump (`Pump` in `lib/replay/engine.js`) and the body
(`lib/sim/patient.js`).

The body model is deliberately minimal:

```
bg += carbImpact - insulinImpact + drift
```

Insulin acts through the very curve the algorithm assumes
(`lib/iob/calculate.js`), carbs absorb on a bilinear ramp, and everything else a
body does is a configurable `drift`. Insulin is modelled as **net** insulin
relative to scheduled basal, matching oref's net-IOB semantics; scheduled basal
is assumed to balance endogenous glucose production.

The model is calibrated (`tests/replay.test.js`): 1 U at ISF 50 lowers BG by
50 mg/dL, 30 g at CSF 5 raises it by 150 mg/dL.

**What this means for the numbers.** There is no counter-regulation, no glucagon
response, no renal clearance and no insulin-absorption variability. A run that
ends up at 40 mg/dL would, in a real body, be partly rescued. Absolute metrics
are therefore not clinical predictions. What *is* meaningful:

- the difference between two algorithm versions on the same scenario, same seed;
- the loop's own output (how much insulin it asked for, how often it asked the
  user for carbs), which is independent of the body model.

## Scenarios

`tests/scenarios/*.json`. Each one is declarative:

| key | meaning |
|---|---|
| `basal` / `basal_profile` | scheduled basal (single rate or segments) |
| `isf`, `carb_ratio`, `target`, `dia` | the **profile** the loop is given |
| `body.isf`, `body.csf` | the body's **true** sensitivity (may differ from the profile - that mismatch is what adaptation features must find) |
| `body.noise_sd`, `seed` | sensor noise, deterministic per seed |
| `meals[]` | `grams`, `announced`, `delay`, `duration`; unannounced meals are eaten but never entered |
| `boluses[]` | user boluses |
| `temp_targets[]` | `at_minutes`, `duration`, `target` |
| `disturbances[]` | `from_minutes`, `to_minutes`, `isf_factor`, `drift` (exercise, dawn, illness) |
| `profile` / `preferences` / `custom_variables` | passed through to the algorithm |

Shipped scenarios and what they are for:

| scenario | purpose |
|---|---|
| `baseline-steady` | sanity: nothing happens, the loop should do nothing |
| `meal-announced` | reference case, carbs entered and bolused |
| `meal-unannounced` | the UAM gap (#6) |
| `meal-fat-protein` | slow absorption, late stacking (#6, #12) |
| `exercise-no-temptarget` | activity the loop cannot know about (#7) |
| `exercise-low-basal-headroom` | same, but zero-temping cannot compensate (#7, #14) |
| `sensor-noise` | insulin delivered in response to noise (#5, #13) |
| `dawn-phenomenon` | time-of-day drift (#11) |

## Guardrails

Each scenario carries an `expect` block and a `measured_baseline`. These are
**status-quo guardrails, not clinical targets**: they record what the algorithm
does today, with a one-sided margin, so CI notices when a change makes a
scenario worse. `tests/replay.test.js` enforces them, alongside invariants that
hold regardless of scenario (no algorithm error, no NaN rate or SMB, duration
within 0-120 min, rate within `getMaxSafeBasal`).

After an intentional improvement:

```
npm run replay:record
```

and state in the commit message why each number moved. Re-recording to make a
red CI green is the one thing this harness exists to prevent.

## Known status-quo findings

Measured on the scenarios above, with the caveats on the body model in mind:

- **Unannounced 40 g**: 20.8 % of time above 180 mg/dL, mean 139 mg/dL. UAM
  reacts, but late.
- **Slow 60 g meal** (6 h absorption, 50 % up-front bolus): the loop adds 6.4 U
  of SMBs on top of 3 U bolused, i.e. ~9.4 U for a meal needing ~6 U at the
  configured CR. The over-delivery figure comes from the loop's own output and
  does not depend on the body model.
- **Exercise with basal headroom**: the status quo copes on BG alone, even at
  2.5x sensitivity - but it emits 10 `carbsReq` prompts, i.e. it asks a human to
  intervene. On a 0.5 U/h basal with 4 U on board it runs out of levers entirely.
- **Noisy sensor** (sd 12 mg/dL, `enableSMB_always`): 4.1 U of SMBs delivered in
  response to noise and 22 `carbsReq` prompts in 12 h.

## Not covered yet

- Open-loop replay of real Nightscout/Trio exports (the second half of #1).
- Autosens: runs use `{ ratio: 1 }`; dynamic ISF is off unless a scenario sets
  `preferences.useNewFormula`.
- Pump suspends, site changes, CGM gaps and calibration events.
