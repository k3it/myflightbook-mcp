#!/usr/bin/env node
// myflightbook-mcp: an MCP server for MyFlightbook (https://myflightbook.com).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Auth, READ_SCOPES, WRITE_SCOPES } from "./auth.js";
import { DEFAULT_BASE_URL, MyFlightbookClient } from "./client.js";
import type { RawAircraft, RawFlight } from "./client.js";
import {
  applyInput,
  buildQuery,
  CATEGORY_CLASSES,
  compactAircraft,
  compactAirport,
  compactCurrency,
  compactFlight,
  compactTotals,
  findPropertyType,
  FLIGHT_FEATURES,
  propertyKind,
  resolveAircraft,
} from "./flight.js";
import type { QueryInput } from "./flight.js";

const VERSION = "0.1.2";

// ---------- configuration ----------

// Extension hosts can pass an unset optional setting through as the literal "${user_config.x}".
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v && !v.startsWith("${") ? v : undefined;
}

function expandPath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return resolve(p);
}

function stop(message: string): never {
  console.error(`myflightbook-mcp: ${message}`);
  process.exit(1);
}

const READ_ONLY = /^(1|true|yes)$/i.test(env("MYFLIGHTBOOK_READ_ONLY") ?? "");
const clientId = env("MYFLIGHTBOOK_CLIENT_ID") ?? stop("set MYFLIGHTBOOK_CLIENT_ID (register a client at https://myflightbook.com/logbook/mvc/oAuth; see the README).");
const baseUrl = (env("MYFLIGHTBOOK_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(baseUrl)) stop("MYFLIGHTBOOK_BASE_URL must be https.");

const auth = new Auth({
  clientId,
  clientSecret: env("MYFLIGHTBOOK_CLIENT_SECRET"),
  baseUrl,
  redirectUri: env("MYFLIGHTBOOK_REDIRECT_URI") ?? "https://127.0.0.1:8377/callback",
  tokenFile: expandPath(env("MYFLIGHTBOOK_TOKEN_FILE") ?? "~/.myflightbook-mcp/token.json"),
  scopes: READ_ONLY ? READ_SCOPES : [...READ_SCOPES, ...WRITE_SCOPES],
});
const client = new MyFlightbookClient(auth, baseUrl);
const server = new McpServer({ name: "myflightbook-mcp", version: VERSION });

// ---------- helpers ----------

async function run<T>(fn: () => Promise<T>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 1) }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
  }
}

// Property types and models change rarely; the model list is large.
function cached<T>(minutes: number, load: () => Promise<T>) {
  let at = 0;
  let value: T;
  const get = async () => {
    if (Date.now() - at > minutes * 60_000) {
      value = await load();
      at = Date.now();
    }
    return value;
  };
  return Object.assign(get, { clear: () => void (at = 0) });
}
const propertyTypes = cached(15, client.propertyTypes);
const models = cached(24 * 60, client.models);

function openBrowser(url: string): void {
  if (env("MYFLIGHTBOOK_NO_BROWSER")) return;
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {}); // the link is in the tool result anyway
    child.unref();
  } catch {
    /* same */
  }
}

async function flightById(id: number): Promise<RawFlight> {
  const [f] = await client.flights({ EnumeratedFlights: [id] }, 0, 1);
  if (!f || f.FlightID !== id) throw new Error(`Flight ${id} is not in this logbook.`);
  return f;
}

async function pendingById(id: string): Promise<RawFlight> {
  const f = (await client.pendingFlights()).find((p) => p.PendingID === id);
  if (!f) throw new Error(`There is no pending flight "${id}". See myflightbook_list_pending_flights.`);
  return f;
}

const show = async (f: RawFlight) => compactFlight(f, await propertyTypes());

// The entry as saved. Reading it back can fail after the save worked; that must not look like a failed save.
async function showSaved(id: number | undefined, sent: RawFlight) {
  try {
    if (!id) throw new Error();
    return await show(await flightById(id));
  } catch {
    return { ...(await show({ ...sent, FlightID: id })), note: "Saved, but reading the entry back failed; this is what was sent." };
  }
}

const isSigned = (f: RawFlight) => f.CFISignatureState === 1;
function guardSigned(f: RawFlight, allowed: boolean | undefined, what: string) {
  if (isSigned(f) && !allowed) {
    throw new Error(
      `Flight ${f.FlightID} is signed${f.CFIName ? ` by ${f.CFIName}` : ""}. ${what} Ask the user, and only if they agree call again with allow_signed: true.`,
    );
  }
}

// ---------- shared inputs ----------

const dayText = z.string().describe("YYYY-MM-DD");
const hours = (what: string) => z.number().min(0).optional().describe(`${what}, decimal hours (1h30 = 1.5)`);
const count = (what: string) => z.number().int().min(0).optional().describe(what);
const utcTime = (what: string) => z.string().nullable().optional().describe(`${what}, ISO 8601 with zone, stored in UTC (2026-12-19T18:05:00Z). null clears it.`);
const aircraftRef = z.union([z.string(), z.number().int()]).describe("Tail number or aircraft_id");

const filters = {
  from_date: dayText.optional().describe("First date, YYYY-MM-DD, inclusive"),
  to_date: dayText.optional().describe("Last date, YYYY-MM-DD, inclusive"),
  text: z.string().optional().describe("Words to find in comments, route and other text"),
  airports: z
    .array(z.string().regex(/^!?[A-Za-z0-9]{2,5}!?$/))
    .optional()
    .describe("Flights whose route has any of these codes. \"!KDEN\" means it starts there, \"KDEN!\" that it ends there."),
  aircraft: z.array(aircraftRef).optional().describe("Only these aircraft (tail numbers or aircraft_ids)"),
  model: z.string().optional().describe("Text in the aircraft model name, for example \"C-172\""),
  category_class: z.array(z.enum(CATEGORY_CLASSES)).optional(),
  has: z.array(z.enum(FLIGHT_FEATURES)).optional().describe("Flights must have all of these"),
  properties: z.array(z.union([z.string(), z.number().int()])).optional().describe("Flights must have all of these properties (name or ID)"),
  aircraft_kind: z.enum(["any", "real", "training_device"]).optional(),
};
type Filters = QueryInput & { aircraft?: (string | number)[]; properties?: (string | number)[] };

async function query(f: Filters) {
  const [list, types] = await Promise.all([f.aircraft?.length ? client.aircraft() : [], f.properties?.length ? propertyTypes() : []]);
  return buildQuery(
    f,
    f.aircraft?.map((a) => resolveAircraft(list, a).AircraftID),
    f.properties?.map((p) => findPropertyType(types, p).PropTypeID),
  );
}

const flightFields = {
  route: z.string().max(128).optional().describe("Airport codes in order, for example \"KDEN KASE KDEN\""),
  comments: z.string().max(13000).optional(),
  total_time: hours("Total flight time"),
  pic: hours("Pilot in command"),
  sic: hours("Second in command"),
  dual_received: hours("Dual received"),
  cfi: hours("Time as instructor"),
  cross_country: hours("Cross-country"),
  night: hours("Night"),
  imc: hours("Actual instrument"),
  simulated_instrument: hours("Simulated instrument (hood)"),
  ground_sim: hours("Ground simulator"),
  approaches: count("Instrument approaches"),
  holds: z.boolean().optional().describe("Holding procedures flown"),
  landings: count("All landings, day and night, touch-and-go and full-stop"),
  full_stop_day_landings: count("Full-stop landings by day"),
  full_stop_night_landings: count("Full-stop landings at night"),
  hobbs_start: z.number().min(0).optional(),
  hobbs_end: z.number().min(0).optional(),
  engine_start: utcTime("Engine start"),
  engine_end: utcTime("Engine shutdown"),
  flight_start: utcTime("Takeoff"),
  flight_end: utcTime("Landing"),
  is_public: z.boolean().optional().describe("Share the flight publicly. Leave out unless the user asks."),
  properties: z
    .array(z.object({ property: z.union([z.string(), z.number().int()]), value: z.union([z.string(), z.number(), z.boolean(), z.null()]) }))
    .optional()
    .describe("Extra logbook fields by name or ID from myflightbook_list_property_types. A value of null removes the property."),
};

const reads = { readOnlyHint: true, openWorldHint: true };
const adds = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const changes = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

// ---------- sign-in ----------

server.registerTool(
  "myflightbook_sign_in",
  {
    title: "Sign in to MyFlightbook",
    description:
      "Start signing in to MyFlightbook. Opens the approval page in the user's browser and returns its link; always show the user the link too. After they approve, the browser normally ends on a page that can't load, which is expected: ask the user for the full address from its address bar and pass it as callback_url to finish. If MyFlightbook says the redirect URI is not registered, the callback registered for the client must be exactly the redirect_uri in the link. Never ask for the user's password.",
    inputSchema: {
      callback_url: z.string().optional().describe("To finish a sign-in: the full address the browser was sent to after approval"),
    },
    annotations: { ...adds, title: "Sign in to MyFlightbook" },
  },
  async ({ callback_url }) =>
    run(async () => {
      if (callback_url) {
        if (!URL.canParse(callback_url)) throw new Error("callback_url must be the full address, starting with https://.");
        await auth.finishSignIn(new URL(callback_url));
        return auth.status();
      }
      const { url, listening } = await auth.startSignIn();
      openBrowser(url);
      return {
        url,
        next: listening
          ? "Ask the user to approve access on this page, then carry on. The link works for 10 minutes."
          : "Ask the user to approve access on this page. The browser will then show a page that can't load: ask for its full address and call this tool with callback_url.",
      };
    }),
);

server.registerTool(
  "myflightbook_status",
  {
    title: "Check the MyFlightbook sign-in",
    description: "Show whether this server is signed in to MyFlightbook and which permissions it has.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => run(async () => ({ version: VERSION, ...(await auth.status()), readOnly: READ_ONLY })),
);

server.registerTool(
  "myflightbook_sign_out",
  {
    title: "Sign out of MyFlightbook",
    description: "Revoke this server's access to MyFlightbook and delete the saved token from this computer.",
    inputSchema: {},
    annotations: { ...changes, idempotentHint: true },
  },
  async () =>
    run(async () => {
      const { revoked } = await auth.signOut();
      propertyTypes.clear();
      return {
        signedOut: true,
        revoked,
        ...(revoked ? {} : { note: "MyFlightbook did not confirm that access was revoked. The user can remove it under their account's authorized apps." }),
      };
    }),
);

// ---------- read tools ----------

server.registerTool(
  "myflightbook_list_flights",
  {
    title: "Search flights",
    description:
      "Search the user's logbook, newest first. Times are decimal hours; fields that are zero or empty are left out. For sums over many flights use myflightbook_get_totals with the same filters instead of adding up a list.",
    inputSchema: {
      ...filters,
      limit: z.number().int().min(1).max(200).optional().describe("Default 25"),
      offset: z.number().int().min(0).optional().describe("For paging; use next_offset from the last result"),
    },
    annotations: reads,
  },
  async ({ limit = 25, offset = 0, ...f }) =>
    run(async () => {
      const [fq, types] = await Promise.all([query(f), propertyTypes()]);
      // One extra row tells whether there is another page.
      const rows = await client.flights(fq, offset, limit + 1);
      const flights = rows.slice(0, limit).map((r) => compactFlight(r, types));
      return { count: flights.length, ...(rows.length > limit ? { next_offset: offset + limit } : {}), flights };
    }),
);

server.registerTool(
  "myflightbook_get_flight",
  {
    title: "Get one flight",
    description: "Get one logbook entry with all its fields, properties and signature state.",
    inputSchema: { flight_id: z.number().int().positive() },
    annotations: reads,
  },
  async ({ flight_id }) => run(async () => show(await flightById(flight_id))),
);

server.registerTool(
  "myflightbook_get_totals",
  {
    title: "Get flight totals",
    description:
      "Totals computed by MyFlightbook (hours by category/class and model, landings, approaches, night, instrument, properties and so on), for the whole logbook or only the flights that match the filters.",
    inputSchema: filters,
    annotations: reads,
  },
  async (f) => run(async () => compactTotals(await client.totals(await query(f)))),
);

server.registerTool(
  "myflightbook_get_currency",
  {
    title: "Get pilot currency",
    description:
      "Currency as MyFlightbook computes it: passenger and instrument currency, flight review, medical, certificates, aircraft inspections and the user's own deadlines. This is an aid, not legal advice; the pilot in command decides.",
    inputSchema: {},
    annotations: reads,
  },
  async () => run(async () => compactCurrency(await client.currency())),
);

server.registerTool(
  "myflightbook_list_aircraft",
  {
    title: "List aircraft",
    description: "List the aircraft in the user's account with their IDs, models and notes.",
    inputSchema: { include_hidden: z.boolean().optional().describe("Also list aircraft the user hid from selection lists") },
    annotations: reads,
  },
  async ({ include_hidden }) =>
    run(async () => {
      const all = await client.aircraft();
      const shown = include_hidden ? all : all.filter((a) => !a.HideFromSelection);
      return { aircraft: shown.map(compactAircraft), ...(shown.length < all.length ? { hidden: all.length - shown.length } : {}) };
    }),
);

server.registerTool(
  "myflightbook_find_models",
  {
    title: "Find aircraft models",
    description: "Search MyFlightbook's list of makes and models for the model_id that myflightbook_add_aircraft needs.",
    inputSchema: { search: z.string().min(2).describe("Words that must all appear, for example \"cessna 172 S\"") },
    annotations: reads,
  },
  async ({ search }) =>
    run(async () => {
      const words = search.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = (await models()).filter((m) => words.every((w) => m.Description?.toLowerCase().includes(w)));
      return {
        matches: hits.length,
        ...(hits.length > 50 ? { note: "Showing the first 50. Add words to narrow it down." } : {}),
        models: hits.slice(0, 50).map((m) => ({ model_id: m.ModelID, name: m.Description })),
      };
    }),
);

server.registerTool(
  "myflightbook_list_property_types",
  {
    title: "List flight property types",
    description:
      "List the extra fields a flight can have (for example Block Out, Tach Start, Night Takeoffs, Name of Student) with their IDs and value types. MyFlightbook has hundreds: without a search only the ones the user has used are listed.",
    inputSchema: { search: z.string().optional().describe("Text in the name or description; searches all property types") },
    annotations: reads,
  },
  async ({ search }) =>
    run(async () => {
      const low = search?.toLowerCase();
      const hits = (await propertyTypes()).filter((t) => (low ? `${t.Title} ${t.Description ?? ""}`.toLowerCase().includes(low) : t.IsFavorite));
      return {
        matches: hits.length,
        properties: hits.slice(0, 100).map((t) => ({ id: t.PropTypeID, name: t.Title, type: propertyKind(t), ...(t.Description ? { description: t.Description } : {}) })),
      };
    }),
);

server.registerTool(
  "myflightbook_list_visited_airports",
  {
    title: "List visited airports",
    description: "Airports the user has flown to, with the number of visits and the first and last visit.",
    inputSchema: {
      search: z.string().optional().describe("Text in the code, name, region or country"),
      sort: z.enum(["visits", "first_visit", "last_visit", "code"]).optional().describe("Default visits. Dates sort newest first."),
      limit: z.number().int().min(1).max(1000).optional().describe("Default 100"),
    },
    annotations: reads,
  },
  async ({ search, sort = "visits", limit = 100 }) =>
    run(async () => {
      const low = search?.toLowerCase();
      const all = (await client.visitedAirports()).map(compactAirport).filter((a) => !low || JSON.stringify(Object.values(a)).toLowerCase().includes(low));
      const key = (a: Record<string, unknown>) => String(a[sort] ?? "");
      all.sort((a, b) => (sort === "visits" ? Number(b.visits) - Number(a.visits) : sort === "code" ? key(a).localeCompare(key(b)) : key(b).localeCompare(key(a))));
      return { matches: all.length, airports: all.slice(0, limit) };
    }),
);

server.registerTool(
  "myflightbook_list_pending_flights",
  {
    title: "List pending flights",
    description: "List pending flights: drafts, often imported from other services, that are not in the logbook and count for no totals or currency until committed.",
    inputSchema: {},
    annotations: reads,
  },
  async () =>
    run(async () => {
      const [list, types] = await Promise.all([client.pendingFlights(), propertyTypes()]);
      return { count: list.length, pending: list.map((f) => compactFlight(f, types)) };
    }),
);

server.registerTool(
  "myflightbook_check_flight",
  {
    title: "Check a flight for mistakes",
    description:
      "Run MyFlightbook's own checks (for example time that doesn't add up, or more night landings than landings) on a flight in the logbook or a pending flight. Changes nothing.",
    inputSchema: { flight_id: z.number().int().positive().optional(), pending_id: z.string().optional() },
    annotations: reads,
  },
  async ({ flight_id, pending_id }) =>
    run(async () => {
      if ((flight_id === undefined) === (pending_id === undefined)) throw new Error("Give either flight_id or pending_id.");
      const f = flight_id !== undefined ? await flightById(flight_id) : await pendingById(pending_id!);
      return { issues: await client.checkFlight({ ...f, FlightImages: undefined }) };
    }),
);

server.registerTool(
  "myflightbook_download_flight_path",
  {
    title: "Download a flight path",
    description: "Save the recorded path of a flight as a GPX file in a folder on this computer. Only for flights with telemetry (has: [\"telemetry\"] finds them). Does not overwrite files.",
    inputSchema: {
      flight_id: z.number().int().positive(),
      dest_dir: z.string().describe("Folder to save into; created if missing. ~ is allowed."),
    },
    annotations: adds,
  },
  async ({ flight_id, dest_dir }) =>
    run(async () => {
      const gpx = await client.flightPathGpx(flight_id);
      if (!gpx) throw new Error(`Flight ${flight_id} has no recorded path, or is not in this logbook.`);
      const dir = expandPath(dest_dir);
      await mkdir(dir, { recursive: true });
      const path = join(dir, `myflightbook-${flight_id}.gpx`);
      await writeFile(path, gpx, { flag: "wx" });
      return { saved: path };
    }),
);

// ---------- write tools ----------

if (!READ_ONLY) {
  server.registerTool(
    "myflightbook_add_flight",
    {
      title: "Add a flight",
      description:
        "Add a flight to the logbook. Enter only what the user gave or confirmed; never estimate times, landings or conditions. Call with dry_run first: it returns the entry, MyFlightbook's own warnings and flights already logged that day, so duplicates show up before saving. If the aircraft has a default role, MyFlightbook fills in PIC, SIC or CFI time by itself. as_pending saves a draft instead.",
      inputSchema: {
        date: dayText.describe("Date of flight, YYYY-MM-DD"),
        aircraft: aircraftRef,
        ...flightFields,
        dry_run: z.boolean().optional().describe("Check the entry without saving it"),
        as_pending: z.boolean().optional().describe("Save as a pending flight for the user to review and commit later"),
      },
      annotations: adds,
    },
    async ({ aircraft, dry_run, as_pending, ...input }) =>
      run(async () => {
        const [list, types] = await Promise.all([client.aircraft(), propertyTypes()]);
        const ac = resolveAircraft(list, aircraft);
        const le = applyInput({}, input, types, ac);
        if (dry_run) {
          const [issues, sameDay] = await Promise.all([client.checkFlight(le), client.flights(buildQuery({ from_date: input.date, to_date: input.date }), 0, 20)]);
          return {
            dry_run: true,
            entry: compactFlight({ ...le, ModelDisplay: ac.ModelDescription }, types),
            warnings: issues,
            already_logged_that_day: sameDay.map((f) => compactFlight(f, types)),
          };
        }
        if (as_pending) {
          const before = new Set((await client.pendingFlights()).map((p) => p.PendingID));
          const added = (await client.createPending(le)).filter((p) => !before.has(p.PendingID));
          return { saved_as_pending: added.map((p) => compactFlight(p, types)) };
        }
        const saved = await client.commitFlight(le);
        return { saved: await showSaved(saved?.FlightID, le) };
      }),
  );

  server.registerTool(
    "myflightbook_update_flight",
    {
      title: "Change a flight",
      description:
        "Change a logbook entry. Only the given fields change; everything else, telemetry and images included, stays. Use 0 to clear a number and \"\" to clear text. Returns the entry before and after. Changing a flight an instructor signed invalidates the signature, so that needs allow_signed.",
      inputSchema: {
        flight_id: z.number().int().positive(),
        date: dayText.optional(),
        aircraft: aircraftRef.optional(),
        ...flightFields,
        allow_signed: z.boolean().optional().describe("Only after the user agreed to lose the instructor's signature"),
      },
      annotations: { ...changes, idempotentHint: true },
    },
    async ({ flight_id, aircraft, allow_signed, ...input }) =>
      run(async () => {
        const [old, types, list] = await Promise.all([flightById(flight_id), propertyTypes(), aircraft === undefined ? ([] as RawAircraft[]) : client.aircraft()]);
        guardSigned(old, allow_signed, "Changing it will invalidate that signature.");
        const le = applyInput(old, input, types, aircraft === undefined ? undefined : resolveAircraft(list, aircraft));
        delete le.FlightImages; // read-only here, and large
        await client.commitFlight(le);
        return { before: compactFlight(old, types), after: await showSaved(flight_id, le) };
      }),
  );

  server.registerTool(
    "myflightbook_delete_flight",
    {
      title: "Delete a flight",
      description: "Permanently delete a logbook entry. There is no undo: show the user the flight and get their explicit OK first. Returns the deleted entry's data.",
      inputSchema: {
        flight_id: z.number().int().positive(),
        allow_signed: z.boolean().optional().describe("Only after the user agreed to delete a flight that an instructor signed"),
      },
      annotations: changes,
    },
    async ({ flight_id, allow_signed }) =>
      run(async () => {
        const old = await flightById(flight_id);
        guardSigned(old, allow_signed, "Deleting it also deletes that signature.");
        const deleted = await show(old);
        if (!(await client.deleteFlight(flight_id))) throw new Error(`MyFlightbook did not delete flight ${flight_id}.`);
        return { deleted };
      }),
  );

  server.registerTool(
    "myflightbook_update_pending_flight",
    {
      title: "Change a pending flight",
      description: "Change a pending flight. Only the given fields change. It stays pending.",
      inputSchema: { pending_id: z.string(), date: dayText.optional(), aircraft: aircraftRef.optional(), ...flightFields },
      annotations: { ...changes, idempotentHint: true },
    },
    async ({ pending_id, aircraft, ...input }) =>
      run(async () => {
        const [old, types, list] = await Promise.all([pendingById(pending_id), propertyTypes(), aircraft === undefined ? ([] as RawAircraft[]) : client.aircraft()]);
        const pf = applyInput(old, input, types, aircraft === undefined ? undefined : resolveAircraft(list, aircraft));
        const after = (await client.updatePending(pf)).find((p) => p.PendingID === pending_id);
        return { before: compactFlight(old, types), after: after && compactFlight(after, types) };
      }),
  );

  server.registerTool(
    "myflightbook_commit_pending_flight",
    {
      title: "Commit a pending flight",
      description: "Move a pending flight into the logbook, where it counts for totals and currency. Show the user the flight first.",
      inputSchema: { pending_id: z.string() },
      annotations: adds,
    },
    async ({ pending_id }) =>
      run(async () => {
        const pf = await pendingById(pending_id);
        const remaining = await client.commitPending(pf);
        // The API returns only what is still pending. New entries get the highest ID.
        const date = pf.Date?.slice(0, 10);
        const sameDay = date ? await client.flights(buildQuery({ from_date: date, to_date: date }), 0, 50).catch(() => []) : [];
        const newest = sameDay.sort((a, b) => (b.FlightID ?? 0) - (a.FlightID ?? 0))[0];
        return { committed: await show(newest ?? pf), still_pending: remaining.length };
      }),
  );

  server.registerTool(
    "myflightbook_delete_pending_flight",
    {
      title: "Delete a pending flight",
      description: "Permanently delete a pending flight without adding it to the logbook. Get the user's OK first.",
      inputSchema: { pending_id: z.string() },
      annotations: changes,
    },
    async ({ pending_id }) =>
      run(async () => {
        const deleted = await show(await pendingById(pending_id));
        const remaining = await client.deletePending(pending_id);
        return { deleted, still_pending: remaining.length };
      }),
  );

  const KINDS = ["real", "uncertified_sim", "sim_ifr", "sim_ifr_landings", "atd"] as const;
  server.registerTool(
    "myflightbook_add_aircraft",
    {
      title: "Add an aircraft",
      description:
        "Add an aircraft to the user's account so flights can be logged in it. If the tail number is already known to MyFlightbook, that shared record is used. Find model_id with myflightbook_find_models and confirm the exact model with the user.",
      inputSchema: {
        tail: z.string().optional().describe("Tail number with country prefix, for example N12345. Not needed for simulators, which get one assigned."),
        model_id: z.number().int().positive(),
        kind: z.enum(KINDS).optional().describe("Default real"),
      },
      annotations: { ...adds, idempotentHint: true },
    },
    async ({ tail, model_id, kind = "real" }) =>
      run(async () => {
        if (kind === "real" && !tail?.trim()) throw new Error("A real aircraft needs a tail number.");
        const before = new Set((await client.aircraft()).map((a) => a.AircraftID));
        const after = await client.addAircraft(tail?.trim() || "SIM", model_id, KINDS.indexOf(kind) + 1);
        const added = after.filter((a) => !before.has(a.AircraftID));
        if (added.length) return { added: added.map(compactAircraft) };
        return { added: [], note: "Nothing new was added: this aircraft was already in the account." };
      }),
  );
}

// ---------- start ----------

await server.connect(new StdioServerTransport());
console.error(`myflightbook-mcp ${VERSION} running on stdio${READ_ONLY ? " (read-only)" : ""}`);
