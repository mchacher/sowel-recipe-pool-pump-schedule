# sowel-recipe-pool-pump-schedule

Sowel recipe plugin for a pool pump. Two modes that combine freely:

- **Schedule** — up to 3 daily on/off windows (the original v1.1 behaviour).
- **Auto (target)** — set a water-temperature sensor and the recipe computes a
  daily filtration-time target and reaches it on the cheapest energy available:
  solar surplus, then off-peak, then a daytime floor, then a night safety net.

## Install

From the Sowel UI, go to Plugins, Store, "Programmation pompe piscine".

## Parameters

| Param                | Type       | Required | Default | Description                                                                 |
| -------------------- | ---------- | -------- | ------- | --------------------------------------------------------------------------- |
| `pump`               | equipment  | yes      |         | `pool_pump` equipment to drive (`state` order)                              |
| `waterTempSensor`    | equipment  | no       |         | Water-temperature sensor. Setting it turns on the **auto (target)** model   |
| `maxFiltrationHours` | number     | no       | 12      | Filtration hours at the reference temperature                               |
| `filtrationRefTemp`  | number     | no       | 30      | Reference water temperature (°C) for the max hours                          |
| `minFiltrationHours` | number     | no       | 3       | Floor on the daily target regardless of temperature                         |
| `daytimeMinHours`    | number     | no       | 3       | Minimum hours to run in daylight even without surplus                       |
| `runOnSurplus`       | boolean    | no       | false   | Run on solar surplus via the capacity arbiter (Sowel 1.39+)                 |
| `toleratedImportW`   | number     | no       | 300     | Grid import accepted to catch a partial surplus (0 = full surplus only)     |
| `slot1_start`        | time       | no       |         | Forced window 1 start (HH:MM)                                               |
| `slot1_end`          | time       | no       |         | Forced window 1 end (HH:MM)                                                 |
| `slot2_start` / `slot2_end` | time | no      |         | Forced window 2                                                            |
| `slot3_start` / `slot3_end` | time | no      |         | Forced window 3                                                            |

Forced windows work in both modes: the pump is always ON inside a window
(`state = "ON"` at the start, `state = "OFF"` at the end; `end < start`
crosses midnight). In auto mode leaving the windows empty is normal.

## Auto (target) model

Each filtration day (which rolls over at **06:00**) the recipe derives a target:

```
targetHours = clamp(waterTemp * maxFiltrationHours / filtrationRefTemp,
                    min = minFiltrationHours, max = maxFiltrationHours)
```

The water temperature is yesterday's average (sampled while the pump runs),
falling back to the current reading, then a bootstrap estimate.

While the day's target is unmet, a priority ladder picks when to run — cheapest
energy first:

1. **Forced window** — always wins if configured.
2. **Solar surplus** — claims the [surplus arbiter](https://docs.sowel.org); a
   partial surplus is accepted up to `toleratedImportW`.
3. **Off-peak (HC)** — any off-peak slot from the contract, whenever it falls.
4. **Daytime floor** — guarantees `daytimeMinHours`, deferred toward sunset so
   free surplus and off-peak get first chance (may cost peak-price energy).
5. **Night deadline catch-up** — the last-resort safety net: run before the
   06:00 boundary so the target is always met.

The pump stops the moment the daily target is reached. Every decision is logged
with the rule that fired, for audit. Log messages are in English; the status line
on the recipe row is not affected.

Without an arbiter, tariff, or sunlight helper the corresponding rungs are
skipped and the recipe still runs on schedule/target — nothing throws.

### A denied claim is dropped and retried (v1.8.3, #26)

The arbiter can answer a claim with a **denial** rather than a pending claim:
`override-active` (a manual order suspended the equipment for `overrideTtlS`,
2 h by default), `arbiter-disabled`, `equipment-already-claimed`,
`not-profiled`. A denial is an answer, not a claim: the recipe releases the
handle, logs the reason once, and asks again every 15 minutes until the
arbiter accepts.

Until v1.8.2 the pump kept a denied handle as if it were live, and only asked
again once it no longer *wanted* to run. With a heater configured that never
happens while the water is below the heating target, so a transient 2 h
suspension became permanent. On the reference installation the sequence was a
core update (the recipe restarts and cuts the pump), a manual ON nine seconds
later (2 h suspension), and the off-peak transition lifting the dérogation
inside those 2 h: the claim was denied, held, and the pump ran no surplus at
all for four days while the site exported 10–15 kWh a day. Restarting the
instance was the only way out. The heater claim already had this handling;
the pump claim now has the same.

### A change the recipe did not command is a person (v1.9.0, #28)

A wall switch emits no order, only a state report, so until v1.9.0 the recipe
read it as device drift and **switched the pump back on**. On 2026-09-13 the
pump was cut at the Sonoff's button while the sand filter was being cleaned,
and came back on 14 s later, twice.

The corrective reconciliation exists for one case (#1): a device that does not
apply an order the recipe just sent. That case always carries a recent own
dispatch, so the two are separable:

- An order the pump **acknowledged** — it reported the state that was ordered —
  has been applied, so anything that moves it afterwards is a hand, however soon
  after. The recipe latches its dérogation, sends nothing, and says so in its
  log. Symmetrical on purpose: a pump switched ON by hand is left running too.
  A time window alone was not enough: a cut ten seconds after the recipe started
  the pump still read as "the device did not apply it".
- An order the pump **never acknowledged** is still corrected, throttled by the
  1 min cooldown and capped at **two orders**, since a pump that never listens
  would otherwise be nudged for ever. The budget comes back when the divergence
  resolves. The window this is allowed in deliberately outlasts the 5 min
  periodic guard: a device that ignores an order sends no report, so the guard
  is the only thing that can ever notice, and a shorter window meant it always
  arrived too late and the recipe stood down on a pump that had not moved.

A pump that genuinely drops out on its own — a tripped breaker, a relay that
died — is therefore no longer switched back on once the recipe has seen it
running: the recipe stands down and says so. That is the accepted trade-off,
never restart a machine someone has their hands on. One case is deliberately
not covered: a pump cut while the instance itself is down (a container update, a
parameter change) is corrected at the next start, since a restarting recipe has
no way to know who moved it.

**Coming back.** A dérogation ends three ways, and a rung edge is not one of
them:

1. The pump is **running again** and the ladder wants it running — nothing left
   to disagree about. Agreement on OFF does not count, or the arbiter revoking a
   grant seconds after someone cut the pump would read as consent to restart it
   later.
2. The **06:00 rollover**, a new filtration day, in auto (target) mode. This is
   the backstop that keeps a forgotten dérogation from being permanent, and the
   only thing that resumes a pump left off — the following morning, never the
   same day.
3. A configured **window edge**, wherever windows are set, as it always has.
   That is what ends a dérogation in schedule mode, which has no daily target to
   roll over.

Until v1.9.0 any ladder transition lifted it, which is what switched the pump
back on at the off-peak edge hours after somebody had cut it. On a day with no
off-peak ahead the daytime floor did the same, because a stopped pump stops
accruing daytime seconds.

**The claim follows the pump, not the recipe.** A dérogation used to drop the
surplus claim outright, which deadlocked the recipe: no claim, no grant, so the
ladder's output could never change, and only an off-peak edge hours later woke
it up. While the pump is observed **running** under a dérogation its claim is
held — that load draws and the arbiter must account for it, and the grant is
what wakes the ladder. A pump left OFF claims nothing, so it cannot be granted
surplus and restarted under someone's hands.

Note the core arbiter also suspends the equipment for `overrideTtlS` (2 h) on a
manual order, which no recipe can lift; the "reprendre le pilotage" button on the
energy page does.

### Manual dérogation (v1.8.2, #24)

An order on the pump that the recipe did not send latches a **dérogation**: the
recipe stands down. Since v1.9.0 it comes back only when the pump is running and
the ladder agrees, at the 06:00 rollover, or at a schedule-mode window edge — a
ladder transition on its own no longer lifts one (#28).

Two things are deliberately NOT a manual order: the recipe's own dispatches, and
the core replaying a delivery it could not make. When an equipment or its
integration comes back after an outage, the core re-dispatches the last order it
could not deliver, stamped `{kind: "external", channel: "delivery-retry"}` — that
is the recipe's own order coming back, not a human's, and it no longer latches a
dérogation.

On a real manual order the dérogation can be long, and deliberately so. It used
to be long for the wrong reason: the claim was released outright, so
`arbiterGranted` could never turn true again and the recipe had no way to notice
anything had changed. Since v1.9.0 a pump observed **running** keeps its claim,
so a grant can still arrive and hand control back (#28). It matches the core
either way: the arbiter suspends the same equipment for
`overrideTtlS` (2 h by default) on that same order, so a claim taken meanwhile
would only come back denied `override-active`. Standing down is the recipe
agreeing with the arbiter that a human is driving. The bug worth fixing was the
recipe latching a dérogation nobody asked for — see the replay rule above.

### Deferred-rung latches (v1.4.1, v1.4.2)

The two deferred rungs — the **daytime floor** (rung 3) and the **night deadline
catch-up** (rung 5) — each fire when a remaining need can no longer be met before
a deadline (sunset, resp. the 06:00 boundary). Both used a bare `>=` threshold,
which chattered ON/OFF every ~30 s at the crossing, when the two sides sat within
a tick of each other. Each rung now **latches ON** once engaged and holds until
its need is met (the daytime minimum, resp. the daily target) or its window ends
(sunset / a new day). v1.4.1 fixed the night rung; v1.4.2 the daytime floor.

### Solar-surplus heating (v1.5.0+)

Setting a `heater` (a heat pump exposing a `setpoint` order) turns on optional
pool heating driven by the surplus arbiter. The lever is the setpoint, never a
power cut: on a grant the setpoint is raised to `heatingTargetTemp` (0.5 °C
hysteresis); otherwise it is held at `heaterIdleSetpoint`. Heating strictly
depends on the pump's own surplus grant (#564) — the heat pump must never run
without water flow.

**The arbiter owns the exit (v1.8.0, #22).** The recipe asks for capacity and
holds its claim until the arbiter takes it back. It runs no surplus test of its
own: while a claim is granted, whether the surplus still covers it is the
arbiter's question.

This reverses v1.6.3 (#18), which watched the signed grid balance and released
the heater itself after ~3 min of import. The intent was sound — the arbiter
shields a grant for its full `minOnS`, an anti-short-cycle meant for hard
relays, and that shield kept the heat pump heating through a real deficit — but
the remedy put the decision in the wrong place. It made the recipe a second,
faster surplus authority, and on the reference installation the consequence was
measurable: over a week the heat pump took **27 grants and never once got
revoked**. Every grant ended in a recipe-side release, so the arbitration
timeline showed a mute "libéré" where the household expected "surplus retiré",
the short-cycle metric counted zero, and `minOffS` never armed — the load
re-claimed within the minute, cycling the setpoint four times in an afternoon.

The shield is **configuration, not code**. Set the heat pump's
`energyProfile.minOnS` to `0`: the lever is a soft setpoint and the machine
self-protects, so it needs no anti-short-cycle floor, and the arbiter is then
free to revoke on its own `releaseHoldS` (10 min by default). Keep `minOffS` at
a real value — only a revoke arms it, so with the exit back in the arbiter's
hands it finally does its job: it holds off the **re-grant**, which is what
stops the load from restarting a minute later. (The recipe itself never
re-claims: a revoke returns its claim to pending and it waits there.) Set
`toleratedImportW` to `0` so the arbiter's accounting agrees that any import
means "no surplus".

Leaving `minOnS` at a non-zero value is safe for the machine but not for the
bill: the heat pump keeps drawing until the shield lapses **and then** until
`releaseHoldS` elapses. On the `pool_heat_pump` defaults (`minOnS` 900 s,
`minOffS` 600 s) that is up to 25 minutes of heat pump on grid import per
deficit episode. That is the arbiter's documented behaviour, not a defect — it
is simply why `0` is the right value for a soft-setpoint load.

**Declares its loads' state to the arbiter (v1.7.0, spec 166).** Neither the pump nor the pool heat pump is individually metered on a typical installation, so the arbiter has no measurement to read and could only ever show them "accordé" under a grant. While a claim is granted the recipe now declares whether that load actually needs current: the heater reports whether heating is engaged (which is false in the "attente pompe" window, where its watts are reserved but the setpoint is still parked at idle), and the pump reports its own ON/OFF decision with the observed state allowed to veto it, so a pump commanded ON but not running reads as at rest rather than green. The call is optional, so on a core older than spec 166 nothing changes.

## Behaviour on stop

Disabling or deleting a running instance overrides control and sends an
immediate `OFF` (dérogation).

A restart (parameter or package update) or an engine shutdown sends no order
when the instance stops, and the next instance adopts the pump. It does not
leave the pump alone in every mode: the start-up reconcile still sends OFF when
the pump runs outside the planned runs, and in solar-surplus mode the claim is
pending again until the arbiter grants it, so a pump running on surplus is
switched OFF until then. The old stop-time OFF made the new instance read it as
someone cutting the pump, latch a dérogation and lose the day's filtration. On
a core that does not say why the instance stopped, an OFF report in the first
minute after start, before this instance has sent any order, is corrected like
a start-up divergence, but only when the previous instance left the pump ON
under no running status (its own cut); otherwise it is a person's.

## Build & test

```bash
npm install
npm run build
npm test
```

## License

AGPL-3.0
