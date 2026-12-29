// Thin HTTP client for the MyFlightbook API: https://<host>/logbook/mvc/oAuth/OAuthResource/<call>
// Calls and scopes: MyFlightbook.Web/AppCode/OAuthWebService.cs in github.com/ericberman/MyFlightbookWeb
//
// Responses leave out every field that has its default value (0, false, null), so a missing number is 0
// and a missing enum is its first member.
import type { Auth } from "./auth.js";

export const DEFAULT_BASE_URL = "https://myflightbook.com/logbook";

export class MyFlightbookError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "MyFlightbookError";
  }
}

// ASP.NET rejects form values that look like HTML ("<b", "&#"). As JSON escapes they pass and decode to the same text.
export function toFormJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/&/g, "\\u0026");
}

export class MyFlightbookClient {
  constructor(
    private auth: Auth,
    private baseUrl: string,
  ) {}

  // Strings go as they are; everything else is sent as JSON, which is what the API expects.
  private async call<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
    const form = new URLSearchParams({ json: "1" });
    for (const [k, v] of Object.entries(params)) form.set(k, typeof v === "string" ? v : toFormJson(v));

    let token = await this.auth.accessToken();
    let { res, text } = await this.post(name, form, token);
    // 401 also means "scope not granted", which a new token would not fix.
    if (res.status === 401 && !/requires scope/i.test(text)) {
      token = await this.auth.accessToken(token);
      ({ res, text } = await this.post(name, form, token));
    }
    if (!res.ok) {
      const msg = text.replace(/^Error:\s*/, "").trim();
      const plain = /^</.test(msg) ? "" : msg.slice(0, 500);
      const hint = /requires scope/i.test(msg)
        ? " The current sign-in lacks this permission. Call myflightbook_sign_in to approve it; the OAuth client must also be registered with that scope."
        : "";
      throw new MyFlightbookError(res.status, `MyFlightbook ${name} failed (HTTP ${res.status}). ${plain}${hint}`.trim());
    }
    if (!text.trim()) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MyFlightbookError(res.status, `MyFlightbook ${name} did not return JSON. The site may be down for maintenance.`);
    }
  }

  private async post(name: string, form: URLSearchParams, token: string) {
    try {
      const res = await fetch(`${this.baseUrl}/mvc/oAuth/OAuthResource/${name}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "myflightbook-mcp",
          "Accept-Language": "en-US", // currency and totals text follows this
        },
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(90_000),
      });
      return { res, text: await res.text() };
    } catch (e) {
      const why = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message) : String(e);
      throw new MyFlightbookError(0, `Could not complete ${name} on MyFlightbook: ${why}. If this was a change, check whether it was saved before trying again.`);
    }
  }

  // --- read ---
  flights = async (fq: FlightQuery, offset: number, maxCount: number) =>
    (await this.call<RawFlight[] | null>("FlightsWithQueryAndOffset", { fq, offset, maxCount })) ?? [];
  totals = async (fq: FlightQuery) => (await this.call<RawTotal[] | null>("TotalsForUserWithQuery", { fq })) ?? [];
  currency = async () => (await this.call<RawCurrency[] | null>("GetCurrencyForUser")) ?? [];
  aircraft = async () => (await this.call<RawAircraft[] | null>("AircraftForUser")) ?? [];
  models = async () => (await this.call<{ ModelID?: number; Description?: string }[] | null>("MakesAndModels")) ?? [];
  propertyTypes = async () => (await this.call<RawPropertyType[] | null>("AvailablePropertyTypesForUser")) ?? [];
  visitedAirports = async () => (await this.call<RawVisitedAirport[] | null>("VisitedAirports")) ?? [];
  pendingFlights = async () => (await this.call<RawFlight[] | null>("PendingFlightsForUser")) ?? [];
  flightPathGpx = (idFlight: number) => this.call<string | null>("FlightPathForFlightGPX", { idFlight });
  checkFlight = async (le: RawFlight) => (await this.call<string[] | null>("CheckFlight", { le })) ?? [];

  // --- write ---
  commitFlight = (le: RawFlight) => this.call<RawFlight>("CommitFlightWithOptions", { le });
  deleteFlight = (idFlight: number) => this.call<boolean | null>("DeleteLogbookEntry", { idFlight });
  createPending = async (le: RawFlight) => (await this.call<RawFlight[] | null>("CreatePendingFlight", { le })) ?? [];
  updatePending = async (pf: RawFlight) => (await this.call<RawFlight[] | null>("UpdatePendingFlight", { pf })) ?? [];
  commitPending = async (pf: RawFlight) => (await this.call<RawFlight[] | null>("CommitPendingFlight", { pf })) ?? [];
  deletePending = async (idpending: string) => (await this.call<RawFlight[] | null>("DeletePendingFlight", { idpending })) ?? [];
  addAircraft = async (szTail: string, idModel: number, idInstanceType: number) =>
    (await this.call<RawAircraft[] | null>("AddAircraftForUser", { szTail, idModel, idInstanceType })) ?? [];
}

// --- wire types (partial) ---

export type FlightQuery = Record<string, unknown>;

export interface RawProperty {
  PropID?: number;
  FlightID?: number;
  PropTypeID: number;
  IntValue?: number;
  BoolValue?: boolean;
  DecValue?: number;
  DateValue?: string;
  TextValue?: string;
}

// A logbook entry or pending flight. Unknown fields are kept, because saving sends the whole entry back.
export interface RawFlight {
  FlightID?: number;
  PendingID?: string;
  AircraftID?: number;
  Date?: string;
  TailNumDisplay?: string;
  ModelDisplay?: string;
  CatClassDisplay?: string;
  Route?: string;
  Comment?: string;
  CustomProperties?: RawProperty[];
  CFISignatureState?: number; // 0 none, 1 valid, 2 invalid
  CFIName?: string;
  CFIComments?: string;
  CFISignatureDate?: string;
  FlightImages?: unknown[];
  Videos?: unknown[];
  FlightData?: string;
  [key: string]: unknown;
}

export interface RawAircraft {
  AircraftID: number;
  TailNumber?: string;
  ModelID?: number;
  ModelDescription?: string;
  ModelCommonName?: string;
  InstanceTypeID?: number;
  HideFromSelection?: boolean;
  RoleForPilot?: number;
  PublicNotes?: string;
  PrivateNotes?: string;
  [key: string]: unknown;
}

export interface RawPropertyType {
  PropTypeID: number;
  Title?: string;
  Type?: number;
  Description?: string;
  IsFavorite?: boolean;
}

export interface RawTotal {
  Description?: string;
  SubDescription?: string;
  Value?: number;
  NumericType?: number;
  Group?: number;
}

export interface RawCurrency {
  Attribute?: string;
  Value?: string;
  Status?: number;
  Discrepancy?: string;
  CurrencyGroup?: number;
}

export interface RawVisitedAirport {
  Code?: string;
  Aliases?: string;
  FacilityName?: string;
  Country?: string;
  Admin1?: string;
  EarliestVisitDate?: string;
  LatestVisitDate?: string;
  NumberOfVisits?: number;
}
