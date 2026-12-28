/**
 * Sowel Recipe: Pool Pump Schedule
 *
 * Drives a single pool_pump equipment on a fixed daily schedule. Up to
 * three windows per day; each window has a start time and an end time.
 *
 * v1.2.0 adds two optional layers on top of the schedule, both inert when
 * unused so schedule-only installs behave exactly as before:
 *  - A water-temperature filtration target: a daily run-time goal computed
 *    linearly from the water temperature (capped, e.g. 12 h at 30 °C), using
 *    yesterday's average because the reading is only valid while the pump
 *    runs. It is displayed on the instance and the pump stops once reached.
 *  - Solar-surplus running (spec 140): while below the target, the recipe
 *    claims capacity from the arbiter and runs on granted surplus. Absent
 *    arbiter or production, this is inert and the schedule stands alone.
 *
 * At each start the recipe fires `dispatchOrder(pumpId, "state", "ON")`,
 * at each end `dispatchOrder(pumpId, "state", "OFF")`. End times earlier
 * than the corresponding start time cross midnight naturally —
 * `msUntilTime` schedules each timer independently.
 *
 * Beyond the edges, the recipe reconciles: at instance start, on every
 * pump state report, and on a periodic guard, it compares the observed
 * pump state with what the schedule expects and re-sends the corrective
 * order when they disagree (issue #1 — a lost OFF once left the pump
 * running 15 hours). A manual order from the user (UI, button) sets a
 * dérogation: reconciliation stands down until the next slot edge, or in
 * auto mode until the next automatic transition or the 06:00 day rollover.
 *
 * Stopping the instance mid-cycle overrides the schedule: the pump
 * receives an explicit OFF and all timers are cancelled.
 *
 * v1.5.0 adds optional solar-surplus pool heating for a heat pump that
 * exposes a `setpoint` order (e.g. Polytropic in SMART mode). The lever is
 * deliberately the setpoint, never a power cut: on an arbiter grant the
 * recipe raises the setpoint to the heating target, otherwise it holds it
 * at a low idle value and the heat pump's own regulation stops the
 * compressor. The heater claim is separate from the pump claim (slack
 * "high"; its surplus-import tolerance comes from the heater equipment's
 * energyProfile since core #550), and a
 * heater grant keeps the pump running — heating implies water flow — even
 * once the filtration target is met. The setpoint is always lowered before
 * any pump OFF the recipe sends. Heating never runs on off-peak or the
 * deadline catch-up: no surplus, no heating.
 *
 * The heater strictly depends on the pump's own surplus grant (#564): it only
 * claims/heats while the pump is granted, and the instant the arbiter revokes
 * the pump — even while the heater's own claim is still inside its minOn
 * anti-short-cycle window — the recipe releases the heater and idles the
 * setpoint. The PAC cannot circulate its own water, so pump revoked ⇒ PAC
 * released (and shown "at rest" in the arbiter, not "accordé").
 */

// ============================================================
// Types (mirrored from Sowel core — recipe plugins don't import core)
// ============================================================

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type:
    | "zone"
    | "equipment"
    | "number"
    | "duration"
    | "time"
    | "boolean"
    | "text"
    | "data-key";
  required: boolean;
  list?: boolean;
  defaultValue?: unknown;
  constraints?: {
    equipmentType?: string | string[];
    min?: number;
    max?: number;
  };
  group?: string;
}

interface RecipeSlotI18n {
  name: string;
  description: string;
}

interface RecipeLangPack {
  name: string;
  description: string;
  slots?: Record<string, RecipeSlotI18n>;
  groups?: Record<string, string>;
}

/** Why the core stops an instance (optional: older cores pass nothing). */
type StopReason = "restart" | "disable" | "delete" | "shutdown";

interface RecipeInstanceHandle {
  stop(reason?: StopReason): void;
}

interface RecipeDefinition {
  id: string;
  name: string;
  description: string;
  slots: RecipeSlotDef[];
  i18n?: Record<string, RecipeLangPack>;
  validate(params: Record<string, unknown>, ctx: RecipeContext): void;
  createInstance(
    params: Record<string, unknown>,
    ctx: RecipeContext,
  ): RecipeInstanceHandle;
}

interface Equipment {
  id: string;
  name: string;
  type: string;
  [key: string]: unknown;
}

interface RecipeStateStore {
  get(key: string): unknown | null;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  clear(): void;
}

interface EquipmentDataBindingValue {
  alias: string;
  value: unknown;
}

interface EquipmentManager {
  getById(id: string): Equipment | null;
  getDataBindingsWithValues?(id: string): EquipmentDataBindingValue[];
}

// Spec 140 capacity-arbiter helpers, mirrored from core (recipes don't import
// core). Optional at the call site — see the `energy?` helper below.
interface CapacityClaimReq {
  equipmentId: string;
  watts?: number;
  toleratedImportW?: number;
  slack?: "none" | "some" | "high";
  note?: string;
  onGranted: () => void;
  onRevoked: (reason: string) => void;
}
interface CapacityHandle {
  id: string;
  status(): "pending" | "granted" | "denied" | "released";
  deniedReason?: string;
  release(): void;
  /** Spec 166 — declare whether the load needs current right now. Optional on
   *  purpose: the method is absent on cores older than the spec, where the
   *  call is skipped and the recipe behaves exactly as before. */
  reportNeed?(need: boolean): void;
}
interface EnergyHelpers {
  claimCapacity(req: CapacityClaimReq): CapacityHandle;
  getCapacityState(): {
    enabled: boolean;
    availableSurplusW: number | null;
    grants: Array<{ equipmentId: string; watts: number; sinceIso: string }>;
  };
}

interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: unknown) => void): () => void;
  };
  equipmentManager: EquipmentManager;
  zoneManager: { getById(id: string): unknown | null };
  logger: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
    debug(obj: Record<string, unknown>, msg: string): void;
  };
  state: RecipeStateStore;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  helpers: {
    parseDuration(value: unknown): number;
    // Spec 138, Sowel >= 1.37.0. Off-peak schedule for the HC catch-up.
    // Absent/unconfigured → no HC awareness (falls back to the daytime floor
    // and the night safety net).
    getTariff?(): {
      configured: boolean;
      offPeakToday: Array<{ start: string; end: string }>;
      isOffPeakNow: boolean | null;
    };
    // Sunlight, for the daytime bias. Absent → a fixed 08:00-20:00 daytime.
    getSunlight?(): {
      sunrise: string | null;
      sunset: string | null;
      isDaylight: boolean | null;
    };
    // Spec 140, Sowel >= 1.39.0. Optional: absent on older cores, and
    // claimCapacity returns a denied handle when the arbiter is off or the
    // home has no production. The recipe then runs its schedule unchanged.
    energy?: EnergyHelpers;
  };
  // Spec 101 — dispatches an order attributed to this recipe instance, so the
  // activity feed names the recipe as its source.
  dispatchOrder(
    equipmentId: string,
    alias: string,
    value: unknown,
  ): Promise<{ success: boolean; error?: string }>;
}

// ============================================================
// Slot model
// ============================================================

interface Window {
  index: number; // 1..3
  start: string; // "HH:MM"
  end: string; // "HH:MM"
}

// ============================================================
// Helpers
// ============================================================

/** Compute ms from now to the next occurrence of HH:MM local time. */
export function msUntilTime(time: string, now: Date = new Date()): number {
  const [h, m] = time.split(":").map(Number);
  const target = new Date(now);
  target.setHours(h, m, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime() - now.getTime();
}

function isValidHHMM(s: unknown): s is string {
  return typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

function toMinutes(time: string): number {
  if (typeof time !== "string") return NaN; // defensive: garbled helper output
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/** True when `now` falls inside the window; end < start crosses midnight. */
export function isInsideWindow(now: Date, w: Window): boolean {
  const t = minutesOfDay(now);
  const start = toMinutes(w.start);
  const end = toMinutes(w.end);
  if (start < end) return t >= start && t < end;
  return t >= start || t < end;
}

/** The window containing `now`, or null when the pump should be off. */
export function activeWindow(now: Date, windows: Window[]): Window | null {
  return windows.find((w) => isInsideWindow(now, w)) ?? null;
}

/** What the schedule expects the pump state to be at `now`. */
export function scheduledState(now: Date, windows: Window[]): "ON" | "OFF" {
  return activeWindow(now, windows) ? "ON" : "OFF";
}

/** Normalize a raw binding value to ON/OFF, null when unreadable. */
export function normalizePumpState(value: unknown): "ON" | "OFF" | null {
  if (value === "ON" || value === "on" || value === true) return "ON";
  if (value === "OFF" || value === "off" || value === false) return "OFF";
  return null;
}

function windowLabel(w: Window): string {
  return `${w.start}-${w.end}`;
}

/**
 * Daily filtration target in hours from the water temperature. Linear and
 * capped: `maxHours` is reached at `refTemp` (default 12 h at 30 °C, i.e.
 * temp × 0.4), floored at `minHours`. The classic "temperature / 2" rule is
 * deliberately NOT used — it over-filters (15 h at 30 °C).
 */
export function computeTargetHours(
  tempC: number,
  opts: { maxHours: number; refTemp: number; minHours: number },
): number {
  if (!Number.isFinite(tempC) || opts.refTemp <= 0) return opts.minHours;
  const raw = (tempC * opts.maxHours) / opts.refTemp;
  const clamped = Math.min(opts.maxHours, Math.max(opts.minHours, raw));
  return Math.round(clamped * 10) / 10; // 0.1 h precision
}

/** Read a numeric water temperature (°C) from a binding value, null if unusable. */
export function normalizeTemp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Local calendar day "YYYY-MM-DD" (server TZ) for the daily rollover. */
export function localDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

/** Periodic reconciliation guard cadence. */
const RECONCILE_INTERVAL_MS = 5 * 60_000;
/** Accounting + reconcile cadence for the smart-filtration path (runtime and
 *  water-temp sampling, target roll-over, surplus reconciliation). */
const TICK_INTERVAL_MS = 30_000;
/** Minimum delay between two corrective orders (avoids fighting a dead device). */
const CORRECTION_COOLDOWN_MS = 60_000;
/** Window after an own dispatch during which order events are considered ours. */
const OWN_ORDER_GRACE_MS = 5_000;
/** An older core gives stop() no reason, so the previous instance may cut the
 *  pump on a restart; its OFF report lands in the next instance's first
 *  seconds. Until it has sent an order, a divergence this early is a startup
 *  one (corrected), not a person (stood down on). */
const STARTUP_SETTLE_MS = 60_000;

/** How long an order the device never acknowledged still authorises a
 *  corrective one. It MUST outlast `RECONCILE_INTERVAL_MS`: a device that
 *  ignores an order emits no state report, so the periodic guard is the only
 *  thing that can notice — set shorter than the guard, the guard always lands
 *  past the window and the recipe stands down on a pump that never moved,
 *  abandoning the filtration day (#28 review). The real gate is acknowledgement,
 *  not the clock: an order the pump applied makes any later change a person's,
 *  however long ago it was sent. */
const OWN_ORDER_CONFIRM_MS = RECONCILE_INTERVAL_MS + 60_000;

/** Corrective orders sent for one unresolved divergence before the recipe
 *  concludes that the pump is not listening — or that a hand is on it — and
 *  stands down (#28). */
const MAX_CORRECTION_ATTEMPTS = 2;
/**
 * `OrderSource.channel` the core stamps on its own delivery retries
 * (`order-confirmation-tracker.ts`): when an equipment or its integration comes
 * back, the last unconfirmed order is re-dispatched as
 * `{kind:"external", channel:"delivery-retry"}`.
 *
 * That replay carries OUR order, not a human's, and it lands long after the
 * own-dispatch grace — so without this exemption a network outage ends with the
 * recipe latching a dérogation against itself (#24).
 */
const RETRY_CHANNEL = "delivery-retry";

/** True when an order event is the core replaying a delivery it could not make. */
export function isDeliveryRetry(source: unknown): boolean {
  const s = source as { kind?: string; channel?: string } | null | undefined;
  return s?.kind === "external" && s.channel === RETRY_CHANNEL;
}

/** Backoff between claim retries after a denial — for the heater (e.g.
 *  not-profiled) and, since #26, for the pump too (e.g. override-active). */
const DENIED_RETRY_MS = 15 * 60_000;

function buildWindows(params: Record<string, unknown>): Window[] {
  const windows: Window[] = [];
  for (const n of [1, 2, 3]) {
    const start = params[`slot${n}_start`];
    const end = params[`slot${n}_end`];
    if (isValidHHMM(start) && isValidHHMM(end)) {
      windows.push({ index: n, start, end });
    }
  }
  return windows;
}

// ============================================================
// Slot definitions
// ============================================================

function buildSlots(): RecipeSlotDef[] {
  return [
    // Zone — required for UI scoping (recipes are listed per zone). Also
    // used as the default hint for picking the pump.
    {
      id: "zone",
      name: "Zone",
      description: "Zone the pool pump belongs to",
      type: "zone",
      required: true,
    },
    {
      id: "pump",
      name: "Pool pump",
      description: "Pump to drive on/off",
      type: "equipment",
      required: true,
      constraints: { equipmentType: "pool_pump" },
    },

    // Smart filtration (optional). Setting a water-temperature sensor turns on
    // a daily run-time target, displayed on the instance; the schedule windows
    // then act as catch-up windows toward it and solar surplus runs count too.
    {
      id: "waterTempSensor",
      name: "Water temperature sensor",
      description:
        "Equipment reading the pool water temperature. Set it to enable the daily filtration-time target. The reading is only sampled while the pump runs, so yesterday's average drives today's target.",
      type: "equipment",
      required: false,
      group: "filtration",
    },
    {
      id: "maxFiltrationHours",
      name: "Max filtration hours",
      description:
        "Daily target cap, reached at the reference temperature (default 12 h)",
      type: "number",
      required: false,
      defaultValue: 12,
      constraints: { min: 1, max: 24 },
      group: "filtration",
    },
    {
      id: "filtrationRefTemp",
      name: "Reference temperature",
      description:
        "Water temperature (°C) at which the max hours is reached (default 30)",
      type: "number",
      required: false,
      defaultValue: 30,
      constraints: { min: 10, max: 40 },
      group: "filtration",
    },
    {
      id: "minFiltrationHours",
      name: "Min filtration hours",
      description: "Daily target floor whatever the temperature (default 3 h)",
      type: "number",
      required: false,
      defaultValue: 3,
      constraints: { min: 0, max: 24 },
      group: "filtration",
    },
    {
      id: "daytimeMinHours",
      name: "Guaranteed daytime hours",
      description:
        "Minimum hours to run in broad daylight even without solar surplus (may cost peak-tariff energy). Filtration is more effective during the day.",
      type: "number",
      required: false,
      defaultValue: 3,
      constraints: { min: 0, max: 24 },
      group: "filtration",
    },
    {
      id: "runOnSurplus",
      name: "Run on solar surplus",
      description:
        "Run the pump on solar surplus during the day via the surplus arbiter (Sowel 1.39+). Inert if the arbiter is off or the home has no production.",
      type: "boolean",
      required: false,
      defaultValue: true,
      group: "filtration",
    },
    // Solar-surplus heating (optional). Setting a heat pump turns on
    // setpoint-lever heating on arbiter surplus grants only.
    {
      id: "heater",
      name: "Pool heat pump",
      description:
        "Heat pump to run on solar surplus, driven through its temperature setpoint (it must expose a 'setpoint' order). Leave empty to disable heating.",
      type: "equipment",
      required: false,
      constraints: { equipmentType: "pool_heat_pump" },
      group: "heating",
    },
    {
      id: "heatingTargetTemp",
      name: "Heating target (°C)",
      description:
        "Water temperature to reach on surplus. The setpoint is raised to this value while the arbiter grants surplus, with a 0.5 °C hysteresis.",
      type: "number",
      required: false,
      defaultValue: 28,
      constraints: { min: 15, max: 30 },
      group: "heating",
    },
    {
      id: "heaterIdleSetpoint",
      name: "Idle setpoint (°C)",
      description:
        "Setpoint held outside surplus grants. Use the heat pump's minimum so it never heats on grid power (default 10).",
      type: "number",
      required: false,
      defaultValue: 10,
      constraints: { min: 5, max: 25 },
      group: "heating",
    },

    // Slot 1 — only conditionally required: mandatory in schedule mode, optional
    // in auto mode (a water-temp sensor is set). A static `required: true` would
    // let the UI block clearing it even in auto mode, so it is marked optional
    // here and validate() enforces the schedule-mode requirement at save time.
    {
      id: "slot1_start",
      name: "Start",
      description: "Start time",
      type: "time",
      required: false,
      group: "slot1",
    },
    {
      id: "slot1_end",
      name: "End",
      description: "End time",
      type: "time",
      required: false,
      group: "slot1",
    },

    // Slot 2 — optional pair
    {
      id: "slot2_start",
      name: "Start",
      description: "Start time",
      type: "time",
      required: false,
      group: "slot2",
    },
    {
      id: "slot2_end",
      name: "End",
      description: "End time",
      type: "time",
      required: false,
      group: "slot2",
    },

    // Slot 3 — optional pair
    {
      id: "slot3_start",
      name: "Start",
      description: "Start time",
      type: "time",
      required: false,
      group: "slot3",
    },
    {
      id: "slot3_end",
      name: "End",
      description: "End time",
      type: "time",
      required: false,
      group: "slot3",
    },
  ];
}

// ============================================================
// i18n
// ============================================================

const FR: RecipeLangPack = {
  name: "Programmation pompe piscine",
  description:
    "Pilotage de pompe de piscine : créneaux horaires quotidiens, cible de temps de filtration selon la température de l'eau (option), fonctionnement sur surplus solaire (option) et chauffage PAC sur surplus solaire (option).",
  slots: {
    zone: { name: "Zone", description: "Zone de la pompe" },
    pump: { name: "Pompe de piscine", description: "Pompe à piloter" },
    slot1_start: { name: "Début", description: "Heure de mise en marche" },
    slot1_end: { name: "Fin", description: "Heure d'arrêt" },
    slot2_start: { name: "Début", description: "Heure de mise en marche" },
    slot2_end: { name: "Fin", description: "Heure d'arrêt" },
    slot3_start: { name: "Début", description: "Heure de mise en marche" },
    slot3_end: { name: "Fin", description: "Heure d'arrêt" },
    waterTempSensor: {
      name: "Sonde température eau",
      description:
        "Équipement lisant la température de l'eau. Renseignez-le pour activer la cible de temps de filtration. La mesure n'est échantillonnée que pompe en marche, donc c'est la moyenne de la veille qui fixe la cible du jour.",
    },
    maxFiltrationHours: {
      name: "Filtration max (h)",
      description:
        "Plafond de la cible quotidienne, atteint à la température de référence (défaut 12 h)",
    },
    filtrationRefTemp: {
      name: "Température de référence",
      description:
        "Température de l'eau (°C) à laquelle la filtration max est atteinte (défaut 30)",
    },
    minFiltrationHours: {
      name: "Filtration min (h)",
      description:
        "Plancher de la cible quotidienne quelle que soit la température (défaut 3 h)",
    },
    daytimeMinHours: {
      name: "Heures garanties en journée",
      description:
        "Minimum d'heures en pleine journée même sans surplus solaire (peut coûter des heures pleines). La filtration est plus efficace le jour.",
    },
    runOnSurplus: {
      name: "Tourner sur surplus solaire",
      description:
        "Fait tourner la pompe sur le surplus solaire en journée via l'arbitre de surplus (Sowel 1.39+). Inactif si l'arbitre est éteint ou sans production.",
    },
    heater: {
      name: "PAC piscine",
      description:
        "Pompe à chaleur à faire tourner sur surplus solaire, pilotée par sa consigne de température (elle doit exposer un ordre 'setpoint'). Laisser vide pour désactiver le chauffage.",
    },
    heatingTargetTemp: {
      name: "Cible de chauffage (°C)",
      description:
        "Température d'eau visée sur surplus. La consigne monte à cette valeur tant que l'arbitre accorde du surplus, avec une hystérésis de 0,5 °C.",
    },
    heaterIdleSetpoint: {
      name: "Consigne de repos (°C)",
      description:
        "Consigne maintenue hors surplus. Mettez le minimum de la PAC pour qu'elle ne chauffe jamais sur le réseau (défaut 10).",
    },
  },
  groups: {
    slot1: "Créneau 1",
    slot2: "Créneau 2",
    slot3: "Créneau 3",
    filtration: "Filtration intelligente",
    heating: "Chauffage sur surplus",
  },
};

// ============================================================
// Recipe definition
// ============================================================

export function createRecipe(): RecipeDefinition {
  return {
    id: "pool-pump-schedule",
    name: "Pool Pump Schedule",
    description:
      "Pool pump control: daily schedule windows, an optional water-temperature filtration-time target, optional solar-surplus running, and optional heat-pump pool heating on solar surplus.",
    slots: buildSlots(),
    i18n: { fr: FR },

    validate(params) {
      if (!params.zone) {
        throw new Error("Zone is required");
      }
      if (!params.pump) {
        throw new Error("Pool pump is required");
      }

      // Surplus heating: needs the water reading to gate the claim, and a
      // target strictly above the idle setpoint (equal would never disengage).
      // Checked before the slot rules so the user gets the meaningful error.
      if (typeof params.heater === "string" && params.heater) {
        if (!(
          typeof params.waterTempSensor === "string" && params.waterTempSensor
        )) {
          throw new Error(
            "Surplus heating requires a water temperature sensor",
          );
        }
        const target = Number(params.heatingTargetTemp ?? 28);
        const idle = Number(params.heaterIdleSetpoint ?? 10);
        if (
          Number.isFinite(target) &&
          Number.isFinite(idle) &&
          target <= idle
        ) {
          throw new Error("Heating target must be above the idle setpoint");
        }
      }

      // In schedule mode (no water-temp sensor) slot 1 is required; in AUTO
      // mode (a water sensor is set) windows are optional — the temperature
      // target drives filtration, so a bare auto config is valid.
      const autoMode =
        typeof params.waterTempSensor === "string" && !!params.waterTempSensor;
      if (!autoMode && (!params.slot1_start || !params.slot1_end)) {
        throw new Error("Slot 1 start and end are required");
      }

      // Slots 2 and 3: start and end come as a pair.
      for (const n of [2, 3]) {
        const start = params[`slot${n}_start`];
        const end = params[`slot${n}_end`];
        if (start && !end) {
          throw new Error(`Slot ${n} end is required when start is set`);
        }
        if (end && !start) {
          throw new Error(`Slot ${n} start is required when end is set`);
        }
      }

      // Every configured window must have start != end.
      for (const n of [1, 2, 3]) {
        const start = params[`slot${n}_start`];
        const end = params[`slot${n}_end`];
        if (start && end && start === end) {
          throw new Error(`Slot ${n} start and end must differ`);
        }
      }

      // Smart filtration: the floor must not exceed the cap.
      const maxH = Number(params.maxFiltrationHours ?? 12);
      const minH = Number(params.minFiltrationHours ?? 3);
      if (Number.isFinite(maxH) && Number.isFinite(minH) && minH > maxH) {
        throw new Error(
          "Min filtration hours must not exceed max filtration hours",
        );
      }
    },

    createInstance(params, ctx) {
      const pumpId = String(params.pump);
      const windows = buildWindows(params);

      // Smart-filtration params (all optional). A water-temperature sensor
      // turns on the daily run-time target; runOnSurplus adds arbiter-driven
      // runs. With neither, this recipe behaves exactly like v1.1.0.
      const waterTempSensorId =
        typeof params.waterTempSensor === "string" && params.waterTempSensor
          ? params.waterTempSensor
          : null;
      const hasTarget = waterTempSensorId !== null;
      const maxHours = Number(params.maxFiltrationHours ?? 12);
      const refTemp = Number(params.filtrationRefTemp ?? 30);
      const minHours = Number(params.minFiltrationHours ?? 3);
      const daytimeMinHours = Number(params.daytimeMinHours ?? 3);
      const runOnSurplus = params.runOnSurplus !== false; // default on in auto mode

      // Surplus heating (v1.5.0, all optional — inert when no heater is set).
      const heaterId =
        typeof params.heater === "string" && params.heater
          ? params.heater
          : null;
      const hasHeater = heaterId !== null; // validate() guarantees a water sensor with it
      const heatingTargetTemp = Number(params.heatingTargetTemp ?? 28);
      const heaterIdleSetpoint = Number(params.heaterIdleSetpoint ?? 10);
      const HEAT_HYSTERESIS_C = 0.5;
      const DAY_START_HOUR = 6; // filtration-day reset (early morning): the target is set
      // for the day ahead, so the pre-boundary hours are the last-resort deadline window
      // and the pump favours surplus/off-peak/daytime first. Independent of tariff timing.
      const BOOTSTRAP_TEMP = 24; // day-one estimate with no history and no reading

      const waterTempAlias = ((): string => {
        if (!waterTempSensorId) return "temperature";
        const bindings =
          ctx.equipmentManager.getDataBindingsWithValues?.(waterTempSensorId) ??
          [];
        const byCat = (c: string) =>
          bindings.find((b) => (b as { category?: string }).category === c)
            ?.alias;
        return (
          byCat("temperature_water") ??
          byCat("temperature") ??
          bindings.find((b) => b.alias === "temperature")?.alias ??
          "temperature"
        );
      })();

      const pumpName = (): string =>
        ctx.equipmentManager.getById(pumpId)?.name ?? pumpId.slice(0, 8);

      const num = (v: unknown, d = 0): number =>
        typeof v === "number" && Number.isFinite(v) ? v : d;

      const startTimers = new Map<number, ReturnType<typeof setTimeout>>();
      const endTimers = new Map<number, ReturnType<typeof setTimeout>>();
      const unsubs: Array<() => void> = [];
      let guardTimer: ReturnType<typeof setInterval> | null = null;
      let accountTimer: ReturnType<typeof setInterval> | null = null;
      let lastOwnDispatch = 0;
      const startedAt = Date.now();
      let prevInstanceCut = false;
      /** Spec 166 — one error line per instance, not one per tick. */
      let reportNeedFailureLogged = false;
      let lastCorrection = 0;
      let correctionAttempts = 0; // #28 — bounded fight, reset when it resolves
      // #28 — the sharp signal. A pump that reported the state we ordered has
      // applied it; anything that moves it afterwards is a hand, however soon.
      // Only an order the device NEVER acknowledged can justify a corrective
      // one. Without this, a cut 10 s after the recipe started the pump read as
      // "the device did not apply it" and was argued with.
      let lastSent: "ON" | "OFF" | null = null;
      let lastSentLanded = false;
      let lastAccountAt: number | null = null;
      let lastAutoDesired: "ON" | "OFF" | null = null; // last auto desired-state, for transition logging
      let deadlineLatched = false; // once the deadline catch-up engages tonight, hold it (no threshold chatter)
      let daytimeFloorLatched = false; // same, for the deferred daytime floor at its sunset crossing
      let stopped = false;

      // Surplus arbiter (spec 140) state.
      let claim: CapacityHandle | null = null;
      let arbiterGranted = false;
      // #26 — a denied handle is an answer, not a claim: it is dropped and
      // retried sparsely, so a transient denial (override-active lasts 2 h)
      // cannot silently become a permanent one.
      let pumpDeniedLogged = false;
      let lastPumpDeniedAt = 0;
      let tickScheduled = false;

      // Heater claim state (v1.5.0) — a second, independent claim.
      let heaterClaim: CapacityHandle | null = null;
      let heaterGranted = false;
      let heaterDeniedLogged = false;
      let lastHeaterDeniedAt = 0; // backoff so denied retries don't spam the arbiter journal
      let lastHeaterDispatch = 0;
      let lastHeaterCorrection = 0;
      let lastCommandedSetpoint: number | null = null; // what WE last sent, null before first send

      async function sendOrder(value: "ON" | "OFF"): Promise<void> {
        lastOwnDispatch = Date.now();
        lastSent = value;
        // #28 — a re-assertion of a state the device ALREADY holds changes
        // nothing, so no state report ever comes back and the order would stay
        // "never acknowledged" for the whole confirmation window. A window edge
        // re-asserts unconditionally, so schedule mode opened that hole twice a
        // day per window: a cut 20 s after it reopened the original incident.
        lastSentLanded = readPumpState() === value;
        await ctx.dispatchOrder(pumpId, "state", value);
      }

      async function dispatch(value: "ON" | "OFF"): Promise<void> {
        try {
          // Hard sequencing rule: the heater setpoint is lowered BEFORE any
          // pump OFF this recipe sends — the heat pump must be told to stop
          // heating before its water flow goes away. Under a heater
          // dérogation the user owns the setpoint: never clobber it here.
          if (
            value === "OFF" &&
            hasHeater &&
            ctx.state.get("heaterOverride") !== true &&
            lastCommandedSetpoint !== null &&
            lastCommandedSetpoint !== heaterIdleSetpoint
          ) {
            await dispatchHeaterSetpoint(heaterIdleSetpoint);
          }
          await sendOrder(value);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.log(`Order ${value} failed on pump ${pumpName()}: ${msg}`, "error");
        }
      }

      function setIfChanged(key: string, value: unknown): void {
        if (ctx.state.get(key) !== value) ctx.state.set(key, value);
      }

      /** Observed pump state, null when the core cannot expose it. */
      function readPumpState(): "ON" | "OFF" | null {
        const bindings =
          ctx.equipmentManager.getDataBindingsWithValues?.(pumpId);
        const binding = bindings?.find((b) => b.alias === "state");
        return binding ? normalizePumpState(binding.value) : null;
      }

      /** Water temperature (°C), null when unavailable — valid only while running. */
      function readWaterTemp(): number | null {
        if (!waterTempSensorId) return null;
        const bindings =
          ctx.equipmentManager.getDataBindingsWithValues?.(waterTempSensorId);
        const b =
          bindings?.find((x) => x.alias === waterTempAlias) ??
          bindings?.find((x) => x.alias === "temperature");
        return b ? normalizeTemp(b.value) : null;
      }

      // ── Surplus heating (v1.5.0) ──

      const heaterName = (): string =>
        heaterId
          ? (ctx.equipmentManager.getById(heaterId)?.name ??
            heaterId.slice(0, 8))
          : "?";

      /** Observed heater setpoint (°C), null when the core cannot expose it. */
      function readHeaterSetpoint(): number | null {
        if (!heaterId) return null;
        const bindings =
          ctx.equipmentManager.getDataBindingsWithValues?.(heaterId);
        const b = bindings?.find((x) => x.alias === "setpoint");
        return b ? normalizeTemp(b.value) : null;
      }

      /**
       * Heating still wanted, with a 0.5 °C hysteresis latched in state:
       * satisfied at the target, re-engaged half a degree below it. An
       * unreadable water temperature keeps the last latch (self-corrects on
       * the first valid reading once the pump runs).
       */
      function heatingNeeded(): boolean {
        if (!hasHeater) return false;
        const t = readWaterTemp();
        if (t !== null) {
          if (t >= heatingTargetTemp) setIfChanged("heatSatisfied", true);
          else if (t <= heatingTargetTemp - HEAT_HYSTERESIS_C)
            setIfChanged("heatSatisfied", false);
        }
        return ctx.state.get("heatSatisfied") !== true;
      }

      /** Send the heater setpoint order; errors are logged, never thrown. */
      async function dispatchHeaterSetpoint(value: number): Promise<void> {
        if (!heaterId) return;
        lastHeaterDispatch = Date.now();
        lastCommandedSetpoint = value;
        try {
          await ctx.dispatchOrder(heaterId, "setpoint", value);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.log(
            `Setpoint ${value}°C failed on heat pump ${heaterName()}: ${msg}`,
            "error",
          );
        }
      }

      /**
       * The heater is engaged (setpoint at target) only when ALL hold: the
       * arbiter granted its claim, heating is still needed, and the pump is
       * OBSERVED running — the heat pump must never work without water flow.
       *
       * Deliberately absent: any surplus test of the recipe's own (#22). While
       * the claim is granted, whether the surplus still covers it is the
       * arbiter's question, not this recipe's.
       */
      function heaterEngaged(): boolean {
        return (
          hasHeater &&
          // #564 — the PAC depends on the pump's own surplus grant. No pump
          // grant means no water flow, so heating must not engage — and it
          // disengages the instant the arbiter revokes the pump, even while the
          // heater's own claim is still shielded by its minOn.
          arbiterGranted &&
          heaterGranted &&
          heatingNeeded() &&
          readPumpState() === "ON" &&
          ctx.state.get("override") !== true &&
          ctx.state.get("heaterOverride") !== true
        );
      }

      /**
       * Hold the heater claim while heating is wanted. The claim is separate
       * from the pump's, slack "high" (first shed), and declares ONLY the
       * heater's own watts: the pump holds its own claim (manageClaim, wanted
       * whenever heating needs water flow), so each load is attributed to
       * itself on the timeline. Zero-import is preserved because the arbiter
       * grants the heater's watts on top of the pump's already-granted draw,
       * and the pump — higher priority — is served first and shed last.
       */
      function manageHeaterClaim(): void {
        if (!hasHeater) return;
        let enabled = false;
        try {
          enabled =
            !!ctx.helpers.energy &&
            ctx.helpers.energy.getCapacityState().enabled;
        } catch {
          enabled = false;
        }
        const want =
          enabled &&
          // #564 — claim (and hold) the heater only while the pump holds its
          // own surplus grant. This both orders the ensemble (pump served
          // first, heater on top) and couples them: when the arbiter revokes
          // the pump, arbiterGranted drops, want goes false, and the heater
          // claim is released the same tick — so the PAC leaves "accordé"
          // instead of heating dry until its own minOn window lapses.
          arbiterGranted &&
          heatingNeeded() &&
          // #22 — no surplus test here. The recipe asks for capacity and holds
          // the claim until the arbiter takes it back; the arbiter alone owns
          // the exit. v1.6.3 watched the signed grid balance and released the
          // claim itself after ~3 min of import, to escape the heater's own
          // `minOnS` shield. That made the recipe a second, faster surplus
          // authority: the arbiter never revoked this load (27 grants, 0
          // revokes over a week on the reference installation), so its timeline
          // showed a mute "libéré" instead of "surplus retiré", its short-cycle
          // metric counted nothing, and `minOffS` never armed. The shield is
          // configuration, not code: set the heat pump's `minOnS` to 0 and the
          // arbiter revokes on its own `releaseHoldS`.
          ctx.state.get("override") !== true &&
          ctx.state.get("heaterOverride") !== true;
        if (want && !heaterClaim && ctx.helpers.energy) {
          // Each denied claimCapacity() writes a row in the arbiter journal:
          // retry sparsely, not on every 30 s tick, until the profile is set.
          if (Date.now() - lastHeaterDeniedAt < DENIED_RETRY_MS) return;
          const nominal = (id: string): number | null => {
            const eq = ctx.equipmentManager.getById(id) as {
              energyProfile?: { nominalPowerW?: number };
            } | null;
            const w = eq?.energyProfile?.nominalPowerW;
            return typeof w === "number" && Number.isFinite(w) && w > 0
              ? w
              : null;
          };
          try {
            const heaterW = nominal(heaterId!);
            heaterClaim =
              ctx.helpers.energy.claimCapacity({
                equipmentId: heaterId!,
                // Reserve only the heater's OWN watts — the pump holds its own
                // claim (see manageClaim), so bundling would double-count and
                // paint the pump "hors pilotage" in the arbiter timeline (#12).
                ...(heaterW !== null ? { watts: heaterW } : {}),
                // Tolerance now comes from the heater equipment's energyProfile (#14 / core #550).
                slack: "high", // lowest urgency — served last, shed first
                note: "pool heating on surplus",
                onGranted: () => {
                  heaterGranted = true;
                  ctx.log(
                    `Surplus granted for heat pump ${heaterName()}${progress()}`,
                  );
                  scheduleTick();
                },
                onRevoked: (why: string) => {
                  heaterGranted = false;
                  ctx.log(
                    `Heating surplus revoked by the arbiter (${why})${progress()}`,
                  );
                  scheduleTick();
                },
              }) ?? null;
            if (heaterClaim && heaterClaim.status() === "denied") {
              lastHeaterDeniedAt = Date.now();
              if (!heaterDeniedLogged) {
                heaterDeniedLogged = true;
                const why = heaterClaim.deniedReason ?? "unknown";
                ctx.log(
                  why === "not-profiled"
                    ? `Heating denied by the arbiter: heat pump ${heaterName()} has no energy profile. Fill in its profile (comfort class, rated power, minOnS/minOffS) in Equipments.`
                    : `Heating denied by the arbiter (${why})`,
                  "warn",
                );
              }
              heaterClaim.release();
              heaterClaim = null; // retry on a later tick (the profile may get set)
            } else if (heaterClaim) {
              heaterDeniedLogged = false;
            }
          } catch (err) {
            ctx.logger.error({ err }, "pool-pump: heater claimCapacity failed");
            heaterClaim = null;
          }
        } else if (!want && heaterClaim) {
          try {
            heaterClaim.release();
          } catch {
            /* a broken handle must not break the recipe */
          }
          heaterClaim = null;
          if (heaterGranted) {
            heaterGranted = false;
            scheduleTick(); // the pump may have been held ON by this grant only
          }
        }
      }

      /**
       * Drive the setpoint toward the engaged/idle value. Transitions dispatch
       * immediately; drift against a readable setpoint binding is corrected
       * under the same cooldown discipline as the pump. Stands down under a
       * heater dérogation (manual setpoint change).
       */
      function reconcileHeater(reason: string): void {
        if (!hasHeater) return;
        const engaged = heaterEngaged();
        setIfChanged(
          "heating",
          engaged ? "en cours" : heaterGranted ? "attente pompe" : null,
        );
        if (ctx.state.get("heaterOverride") === true) return;
        const desired = engaged ? heatingTargetTemp : heaterIdleSetpoint;
        if (lastCommandedSetpoint !== desired) {
          ctx.log(
            engaged
              ? `Heat pump ${heaterName()} → setpoint ${desired}°C via surplus (${reason})${progress()}`
              : `Heat pump ${heaterName()} → idle setpoint ${desired}°C (${reason})${progress()}`,
          );
          void dispatchHeaterSetpoint(desired);
          return;
        }
        // Drift guard: skip inside the own-order grace — right after we sent a
        // setpoint the device binding is still the stale pre-order value, and
        // correcting against it would double-send every transition.
        const actual = readHeaterSetpoint();
        if (
          actual !== null &&
          Math.abs(actual - desired) > 0.25 &&
          Date.now() - lastHeaterDispatch >= OWN_ORDER_GRACE_MS &&
          Date.now() - lastHeaterCorrection >= CORRECTION_COOLDOWN_MS
        ) {
          lastHeaterCorrection = Date.now();
          ctx.log(
            `Reconciliation (${reason}) — heat pump ${heaterName()} setpoint ${actual}°C instead of ${desired}°C, corrective order`,
            "warn",
          );
          void dispatchHeaterSetpoint(desired);
        }
      }

      // Daylight bounds from the core, with a fixed fallback.
      const daytimeMin = (): { sr: number; ss: number } => {
        try {
          const sun = ctx.helpers.getSunlight?.();
          const parse = (s: unknown, d: number) => {
            if (typeof s !== "string") return d;
            const m = toMinutes(s);
            return Number.isFinite(m) ? m : d;
          };
          return {
            sr: parse(sun?.sunrise, 8 * 60),
            ss: parse(sun?.sunset, 20 * 60),
          };
        } catch {
          return { sr: 8 * 60, ss: 20 * 60 }; // a throwing helper must not break control
        }
      };
      function isDaytime(now: Date): boolean {
        const { sr, ss } = daytimeMin();
        const m = minutesOfDay(now);
        return m >= sr && m <= ss;
      }
      /** Now falls inside a configured off-peak (HC) slot. */
      function inHcSlot(now: Date): boolean {
        try {
          const t = ctx.helpers.getTariff?.();
          if (!t?.configured || !Array.isArray(t.offPeakToday)) return false;
          const m = minutesOfDay(now);
          return t.offPeakToday.some((s) => {
            const a = toMinutes(s?.start);
            const b = toMinutes(s?.end);
            if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
            return a < b ? m >= a && m < b : m >= a || m < b; // handles midnight-crossing
          });
        } catch {
          return false; // a throwing tariff helper must not break control
        }
      }
      /** Filtration-day key: rolls at DAY_START_HOUR so the pre-dawn night belongs
       *  to the previous filtration day and is filled LAST (daytime bias). */
      function filtrationDay(now: Date): string {
        const d = new Date(now);
        if (d.getHours() < DAY_START_HOUR) d.setDate(d.getDate() - 1);
        return localDay(d);
      }
      /** Final guarantee: if the remaining target can no longer be met before the
       *  filtration-day boundary, run now. Tariff-agnostic — it lands on off-peak
       *  when the contract has a slot before the boundary (rule 2 fires first),
       *  otherwise on peak as a last resort. */
      function deadlineCatchUp(now: Date): boolean {
        if (isDaytime(now)) {
          deadlineLatched = false; // a new day: forget last night's latch
          return false; // daytime is covered by rules 1-3
        }
        const targetH = num(ctx.state.get("targetHours"));
        const remainingH =
          targetH - num(ctx.state.get("runSecondsToday")) / 3600;
        if (remainingH <= 0) return false;
        // Sticky: the instant remainingH meets the time left until the day
        // boundary, the pump MUST run to hit the target, and running only lowers
        // remainingH — there is never a reason to switch back OFF tonight. Latching
        // avoids the knife-edge chatter of a bare `remainingH >= hoursUntilBoundary`
        // (the two values sit within a tick of each other at the crossing).
        if (deadlineLatched) return true;
        const m = minutesOfDay(now);
        const dayStartM = DAY_START_HOUR * 60;
        const hoursUntilBoundary =
          (m < dayStartM ? dayStartM - m : dayStartM + 1440 - m) / 60;
        if (remainingH >= hoursUntilBoundary) {
          deadlineLatched = true; // no slack left → run now and hold
          return true;
        }
        return false;
      }

      /** Today's run time has not reached the target (always true without one). */
      function belowTarget(): boolean {
        if (!hasTarget) return true;
        const targetH = ctx.state.get("targetHours");
        if (typeof targetH !== "number" || targetH <= 0) return true; // no valid gate yet
        return num(ctx.state.get("runSecondsToday")) < targetH * 3600;
      }
      /** Deferred daytime floor: still guarantees the daytime minimum, but prefers
       *  free surplus and off-peak first — it only forces the pump (peak price)
       *  once the remaining daytime deficit can no longer be met before sunset.
       *  Keyed on sunset, so it is independent of when the contract's off-peak
       *  slots fall. Any daytime running (surplus/off-peak/floor) counts toward
       *  the minimum, so on a sunny day this rarely fires. */
      function daytimeFloorDue(now: Date): boolean {
        if (!isDaytime(now)) {
          daytimeFloorLatched = false; // sun down: the floor no longer applies
          return false;
        }
        const deficitH =
          daytimeMinHours - num(ctx.state.get("daytimeSecondsToday")) / 3600;
        if (deficitH <= 0) {
          daytimeFloorLatched = false; // minimum met → drop the latch
          return false;
        }
        // Sticky, exactly like the night deadline: once the floor engages (the
        // deficit can no longer be met before sunset) there is no slack left to
        // defer, and running only shrinks the deficit — never a reason to switch
        // back OFF before sunset. Latching avoids the knife-edge chatter of a bare
        // `deficitH >= hoursUntilSunset` right at the crossing.
        if (daytimeFloorLatched) return true;
        const { ss } = daytimeMin();
        const hoursUntilSunset = (ss - minutesOfDay(now)) / 60;
        if (deficitH >= hoursUntilSunset) {
          daytimeFloorLatched = true; // can't defer past sunset → run now and hold
          return true;
        }
        return false;
      }

      /**
       * Priority ladder. Optional forced windows always win. Then, in target
       * mode and only while the daily target is unmet: solar surplus (free,
       * partial ok) → off-peak (afternoon then night) → a guaranteed daytime
       * floor (may cost peak energy) → the pre-dawn night safety net.
       */
      function desiredState(now: Date): "ON" | "OFF" {
        if (activeWindow(now, windows) !== null) return "ON"; // optional forced windows
        // A granted heater claim holds the pump: heating implies water flow,
        // even once the filtration target is met (free energy, and the extra
        // run time counts toward filtration anyway). Gated on the pump's own
        // grant too (#564): the PAC cannot run without the pump, so the moment
        // the arbiter revokes the pump this rung stops holding it ON to feed a
        // heater that can no longer heat.
        if (hasHeater && arbiterGranted && heaterGranted && heatingNeeded())
          return "ON";
        if (!hasTarget) return "OFF"; // schedule-only (v1.1.0)
        if (!belowTarget()) return "OFF"; // daily target reached → stop
        if (runOnSurplus && arbiterGranted) return "ON"; // 1. solar surplus (free/partial)
        if (inHcSlot(now)) return "ON"; // 2. off-peak — ANY configured slot, whenever the contract places it
        if (daytimeFloorDue(now)) return "ON"; // 3. daytime minimum, deferred toward sunset (prefers 1-2)
        if (deadlineCatchUp(now)) return "ON"; // 4. deadline before the day boundary → target always met
        return "OFF";
      }

      // Mirrors desiredState's branch order so the decision log names the rule
      // the ladder actually took.
      // Two wordings (#32): `label` is shown on the recipe row (`summary`,
      // `currentSlot`), `log` goes to the logs, which are in English.
      function currentReason(now: Date): { label: string; log: string } {
        const w = activeWindow(now, windows);
        if (w) return { label: windowLabel(w), log: windowLabel(w) };
        if (hasHeater && arbiterGranted && heaterGranted && heatingNeeded())
          return {
            label: "chauffage PAC (surplus)",
            log: "heat pump heating (surplus)",
          };
        if (runOnSurplus && arbiterGranted)
          return { label: "surplus", log: "surplus" };
        if (inHcSlot(now)) return { label: "heures creuses", log: "off-peak" };
        if (daytimeFloorDue(now))
          return { label: "journée", log: "daytime floor" };
        return { label: "rattrapage (échéance)", log: "deadline catch-up" };
      }
      function syncStateLabels(now: Date, expected: "ON" | "OFF"): void {
        setIfChanged("status", expected === "ON" ? "running" : "idle");
        setIfChanged(
          "currentSlot",
          expected === "ON" ? currentReason(now).label : null,
        );
      }

      /** Compact progress string for the decision logs (audit trail). */
      function progress(): string {
        if (!hasTarget) return "";
        const run = num(ctx.state.get("runSecondsToday")) / 3600;
        const tgt = num(ctx.state.get("targetHours"));
        const day = num(ctx.state.get("daytimeSecondsToday")) / 3600;
        return ` [${run.toFixed(1)}/${tgt.toFixed(1)} h, daytime ${day.toFixed(1)}/${daytimeMinHours} h]`;
      }
      /** One-line decision log, so a later audit shows WHY the pump moved. */
      function logLine(
        expected: "ON" | "OFF",
        now: Date,
        trigger: string,
      ): string {
        if (expected === "ON") {
          return `Pump ${pumpName()} → ON via ${currentReason(now).log} (${trigger})${progress()}`;
        }
        const why =
          hasTarget && !belowTarget()
            ? "target reached"
            : "no favourable hour";
        return `Pump ${pumpName()} → OFF, ${why} (${trigger})${progress()}`;
      }

      /** Publish the filtration-target figures for the instance UI. */
      function updateTargetDisplay(): void {
        if (!hasTarget) return;
        const targetH = num(ctx.state.get("targetHours"));
        const runH = num(ctx.state.get("runSecondsToday")) / 3600;
        setIfChanged("runHoursToday", Math.round(runH * 10) / 10);
        setIfChanged(
          "remainingHours",
          Math.max(0, Math.round((targetH - runH) * 10) / 10),
        );
      }

      /** Short human-readable status line for the recipe card (the core renders
       *  `state.summary`): progress toward the daily target and the active rule. */
      function updateSummary(now: Date): void {
        if (!hasTarget) {
          setIfChanged(
            "summary",
            readPumpState() === "ON"
              ? "Filtration en cours"
              : "Filtration à l'arrêt",
          );
          return;
        }
        const targetH = num(ctx.state.get("targetHours"));
        const runH = num(ctx.state.get("runSecondsToday")) / 3600;
        const fmt = (h: number): string =>
          (Number.isInteger(h)
            ? String(h)
            : (Math.round(h * 10) / 10).toFixed(1)
          ).replace(".", ",");
        const prog = `${fmt(Math.round(runH * 10) / 10)}/${fmt(targetH)} h`;
        const heat = hasHeater && heaterEngaged() ? " · chauffage" : "";
        if (ctx.state.get("override") === true) {
          setIfChanged("summary", `Filtration ${prog} · dérogation`);
        } else if (desiredState(now) === "ON") {
          setIfChanged(
            "summary",
            `Filtration ${prog} · ${currentReason(now).label}${heat}`,
          );
        } else if (targetH > 0 && runH >= targetH) {
          setIfChanged(
            "summary",
            `Filtration ${fmt(targetH)} h · cible atteinte${heat}`,
          );
        } else {
          setIfChanged("summary", `Filtration ${prog} · en attente`);
        }
      }

      /** Force the desired state to the device (used at schedule edges — the
       *  order is re-asserted even when the device already matches). */
      async function fireEdge(reason: string): Promise<void> {
        const now = new Date();
        const expected = desiredState(now);
        syncStateLabels(now, expected);
        ctx.log(logLine(expected, now, reason));
        await dispatch(expected);
      }

      /** Reconcile the observed state toward the desired one, sending only on
       *  mismatch. `corrective` = drift/guard (warn + cooldown); otherwise a
       *  normal transition (info, no cooldown). Stands down under a dérogation. */
      /** #28 — hand the pump back to whoever is driving it: latch the
       *  dérogation, say so once, and let scheduleTick release the claim (or
       *  keep it if the pump is the one running) and park the heater. */
      function standDown(message: string, level: "warn" | "info" = "warn"): void {
        if (ctx.state.get("override") === true) return;
        ctx.state.set("override", true);
        correctionAttempts = 0;
        ctx.log(message, level);
        // Release the claim (or keep it if the pump is the one running) and
        // park the heater setpoint: no water flow, no heating.
        scheduleTick();
      }

      function reconcile(
        reason: string,
        corrective: boolean,
        startupPass = false,
      ): void {
        const now = new Date();
        const actual = readPumpState();
        // Only an OFF: a previous instance's cut. A pump switched ON early is
        // somebody's, and is never argued with.
        const startup =
          startupPass ||
          (prevInstanceCut &&
            actual === "OFF" &&
            lastSent === null &&
            Date.now() - startedAt < STARTUP_SETTLE_MS);
        if (actual !== null && actual === lastSent) lastSentLanded = true;
        if (ctx.state.get("override") === true) {
          // #28 — dérogations are routine now, so the labels must not freeze on
          // an intent the recipe is not applying: `status` follows the pump, so
          // stop() sends its spec 082 OFF when the pump is actually running and
          // stays quiet when it is not.
          if (actual !== null) {
            setIfChanged("status", actual === "ON" ? "running" : "idle");
            setIfChanged("currentSlot", null);
          }
          return;
        }
        const expected = desiredState(now);
        syncStateLabels(now, expected);
        if (actual === null) return;
        if (actual === expected) {
          correctionAttempts = 0; // the divergence resolved: fresh budget
          return;
        }
        if (corrective && hasTarget && expected !== lastAutoDesired) {
          // The ladder itself moved and the 30 s tick has not acted on it yet:
          // that is a transition, not a divergence somebody caused. Log it as
          // the normal rule-named transition, not a drift correction. This is
          // why `lastAutoDesired` is refreshed on every dispatch below — left
          // stale for a tick, it made a hand-cut look like a ladder move and
          // waved it straight past the stand-down gate (#28).
          lastAutoDesired = expected;
          ctx.log(logLine(expected, now, reason));
        } else if (corrective) {
          // #28 — a divergence the recipe did not cause is a PERSON, not a
          // drift, and a person is never argued with. The corrective order
          // exists for one case only (issue #1): a device that did not apply an
          // order the recipe sent, which means an order it never acknowledged,
          // recently. A wall switch emits no order event, only a state report,
          // so this is the only place that case can be caught. Latch the
          // dérogation and send nothing: on 2026-09-13 the recipe switched the
          // pump back on 14 s after it was cut at the wall, twice, while the
          // sand filter's valve was being worked on.
          const neverAcknowledged = !lastSentLanded && lastSent === expected;
          const unapplied =
            neverAcknowledged &&
            Date.now() - lastOwnDispatch <= OWN_ORDER_CONFIRM_MS;
          if (!startup && !unapplied) {
            if (neverAcknowledged) {
              // The pump never moved at all: an order it has ignored for longer
              // than the window. Nobody touched anything — do not blame one.
              standDown(
                `Pump ${pumpName()} still ${actual}: the ${expected} order was never applied. Override: the recipe stops insisting${progress()}`,
              );
              return;
            }
            standDown(
              `Pump ${pumpName()} went ${actual} without an order from the recipe. Override: the recipe stands down${progress()}`,
            );
            return;
          }
          // The order really was never applied — but that reading has to be
          // bounded, or a pump that never listens is nudged once a minute for
          // ever.
          if (correctionAttempts >= MAX_CORRECTION_ATTEMPTS) {
            standDown(
              `Pump ${pumpName()} still ${actual} after ${MAX_CORRECTION_ATTEMPTS} corrective orders. Override: the recipe stops insisting${progress()}`,
            );
            return;
          }
          if (Date.now() - lastCorrection < CORRECTION_COOLDOWN_MS) return;
          lastCorrection = Date.now();
          correctionAttempts += 1;
          ctx.log(
            `Reconciliation (${reason}) — pump ${pumpName()} ${actual} instead of ${expected}, corrective order${progress()}`,
            "warn",
          );
        } else {
          ctx.log(logLine(expected, now, reason));
        }
        lastAutoDesired = expected; // acted on: a later divergence is not a move
        void dispatch(expected);
      }

      /** (Re)compute today's filtration target. Prefers yesterday's average
       *  water temperature when available, else the current reading, else the
       *  bootstrap estimate. */
      function computeTarget(): void {
        if (!hasTarget) return;
        const yTemp = ctx.state.get("waterTempYesterday");
        const known = typeof yTemp === "number";
        const seed = known
          ? (yTemp as number)
          : (readWaterTemp() ?? BOOTSTRAP_TEMP);
        const target = computeTargetHours(seed, {
          maxHours,
          refTemp,
          minHours,
        });
        ctx.state.set("targetHours", target);
        ctx.state.set("waterTempUsed", Math.round(seed * 10) / 10);
        ctx.log(
          `Filtration target for the day: ${target} h (water ${Math.round(seed * 10) / 10} °C, ${known ? "yesterday's average" : "initial estimate"})`,
        );
      }

      /** Roll the daily counters over, finalise yesterday's average water
       *  temperature and compute today's filtration target. */
      function rolloverIfNeeded(now: Date): void {
        const today = filtrationDay(now);
        if (ctx.state.get("day") === today) return;
        const firstInit = ctx.state.get("day") == null;
        if (!firstInit && hasTarget) {
          // Auto-mode backstop: a genuine day boundary lifts any lingering manual
          // dérogation so it never outlives the filtration day. Auto-only on
          // purpose — the H-1 latch existed only in bare auto mode (no window
          // edges to clear it); schedule mode keeps its documented contract of
          // holding the dérogation until the next configured window edge.
          if (ctx.state.get("override") === true) {
            ctx.state.set("override", false);
            ctx.log(
              `Override lifted: new filtration day on ${pumpName()}`,
            );
          }
          // A manual setpoint change stands until the filtration-day rollover.
          if (ctx.state.get("heaterOverride") === true)
            ctx.state.set("heaterOverride", false);
          const count = num(ctx.state.get("tempCountToday"));
          if (count > 0) {
            ctx.state.set(
              "waterTempYesterday",
              Math.round((num(ctx.state.get("tempSumToday")) / count) * 10) /
                10,
            );
          }
        }
        computeTarget();
        ctx.state.set("day", today);
        ctx.state.set("runSecondsToday", 0);
        ctx.state.set("daytimeSecondsToday", 0);
        ctx.state.set("tempSumToday", 0);
        ctx.state.set("tempCountToday", 0);
        lastAutoDesired = null; // re-evaluate the ladder after the daily reset
        deadlineLatched = false; // fresh day, fresh target: drop the deadline latch
        daytimeFloorLatched = false; // and the daytime-floor latch
      }

      /** Accumulate run time and sample the water temperature while running. */
      function account(now: Date): void {
        const nowMs = now.getTime();
        const running = readPumpState() === "ON";
        if (lastAccountAt !== null && running) {
          const dt = (nowMs - lastAccountAt) / 1000;
          if (dt > 0 && dt < 3600) {
            ctx.state.set(
              "runSecondsToday",
              num(ctx.state.get("runSecondsToday")) + dt,
            );
            if (isDaytime(now)) {
              ctx.state.set(
                "daytimeSecondsToday",
                num(ctx.state.get("daytimeSecondsToday")) + dt,
              );
            }
          }
          if (hasTarget) {
            const t = readWaterTemp();
            if (t !== null) {
              ctx.state.set(
                "tempSumToday",
                num(ctx.state.get("tempSumToday")) + t,
              );
              ctx.state.set(
                "tempCountToday",
                num(ctx.state.get("tempCountToday")) + 1,
              );
            }
          }
        }
        lastAccountAt = nowMs;
      }

      /**
       * Hold a surplus claim in the PUMP's own name while it still needs to run
       * today: for filtration (below the daily target) OR because a granted
       * heater needs water flow. Claiming the pump's own watts here — rather
       * than bundling them into the heater claim — is what makes the pump show
       * as "accordé" on the arbiter timeline while heating instead of "hors
       * pilotage": its draw is attributed to the load that actually runs it.
       */
      /**
       * Spec 166 — tell the arbiter whether each granted load needs current
       * right now. Neither the pump nor the pool heat pump has a power meter of
       * its own on a typical installation, so the arbiter has no measurement to
       * read: without this the arbitration surface can only ever show them
       * "accordé", however long they sit under a grant doing nothing.
       *
       * The signals are the ones the recipe already uses to drive the hardware,
       * so a declaration cannot drift from what it actually does:
       *
       * - the heater reports `heaterEngaged()`, NOT `heatingNeeded()`. The two
       *   differ exactly in the "attente pompe" window this recipe already
       *   names in its own state: the heater claim is granted and its watts are
       *   reserved, while the pump is not running yet, so the setpoint stays
       *   parked at idle and the PAC draws nothing. That window is what this
       *   declaration exists to describe;
       * - the pump reports `pumpDrawing()`: its own ON/OFF decision, with the
       *   observed state allowed to veto it. That decision can be OFF under a
       *   held claim (a claim kept alive because heating wants water flow,
       *   while the day's filtration target is already met and the heater's own
       *   claim has not been granted yet), and the veto covers a pump that is
       *   commanded ON but not actually running.
       *
       * The call is optional (`?.`): on a core without spec 166 the method is
       * absent and the recipe keeps working unchanged.
       */
      function reportNeeds(now: Date): void {
        // Separate try blocks: a core whose handle throws on one load must not
        // cost the other its declaration. Logged once per instance, because a
        // persistently throwing core would otherwise write 2880 error lines a
        // day for a purely cosmetic feature.
        try {
          claim?.reportNeed?.(pumpDrawing(now));
        } catch (err) {
          logReportNeedFailure(err);
        }
        try {
          heaterClaim?.reportNeed?.(heaterEngaged());
        } catch (err) {
          logReportNeedFailure(err);
        }
      }

      function logReportNeedFailure(err: unknown): void {
        if (reportNeedFailureLogged) return;
        reportNeedFailureLogged = true;
        ctx.logger.error({ err }, "pool-pump: reportNeed failed (logged once)");
      }

      /**
       * Whether the pump is actually drawing, for the spec 166 declaration.
       *
       * Intent alone (`desiredState`) is not enough: a pump whose breaker is off
       * or whose device is offline keeps being commanded ON, so the recipe would
       * keep declaring "drawing" on a load reserving watts and consuming
       * nothing, which is the exact case the declaration exists to expose.
       *
       * The observed state therefore vetoes the intent, but only outside the
       * own-order grace: right after we send an ON the binding still carries the
       * stale OFF, and the core journals a declaration transition with NO
       * confirmation window, so reading it too early would journal a spurious
       * draw-stopped/draw-started pair on every start.
       */
      function pumpDrawing(now: Date): boolean {
        // #28 — under a dérogation the recipe is not driving: what the load
        // actually does is the observed state, not an intent the recipe is not
        // applying. Without this a pump running by hand under a held claim
        // would be declared at rest while drawing its full nominal power.
        if (ctx.state.get("override") === true) return readPumpState() === "ON";
        if (desiredState(now) !== "ON") return false;
        const observed = readPumpState();
        if (observed !== "OFF") return true;
        return Date.now() - lastOwnDispatch < OWN_ORDER_GRACE_MS;
      }

      function manageClaim(): void {
        const heatingWantsPump = hasHeater && heatingNeeded();
        // Bail out only when the pump can neither want a claim nor has one to
        // release — otherwise a heating-driven claim would leak once heating
        // ends while runOnSurplus/target are off.
        if ((!runOnSurplus || !hasTarget) && !heatingWantsPump && !claim)
          return;
        let enabled = false;
        try {
          enabled =
            !!ctx.helpers.energy &&
            ctx.helpers.energy.getCapacityState().enabled;
        } catch {
          enabled = false;
        }
        // #28 — a dérogation drops the claim, EXCEPT while the pump is actually
        // running: that load draws and the arbiter must account for it, and the
        // grant is also what wakes the ladder back up. Dropping it deadlocked
        // the recipe — no claim, no grant, so the ladder's output could never
        // change, and only an off-peak edge hours later lifted the dérogation.
        // A pump a person left OFF claims nothing: it must not be granted
        // capacity and restarted under their hands.
        const runningUnderOverride =
          ctx.state.get("override") === true && readPumpState() === "ON";
        const want =
          enabled &&
          (ctx.state.get("override") !== true || runningUnderOverride) &&
          ((runOnSurplus && hasTarget && belowTarget()) || heatingWantsPump);
        if (want && !claim && ctx.helpers.energy) {
          // #26 — retry a denied claim sparsely, not on every 30 s tick: each
          // denied claimCapacity() writes a row in the arbiter journal.
          if (Date.now() - lastPumpDeniedAt < DENIED_RETRY_MS) return;
          try {
            claim =
              ctx.helpers.energy.claimCapacity({
                equipmentId: pumpId,
                // Tolerance now comes from the pump equipment's energyProfile (#14 / core #550).
                slack: "high", // the pump is very sheddable — yields to priority loads
                note: "pool filtration on surplus",
                onGranted: () => {
                  arbiterGranted = true;
                  ctx.log(`Solar surplus granted by the arbiter${progress()}`);
                  scheduleTick();
                },
                onRevoked: (why: string) => {
                  arbiterGranted = false;
                  ctx.log(`Surplus revoked by the arbiter (${why})${progress()}`);
                  // #564 — the PAC cannot circulate its own water: losing the
                  // pump means losing the heater too. scheduleTick's
                  // manageHeaterClaim drops the heater claim (arbiterGranted is
                  // now false) so the PAC leaves "accordé", and reconcileHeater
                  // parks the setpoint at idle.
                  if (hasHeater && heaterGranted) {
                    ctx.log(
                      `Heat pump ${heaterName()} heating stopped: the pump lost the surplus, and the heat pump cannot run without water flow${progress()}`,
                    );
                  }
                  scheduleTick();
                },
              }) ?? null;
            if (claim && claim.status() === "denied") {
              // #26 — the production incident: a claim denied "override-active"
              // (2 h suspension after a manual order) was kept in `claim` as if
              // it were live, so `want && !claim` never held again. With a
              // heater configured `want` never drops (the water is always below
              // the heating target), so the 2 h denial lasted until the instance
              // was restarted — four days without a single surplus run.
              lastPumpDeniedAt = Date.now();
              if (!pumpDeniedLogged) {
                pumpDeniedLogged = true;
                const why = claim.deniedReason ?? "unknown";
                const every = Math.round(DENIED_RETRY_MS / 60_000);
                ctx.log(
                  why === "override-active"
                    ? `Surplus denied by the arbiter for ${pumpName()}: a manual order suspended it (2 h by default) — asking again every ${every} min`
                    : `Surplus denied by the arbiter for ${pumpName()} (${why}) — asking again every ${every} min`,
                  "warn",
                );
              }
              claim.release();
              claim = null; // retry on a later tick (the denial is transient)
            } else if (claim) {
              pumpDeniedLogged = false;
            }
          } catch (err) {
            ctx.logger.error({ err }, "pool-pump: claimCapacity failed");
            claim = null;
          }
        } else if (!want && claim) {
          try {
            claim.release();
          } catch {
            /* a broken handle must not break the recipe */
          }
          claim = null;
          arbiterGranted = false;
        }
      }

      // Deferred re-check — the arbiter may call onGranted/onRevoked
      // synchronously from inside claimCapacity(); never re-enter the pass.
      function scheduleTick(): void {
        if (tickScheduled || stopped) return;
        tickScheduled = true;
        setTimeout(() => {
          tickScheduled = false;
          try {
            if (!stopped) {
              // Bring the claims in step with the grant/revoke that woke this
              // tick before acting on them: a pump grant lets the heater claim
              // on top, a pump revoke releases the heater the same tick (#564).
              manageClaim();
              manageHeaterClaim();
              reconcile("surplus", false);
              reconcileHeater("surplus");
              // Spec 166 — after reconcile, so the declaration describes the
              // state the recipe has just driven the hardware into, not the one
              // it is about to leave. This tick is also the one woken by a
              // grant, which is where a fresh grant gets its first declaration
              // (the arbiter drops the previous one when the claim leaves
              // "granted").
              reportNeeds(new Date());
            }
          } catch (err) {
            ctx.logger.error({ err }, "pool-pump: surplus tick failed");
          }
        }, 0);
      }

      /** 30 s accounting pass: runtime + temperature sampling, daily roll-over,
       *  claim upkeep, target display. It never sends an order except to stop
       *  the pump the moment the daily target is reached — so with no target
       *  configured it is inert (v1.1.0 control is untouched). */
      function accountingTick(): void {
        if (stopped) return;
        try {
          const now = new Date();
          rolloverIfNeeded(now);
          account(now);
          manageClaim();
          manageHeaterClaim();
          reconcileHeater("cycle");
          // Spec 166 — `desiredState` is deterministic within a tick, so the
          // value declared here is the same one the auto block below would
          // compute; the pump-state handler above is what makes an observed
          // change land without waiting for this tick.
          reportNeeds(now);
          updateTargetDisplay();
          updateSummary(now);
          // Auto mode: drive transitions from the 30 s tick so HC / daytime /
          // night starts and the target-met stop are timely AND logged with the
          // rule that actually fired (not the 5-min corrective guard). Inert in
          // schedule-only mode (desiredState only changes at window edges, which
          // the edge timers already own).
          // #28 — a dérogation ends the moment the disagreement does: the pump
          // is running again AND the ladder wants it running, so there is
          // nothing left to disagree about. Switching the pump back on is a
          // person handing control back, and waiting for the next off-peak edge
          // to notice is what made the recipe idle for hours. Deliberately
          // one-sided: agreement on OFF does not lift it, or the arbiter
          // revoking a grant seconds after someone cut the pump would read as
          // the person's consent to restart it later.
          if (
            ctx.state.get("override") === true &&
            readPumpState() === "ON" &&
            desiredState(now) === "ON"
          ) {
            ctx.state.set("override", false);
            lastAutoDesired = "ON"; // already agreed: not a transition to log
            ctx.log(
              `Override lifted: ${pumpName()} is running again${progress()}`,
            );
            reconcile("resume", false);
          }
          if (hasTarget) {
            const expected = desiredState(now);
            if (expected !== lastAutoDesired) {
              lastAutoDesired = expected;
              // An auto transition is the natural "edge": it lifts a manual
              // dérogation so the recipe resumes control. Schedule mode clears
              // `override` at window edges; auto mode has none, so this is the
              // analog (without it, a manual order latches override forever).
              // #28 — a ladder transition no longer lifts a dérogation. It used
              // to, and that is what switched the pump back on at the off-peak
              // edge hours after somebody had cut it; the daytime floor did the
              // same on a day with no off-peak ahead, because a stopped pump
              // stops accruing daytime seconds. A dérogation now ends only when
              // the pump is running again (below), at the daily rollover, or —
              // in schedule mode — at a configured window edge.
              reconcile("cycle", false);
            }
          }
        } catch (err) {
          ctx.logger.error({ err }, "pool-pump: accounting tick failed");
        }
      }

      function scheduleStart(w: Window): void {
        const delay = msUntilTime(w.start);
        const timer = setTimeout(() => {
          try {
            setIfChanged("override", false); // dérogation lifts at the slot edge
            rolloverIfNeeded(new Date());
            manageClaim();
            fireEdge(`window start ${windowLabel(w)}`).catch((err) =>
              ctx.logger.error({ err, slot: w.start }, "Start fire failed"),
            );
          } catch (err) {
            ctx.logger.error(
              { err, slot: w.start },
              "pool-pump: start edge failed",
            );
          } finally {
            scheduleStart(w); // re-arm even if the prologue threw
            updateNextLabels();
          }
        }, delay);
        startTimers.set(w.index, timer);
      }

      function scheduleEnd(w: Window): void {
        const delay = msUntilTime(w.end);
        const timer = setTimeout(() => {
          try {
            setIfChanged("override", false);
            manageClaim();
            fireEdge(`window end ${windowLabel(w)}`).catch((err) =>
              ctx.logger.error({ err, slot: w.end }, "End fire failed"),
            );
          } catch (err) {
            ctx.logger.error(
              { err, slot: w.end },
              "pool-pump: end edge failed",
            );
          } finally {
            scheduleEnd(w); // re-arm even if the prologue threw
            updateNextLabels();
          }
        }, delay);
        endTimers.set(w.index, timer);
      }

      function updateNextLabels(): void {
        if (windows.length === 0) {
          ctx.state.set("nextStart", null);
          ctx.state.set("nextEnd", null);
          return;
        }
        const nextStart = [...windows].sort(
          (a, b) => msUntilTime(a.start) - msUntilTime(b.start),
        )[0].start;
        const nextEnd = [...windows].sort(
          (a, b) => msUntilTime(a.end) - msUntilTime(b.end),
        )[0].end;
        ctx.state.set("nextStart", nextStart);
        ctx.state.set("nextEnd", nextEnd);
      }

      // ── Initialize ──

      // An older core's stop() leaves "idle" and cuts the pump, so its OFF may
      // still be on its way; the new restart/shutdown path leaves "running".
      // Read before the reset below.
      prevInstanceCut =
        ctx.state.get("status") !== "running" && readPumpState() === "ON";
      ctx.state.set("status", "idle");
      ctx.state.set("currentSlot", null);
      for (const w of windows) {
        scheduleStart(w);
        scheduleEnd(w);
      }
      updateNextLabels();

      // ── Reconciliation wiring (issue #1) ──
      // "override" is deliberately NOT reset here: a manual dérogation
      // persisted before an engine restart keeps standing until the next edge.

      unsubs.push(
        ctx.eventBus.onType("equipment.data.changed", (event) => {
          const ev = event as { equipmentId?: string; alias?: string };
          if (ev.equipmentId !== pumpId || ev.alias !== "state") return;
          try {
            reconcile("pump state", true);
            // Heater engagement is gated on the OBSERVED pump state: a pump
            // start/stop report is exactly when the setpoint may need to move.
            reconcileHeater("pump state");
            // Spec 166 — and it is exactly when `heaterEngaged()` flips, so the
            // declaration is refreshed here too. Without it the arbiter shows
            // the PAC "granted, consuming nothing" for up to a full 30 s tick
            // after the pump has actually started, and green for as long after
            // it has stopped.
            reportNeeds(new Date());
          } catch (err) {
            ctx.logger.error({ err }, "pool-pump: state-change handler failed");
          }
        }),
      );

      if (hasHeater) {
        unsubs.push(
          ctx.eventBus.onType("equipment.order.executed", (event) => {
            const ev = event as {
              equipmentId?: string;
              orderAlias?: string;
              source?: { kind?: string; channel?: string };
            };
            if (ev.equipmentId !== heaterId || ev.orderAlias !== "setpoint")
              return;
            if (ev.source?.kind === "recipe") return;
            if (isDeliveryRetry(ev.source)) return;
            if (Date.now() - lastHeaterDispatch < OWN_ORDER_GRACE_MS) return;
            if (ctx.state.get("heaterOverride") !== true) {
              ctx.state.set("heaterOverride", true);
              ctx.log(
                `Setpoint changed manually on ${heaterName()}. Heating override until the next filtration day.`,
              );
            }
          }),
        );
      }

      unsubs.push(
        ctx.eventBus.onType("equipment.order.executed", (event) => {
          const ev = event as {
            equipmentId?: string;
            orderAlias?: string;
            source?: { kind?: string; channel?: string };
          };
          if (ev.equipmentId !== pumpId || ev.orderAlias !== "state") return;
          if (ev.source?.kind === "recipe") return;
          if (isDeliveryRetry(ev.source)) return;
          if (Date.now() - lastOwnDispatch < OWN_ORDER_GRACE_MS) return;
          standDown(
            hasTarget
              ? `Manual order detected on ${pumpName()}. Override until the pump runs again or until the next filtration day.`
              : `Manual order detected on ${pumpName()}. Override until the next window edge.`,
            "info",
          );
        }),
      );

      // First pass: compute today's target, then reconcile the observed state.
      rolloverIfNeeded(new Date());
      // Auto mode enabled mid-filtration-day: the 06:00 rollover has not run yet,
      // so seed the target now (prefers yesterday's average when available) rather
      // than leaving it unset — and showing 0 h — until the next boundary.
      if (hasTarget && ctx.state.get("targetHours") == null) computeTarget();
      account(new Date());
      manageClaim();
      // Seed the last-commanded setpoint from the device so a restart
      // mid-heating still lowers the setpoint before any pump OFF below.
      if (hasHeater) lastCommandedSetpoint = readHeaterSetpoint();
      manageHeaterClaim();
      updateTargetDisplay();
      updateSummary(new Date());
      // Heater first: if the pump must be corrected to OFF right at startup,
      // the setpoint has to be parked at idle before that order goes out.
      reconcileHeater("startup");
      reconcile("startup", true, true);
      lastAutoDesired = desiredState(new Date());

      guardTimer = setInterval(() => {
        try {
          reconcile("periodic guard", true);
        } catch (err) {
          ctx.logger.error({ err }, "pool-pump: guard tick failed");
        }
      }, RECONCILE_INTERVAL_MS);
      accountTimer = setInterval(accountingTick, TICK_INTERVAL_MS);

      const labels = windows.map(windowLabel).join(", ");
      ctx.log(
        hasTarget
          ? `Recipe started (auto mode) — pump ${pumpName()}: target water/${refTemp}°C→${maxHours}h, floor ${minHours}h, daytime floor ${daytimeMinHours}h` +
              (runOnSurplus ? `, surplus` : "") +
              (hasHeater
                ? `, heating ${heaterName()} → ${heatingTargetTemp}°C on surplus (idle ${heaterIdleSetpoint}°C)`
                : "") +
              (windows.length
                ? `, ${windows.length} forced window(s) [${labels}]`
                : "")
          : `Recipe started (schedule) — pump ${pumpName()}, ${windows.length} window(s) [${labels}]`,
      );

      return {
        stop(reason?: StopReason): void {
          stopped = true;
          for (const t of startTimers.values()) clearTimeout(t);
          for (const t of endTimers.values()) clearTimeout(t);
          startTimers.clear();
          endTimers.clear();
          if (guardTimer) clearInterval(guardTimer);
          if (accountTimer) clearInterval(accountTimer);
          guardTimer = null;
          accountTimer = null;
          for (const unsub of unsubs) unsub();
          unsubs.length = 0;
          if (claim) {
            claim.release();
            claim = null;
          }
          if (heaterClaim) {
            heaterClaim.release();
            heaterClaim = null;
          }
          heaterGranted = false;

          // "restart": the same instance starts again at once and adopts the
          // running pump. "shutdown": the engine is going down and resumes at
          // the next boot, whose start-up reconcile corrects the pump. Neither
          // is a dérogation, so nothing is sent (an OFF here is read by the
          // next instance as somebody cutting the pump, and the day is lost).
          // shortcut: if the engine never returns the pump stays on; spec 082's
          // OFF is about a recipe that is gone, which "shutdown" is not.
          if (reason === "restart" || reason === "shutdown") {
            ctx.log("Recipe stopped (the pump is left as it is)");
            return;
          }
          const wasRunning = ctx.state.get("status") === "running";
          const heaterWasHot =
            hasHeater &&
            ctx.state.get("heaterOverride") !== true && // manual setpoint stands
            lastCommandedSetpoint !== null &&
            lastCommandedSetpoint !== heaterIdleSetpoint;
          ctx.state.set("status", "idle");
          ctx.state.set("currentSlot", null);
          if (hasHeater) ctx.state.set("heating", null);

          if (wasRunning || heaterWasHot) {
            // Override: pump stays ON without the recipe to drive it, so we
            // shut it down on disable (explicit dérogation requested in
            // spec 082). Same sequencing as dispatch(): setpoint down first,
            // then the pump.
            (async () => {
              if (heaterWasHot)
                await dispatchHeaterSetpoint(heaterIdleSetpoint);
              if (wasRunning) await sendOrder("OFF");
            })().catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              ctx.log(
                `OFF order failed (recipe stop) on ${pumpName()}: ${msg}`,
                "error",
              );
            });
            ctx.log(
              wasRunning
                ? `Recipe stopped — pump ${pumpName()} switched off (override)`
                : `Recipe stopped — heat pump ${heaterName()} setpoint lowered to idle`,
            );
          } else {
            ctx.log("Recipe stopped");
          }
        },
      };
    },
  };
}
