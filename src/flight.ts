// Converts between MyFlightbook's wire format and the shorter, named shape the tools use.
import type { FlightQuery, RawAircraft, RawCurrency, RawFlight, RawProperty, RawPropertyType, RawTotal, RawVisitedAirport } from "./client.js";

// ---------- fields ----------

// Tool field name -> MyFlightbook field name.
const NUMBERS = {
  total_time: "TotalFlightTime",
  pic: "PIC",
  sic: "SIC",
  dual_received: "Dual",
  cfi: "CFI",
  cross_country: "CrossCountry",
  night: "Nighttime",
  imc: "IMC",
  simulated_instrument: "SimulatedIFR",
  ground_sim: "GroundSim",
  approaches: "Approaches",
  landings: "Landings",
  full_stop_day_landings: "FullStopLandings",
  full_stop_night_landings: "NightLandings",
  hobbs_start: "HobbsStart",
  hobbs_end: "HobbsEnd",
} as const;
const TIMES = {
  engine_start: "EngineStart",
  engine_end: "EngineEnd",
  flight_start: "FlightStart",
  flight_end: "FlightEnd",
} as const;
const TEXTS = { route: "Route", comments: "Comment" } as const;
const FLAGS = { holds: "fHoldingProcedures", is_public: "fIsPublic" } as const;

const NO_DATE = "0001-01-01T00:00:00";

export type PropertyInput = { property: string | number; value: string | number | boolean | null };
export type FlightInput = { date?: string; aircraft?: string | number; properties?: PropertyInput[] } & {
  [K in keyof typeof NUMBERS]?: number;
} & { [K in keyof typeof TIMES]?: string | null } & { [K in keyof typeof TEXTS]?: string } & { [K in keyof typeof FLAGS]?: boolean };

const day = (s?: string) => (s && !s.startsWith("0001-") ? s.slice(0, 10) : undefined);
const time = (s?: string) => (s && !s.startsWith("0001-") ? s : undefined);

function clean<T extends Record<string, unknown>>(o: T): Partial<T> {
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === "" || o[k] === null) delete o[k];
  return o;
}

// ---------- properties ----------

const PROP_KINDS = ["integer", "decimal", "yes/no", "date", "UTC date-time", "text", "currency"] as const;
export const propertyKind = (t: RawPropertyType) => PROP_KINDS[t.Type ?? 0] ?? "text";

export function findPropertyType(types: RawPropertyType[], want: string | number): RawPropertyType {
  const text = String(want).trim();
  const byId = /^\d+$/.test(text) ? types.find((t) => t.PropTypeID === Number(text)) : undefined;
  if (byId) return byId;
  const low = text.toLowerCase();
  const exact = types.filter((t) => t.Title?.toLowerCase() === low);
  if (exact.length === 1) return exact[0];
  const near = (exact.length ? exact : types.filter((t) => t.Title?.toLowerCase().includes(low))).slice(0, 8);
  throw new Error(
    `${exact.length ? "More than one property is" : "No property is"} named "${text}".` +
      (near.length ? ` Use one of these IDs: ${near.map((t) => `${t.PropTypeID} (${t.Title})`).join(", ")}.` : " Search with myflightbook_list_property_types."),
  );
}

export function propertyValue(p: RawProperty, t?: RawPropertyType): unknown {
  if (!t) return p.TextValue || p.DecValue || time(p.DateValue) || p.IntValue || p.BoolValue || undefined;
  switch (t.Type ?? 0) {
    case 0:
      return p.IntValue ?? 0;
    case 1:
    case 6:
      return p.DecValue ?? 0;
    case 2:
      return p.BoolValue ?? false;
    case 3:
      return day(p.DateValue);
    case 4:
      return time(p.DateValue);
    default:
      return p.TextValue ?? "";
  }
}

function blankProperty(typeId: number, propId?: number): RawProperty {
  return { ...(propId === undefined ? {} : { PropID: propId }), PropTypeID: typeId };
}

function setPropertyValue(p: RawProperty, t: RawPropertyType, value: string | number | boolean): void {
  const bad = (need: string) => new Error(`Property "${t.Title}" needs ${need}, got ${JSON.stringify(value)}.`);
  const num = () => {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n)) throw bad("a number");
    return n;
  };
  switch (t.Type ?? 0) {
    case 0:
      p.IntValue = num();
      if (!Number.isInteger(p.IntValue)) throw bad("a whole number");
      return;
    case 1:
    case 6:
      p.DecValue = num();
      return;
    case 2:
      if (typeof value !== "boolean") throw bad("true or false");
      p.BoolValue = value;
      return;
    case 3:
      if (typeof value !== "string" || !isDay(value)) throw bad("a date (YYYY-MM-DD)");
      p.DateValue = `${value}T00:00:00`;
      return;
    case 4:
      if (typeof value !== "string") throw bad("a date and time");
      p.DateValue = utc(value, `Property "${t.Title}"`);
      return;
    default:
      p.TextValue = String(value);
      // The server cuts longer text off without an error.
      if (p.TextValue.length > 127) throw new Error(`Property "${t.Title}" is limited to 127 characters; this text has ${p.TextValue.length}.`);
  }
}

// ---------- input ----------

export function isDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

// MyFlightbook keeps these times in UTC, so a time without a zone would be a guess.
function utc(s: string, what: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s) || Number.isNaN(Date.parse(s))) {
    throw new Error(`${what} needs a date and time with a time zone, for example 2026-12-19T18:05:00Z; got "${s}".`);
  }
  return new Date(s).toISOString().replace(/\.\d+Z$/, "Z");
}

const normTail = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function resolveAircraft(list: RawAircraft[], want: string | number): RawAircraft {
  const text = String(want).trim();
  // Tail first: a tail can be all digits, like an aircraft ID.
  const byTail = normTail(text) ? list.filter((a) => normTail(a.TailNumber ?? "") === normTail(text)) : [];
  const hits = byTail.length ? byTail : list.filter((a) => /^\d+$/.test(text) && a.AircraftID === Number(text));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    const byId = hits.map((a) => `${a.AircraftID} (${a.TailNumber}, ${a.ModelDescription})`).join(", ");
    throw new Error(`"${text}" matches more than one aircraft: ${byId}. Use the aircraft ID.`);
  }
  throw new Error(`Aircraft "${text}" is not in this MyFlightbook account. See myflightbook_list_aircraft, or add it with myflightbook_add_aircraft.`);
}

// Applies only the given fields to an entry. Everything else, including fields this server doesn't know, stays as it was.
export function applyInput(base: RawFlight, input: FlightInput, types: RawPropertyType[], aircraft?: RawAircraft): RawFlight {
  const le: RawFlight = { ...base, CustomProperties: (base.CustomProperties ?? []).map((p) => ({ ...p })) };
  if (input.date !== undefined) {
    if (!isDay(input.date)) throw new Error(`date must be a real date as YYYY-MM-DD; got "${input.date}".`);
    le.Date = `${input.date}T00:00:00`;
  }
  if (aircraft) {
    le.AircraftID = aircraft.AircraftID;
    // Pending flights are matched to an aircraft by this tail first, so the two must agree.
    le.TailNumDisplay = aircraft.TailNumber ?? "";
  }
  for (const [k, f] of Object.entries({ ...NUMBERS, ...TEXTS, ...FLAGS })) {
    const v = input[k as keyof FlightInput];
    if (v !== undefined) (le as Record<string, unknown>)[f] = v;
  }
  for (const [k, f] of Object.entries(TIMES)) {
    const v = input[k as keyof typeof TIMES];
    if (v !== undefined) le[f] = v === null ? NO_DATE : utc(v, k);
  }
  for (const { property, value } of input.properties ?? []) {
    const t = findPropertyType(types, property);
    const i = le.CustomProperties!.findIndex((p) => p.PropTypeID === t.PropTypeID);
    const old = i >= 0 ? le.CustomProperties![i] : undefined;
    if (value === null && !old) continue;
    // A property left at its default value is deleted by the server when the flight is saved.
    const p = blankProperty(t.PropTypeID, old?.PropID);
    if (value !== null) setPropertyValue(p, t, value);
    if (old) le.CustomProperties![i] = p;
    else le.CustomProperties!.push(p);
  }
  return le;
}

// ---------- output ----------

const SIGNATURES = [undefined, "signed", "signed, but changed since (signature no longer valid)"];

export function compactFlight(f: RawFlight, types: RawPropertyType[]): Record<string, unknown> {
  const byId = new Map(types.map((t) => [t.PropTypeID, t]));
  const pick = (map: Record<string, string>, conv: (v: never) => unknown = (v) => v) =>
    Object.fromEntries(Object.entries(map).map(([k, raw]) => [k, f[raw] ? conv(f[raw] as never) : undefined]));
  return clean({
    flight_id: f.FlightID && f.FlightID > 0 ? f.FlightID : undefined,
    pending_id: f.PendingID,
    date: day(f.Date),
    tail: f.TailNumDisplay,
    aircraft_id: f.AircraftID,
    model: f.ModelDisplay,
    category_class: f.CatClassDisplay,
    ...pick(TEXTS),
    ...pick(NUMBERS),
    ...pick(FLAGS),
    ...pick(TIMES, time as never),
    properties: f.CustomProperties?.length
      ? f.CustomProperties.map((p) => ({ id: p.PropTypeID, name: byId.get(p.PropTypeID)?.Title, value: propertyValue(p, byId.get(p.PropTypeID)) }))
      : undefined,
    signature: f.CFISignatureState
      ? clean({ state: SIGNATURES[f.CFISignatureState], by: f.CFIName, on: day(f.CFISignatureDate), comments: f.CFIComments })
      : undefined,
    images: f.FlightImages?.length || undefined,
    videos: f.Videos?.length || undefined,
  });
}

const INSTANCE_TYPES = ["", "real aircraft", "uncertified simulator", "simulator (IFR)", "simulator (IFR and landings)", "ATD"];
const ROLES = [undefined, "PIC", "SIC", "CFI"];

export function compactAircraft(a: RawAircraft): Record<string, unknown> {
  return clean({
    aircraft_id: a.AircraftID,
    tail: a.TailNumber,
    model: a.ModelDescription,
    model_name: a.ModelCommonName?.trim(),
    model_id: a.ModelID,
    kind: (a.InstanceTypeID ?? 1) > 1 ? INSTANCE_TYPES[a.InstanceTypeID!] : undefined,
    autofill_role: ROLES[a.RoleForPilot ?? 0],
    hidden: a.HideFromSelection || undefined,
    notes: a.PrivateNotes,
    public_notes: a.PublicNotes,
  });
}

const TOTAL_GROUPS = ["Other", "Category/class", "ICAO type", "Model", "Capabilities", "Core fields", "Properties", "Total"];

// Groups totals the way the website does. Times are decimal hours.
export function compactTotals(items: RawTotal[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of items) {
    const unit = [undefined, undefined, "hours", "currency"][t.NumericType ?? 0];
    (out[TOTAL_GROUPS[t.Group ?? 0] ?? "Other"] ??= []).push(
      clean({ name: t.Description, value: Math.round((t.Value ?? 0) * 100) / 100, unit, detail: t.SubDescription }),
    );
  }
  return out;
}

// NotCurrent is 0, so the API leaves Status out for exactly the items that matter most.
const CURRENCY_STATES = ["NOT CURRENT", "expiring soon", "current", "no due date"];
const CURRENCY_GROUPS = ["Other", "Flight experience", "Flight review", "Aircraft", "Aircraft deadline", "Certificates", "Medical", "Deadline", "Custom"];

export function compactCurrency(items: RawCurrency[]): Record<string, unknown>[] {
  return items.map((c) =>
    clean({
      item: c.Attribute,
      status: CURRENCY_STATES[c.Status ?? 0],
      value: c.Value,
      detail: c.Discrepancy,
      group: CURRENCY_GROUPS[c.CurrencyGroup ?? 0],
    }),
  );
}

export function compactAirport(a: RawVisitedAirport): Record<string, unknown> {
  return clean({
    code: a.Code,
    aliases: a.Aliases,
    name: a.FacilityName,
    region: a.Admin1,
    country: a.Country,
    visits: a.NumberOfVisits ?? 0,
    first_visit: day(a.EarliestVisitDate),
    last_visit: day(a.LatestVisitDate),
  });
}

// ---------- queries ----------

const CAT_CLASSES: Record<string, number> = {
  ASEL: 1, AMEL: 2, ASES: 3, AMES: 4, Glider: 5, Helicopter: 7, Gyroplane: 8, PoweredLift: 9, Airship: 10, HotAirBalloon: 11, GasBalloon: 12,
};
export const CATEGORY_CLASSES = Object.keys(CAT_CLASSES) as [string, ...string[]];

const FEATURES: Record<string, string> = {
  night: "HasNight", night_landings: "HasNightLandings", full_stop_landings: "HasFullStopLandings", landings: "HasLandings",
  approaches: "HasApproaches", holds: "HasHolds", cross_country: "HasXC", simulated_instrument: "HasSimIMCTime", imc: "HasIMC",
  any_instrument: "HasAnyInstrument", ground_sim: "HasGroundSim", dual_received: "HasDual", cfi: "HasCFI", pic: "HasPIC", sic: "HasSIC",
  signed: "IsSigned", telemetry: "HasTelemetry", images: "HasImages",
  complex: "IsComplex", high_performance: "IsHighPerformance", retractable: "IsRetract", tailwheel: "IsTailwheel",
  glass: "IsGlass", technically_advanced: "IsTechnicallyAdvanced",
};
export const FLIGHT_FEATURES = Object.keys(FEATURES) as [string, ...string[]];

export interface QueryInput {
  from_date?: string;
  to_date?: string;
  text?: string;
  airports?: string[];
  model?: string;
  category_class?: string[];
  has?: string[];
  aircraft_kind?: "any" | "real" | "training_device";
}

export function buildQuery(q: QueryInput, aircraftIds: number[] = [], propertyIds: number[] = []): FlightQuery {
  const fq: FlightQuery = {};
  for (const [k, v] of [["from_date", q.from_date], ["to_date", q.to_date]] as const) {
    if (v !== undefined && !isDay(v)) throw new Error(`${k} must be a real date as YYYY-MM-DD; got "${v}".`);
  }
  if (q.from_date || q.to_date) {
    if (q.from_date && q.to_date && q.from_date > q.to_date) throw new Error("from_date is after to_date.");
    fq.DateRange = 9; // Custom
    if (q.from_date) fq.DateMin = `${q.from_date}T00:00:00`;
    if (q.to_date) fq.DateMax = `${q.to_date}T00:00:00`;
  }
  if (q.text) fq.GeneralText = q.text;
  if (q.model) fq.ModelName = q.model;
  if (q.airports?.length) fq.AirportList = q.airports.map((a) => a.trim().toUpperCase());
  if (aircraftIds.length) fq.AircraftIDList = aircraftIds;
  if (q.category_class?.length) fq.CatClasses = q.category_class.map((c) => ({ IdCatClass: CAT_CLASSES[c] }));
  if (propertyIds.length) {
    fq.PropertyTypes = propertyIds.map((PropTypeID) => ({ PropTypeID }));
    fq.PropertiesConjunction = 1; // All
  }
  for (const h of q.has ?? []) fq[FEATURES[h]] = true;
  if (q.aircraft_kind === "real") fq.AircraftInstanceTypes = 1;
  if (q.aircraft_kind === "training_device") fq.AircraftInstanceTypes = 2;
  return fq;
}
