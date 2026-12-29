// A small stand-in for MyFlightbook, written from its server source (OAuthServer.cs, OAuthWebService.cs, WebService.cs).
// It copies the behavior that matters to a client: PKCE, single-use codes, rotating refresh tokens, scope checks,
// default values left out of responses, ASP.NET's rejection of HTML-like form values, and full-entry saves.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const SCOPES = {
  FlightsWithQueryAndOffset: "readflight", AvailablePropertyTypesForUser: "readflight", PendingFlightsForUser: "readflight",
  CheckFlight: "readflight", FlightPathForFlightGPX: "readflight", TotalsForUserWithQuery: "totals", GetCurrencyForUser: "currency",
  AircraftForUser: "readaircraft", MakesAndModels: "readaircraft", VisitedAirports: "visited", AddAircraftForUser: "addaircraft",
  CommitFlightWithOptions: "addflight", DeleteLogbookEntry: "addflight", CreatePendingFlight: "addflight",
  UpdatePendingFlight: "addflight", DeletePendingFlight: "addflight", CommitPendingFlight: "addflight",
};
// Newtonsoft's DefaultValueHandling.Ignore
const strip = (v) =>
  Array.isArray(v) ? v.map(strip)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== 0 && x !== false && x != null && x !== "0001-01-01T00:00:00").map(([k, x]) => [k, strip(x)]))
  : v;

export async function startMock() {
  const db = {
    clientId: "test-client",
    codes: new Map(), access: new Map(), refresh: new Map(), calls: [], revoked: [], refreshRequests: 0,
    aircraft: [
      { AircraftID: 11, TailNumber: "N123AB", ModelID: 5, ModelDescription: "C-172 S", ModelCommonName: "Skyhawk", InstanceTypeID: 1 },
      { AircraftID: 12, TailNumber: "N-9XY", ModelID: 6, ModelDescription: "RV-7", InstanceTypeID: 1, HideFromSelection: true },
    ],
    types: [
      { PropTypeID: 73, Title: "Night Takeoffs", Type: 0, IsFavorite: true },
      { PropTypeID: 95, Title: "Tachometer Start", Type: 1 },
      { PropTypeID: 40, Title: "Checkride", Type: 2 },
      { PropTypeID: 187, Title: "Block Out", Type: 4 },
      { PropTypeID: 166, Title: "Name of Student(s)", Type: 5, IsFavorite: true },
    ],
    flights: [
      { FlightID: 1001, User: "pilot", AircraftID: 11, TailNumDisplay: "N123AB", ModelDisplay: "C-172 S", CatClassDisplay: "ASEL", Date: "2026-12-01T00:00:00",
        Route: "KDEN KASE", Comment: "Smooth", TotalFlightTime: 1.5, PIC: 1.5, Landings: 1, FullStopLandings: 1, FlightStart: "2026-12-01T18:00:00Z", CFISignatureState: 0,
        SendFlightLink: "https://example.test/secret-link", FlightImages: [{ URLFullImage: "x" }], Videos: [{ ID: 3 }], SomeFutureField: "keep me",
        CustomProperties: [{ PropID: 501, FlightID: 1001, PropTypeID: 166, TextValue: "Pat" }, { PropID: 502, FlightID: 1001, PropTypeID: 73, IntValue: 2 }] },
      { FlightID: 1002, User: "pilot", AircraftID: 11, TailNumDisplay: "N123AB", Date: "2026-12-05T00:00:00", Route: "KDEN", Comment: "Lesson", TotalFlightTime: 1, Dual: 1, CFISignatureState: 1, CFIName: "Sam Instructor", CustomProperties: [] },
    ],
    pending: [{ PendingID: "p-1", User: "pilot", AircraftID: 11, TailNumDisplay: "N123AB", Date: "2026-12-10T00:00:00", Route: "KDEN KAPA", Comment: "", TotalFlightTime: 0.4, FlightData: "LAT,LON\n1,2", CustomProperties: [] }],
    nextId: 2000,
  };
  const issue = (scope, res) => {
    const n = ++db.nextId;
    db.access.set(`mfb.at.${n}`, scope);
    db.refresh.set(`mfb.rt.${n}`, { scope });
    json(res, 200, { access_token: `mfb.at.${n}`, token_type: "bearer", expires_in: 1209600, refresh_token: `mfb.rt.${n}`, scope });
  };
  const json = (res, status, o) => (res.writeHead(status, { "Content-Type": "application/json" }), res.end(o === undefined ? "" : JSON.stringify(o)));
  const fail = (res, status, msg) => (res.writeHead(status, { "Content-Type": "text/plain" }), res.end(`Error: ${msg}\r\n`));
  const grantError = (res, d) => json(res, 400, { error: "invalid_grant", error_description: d });

  const commit = (le) => {
    if (!db.aircraft.some((a) => a.AircraftID === le.AircraftID)) throw new Error("Aircraft not found");
    const id = le.FlightID > 0 ? le.FlightID : ++db.nextId;
    const old = db.flights.find((f) => f.FlightID === id);
    if (le.FlightID > 0 && !old) throw new Error("Flight not yours");
    const isDefault = (p) => !p.IntValue && !p.DecValue && !p.BoolValue && !p.TextValue && (!p.DateValue || p.DateValue.startsWith("0001"));
    let props = le.CustomProperties?.length ? le.CustomProperties : (old?.CustomProperties ?? []);
    props = props.filter((p) => !isDefault(p)).map((p) => ({ ...p, FlightID: id, PropID: p.PropID ?? ++db.nextId }));
    // Existing properties that were not sent stay in the database.
    for (const p of old?.CustomProperties ?? []) if (!(le.CustomProperties ?? []).some((q) => q.PropTypeID === p.PropTypeID) && !props.includes(p)) props.push(p);
    const saved = { ...le, FlightID: id, User: "pilot", CustomProperties: props, CFISignatureState: old?.CFISignatureState ? 2 : 0 };
    db.flights = [...db.flights.filter((f) => f.FlightID !== id), saved];
    return saved;
  };

  const api = {
    FlightsWithQueryAndOffset: ({ fq, offset, maxCount }) => {
      let r = [...db.flights].sort((a, b) => b.Date.localeCompare(a.Date));
      if (fq.EnumeratedFlights) r = r.filter((f) => fq.EnumeratedFlights.includes(f.FlightID));
      if (fq.DateMin) r = r.filter((f) => f.Date >= fq.DateMin);
      if (fq.DateMax) r = r.filter((f) => f.Date <= fq.DateMax);
      if (fq.AircraftIDList) r = r.filter((f) => fq.AircraftIDList.includes(f.AircraftID));
      return r.slice(offset, maxCount < 0 ? undefined : offset + maxCount);
    },
    AvailablePropertyTypesForUser: () => db.types,
    AircraftForUser: () => db.aircraft,
    MakesAndModels: () => [{ ModelID: 5, Description: 'Cessna (C-172 S "Skyhawk") - ASEL' }, { ModelID: 6, Description: "Vans (RV-7) - ASEL" }],
    TotalsForUserWithQuery: () => [{ Description: "ASEL", Value: 2.5, NumericType: 2, Group: 1 }, { Description: "Number of flights", Value: 2, NumericType: 0, Group: 7 }],
    GetCurrencyForUser: () => [{ Attribute: "Instrument", Value: "Expired 2026-06-01", Status: 0, Discrepancy: "2 approaches", CurrencyGroup: 1 }, { Attribute: "ASEL Passengers", Value: "2027-02-01", Status: 2, CurrencyGroup: 1 }],
    VisitedAirports: () => [{ Code: "KDEN", FacilityName: "Denver", NumberOfVisits: 2, EarliestVisitDate: "2026-12-01T00:00:00", LatestVisitDate: "2026-12-05T00:00:00" }, { Code: "KASE", FacilityName: "Aspen", NumberOfVisits: 1, EarliestVisitDate: "2026-12-01T00:00:00", LatestVisitDate: "2026-12-01T00:00:00" }],
    CheckFlight: ({ le }) => (le.TotalFlightTime > 0 ? [] : ["No total time was found"]),
    FlightPathForFlightGPX: ({ idFlight }) => (idFlight === 1001 ? "<gpx/>" : null),
    CommitFlightWithOptions: ({ le }) => commit(le),
    DeleteLogbookEntry: ({ idFlight }) => {
      const n = db.flights.length;
      db.flights = db.flights.filter((f) => f.FlightID !== idFlight);
      return db.flights.length < n;
    },
    PendingFlightsForUser: () => db.pending,
    CreatePendingFlight: ({ le }) => (db.pending.push({ ...le, User: "pilot", PendingID: `p-${++db.nextId}` }), db.pending),
    UpdatePendingFlight: ({ pf }) => {
      if (pf.User !== "pilot") throw new Error("Flight not yours");
      return (db.pending = db.pending.map((p) => (p.PendingID === pf.PendingID ? pf : p)));
    },
    CommitPendingFlight: ({ pf }) => {
      if (pf.User !== "pilot") throw new Error("Flight not yours");
      commit({ ...pf, PendingID: undefined, FlightID: -1 });
      return (db.pending = db.pending.filter((p) => p.PendingID !== pf.PendingID));
    },
    DeletePendingFlight: ({ idpending }) => (db.pending = db.pending.filter((p) => p.PendingID !== idpending)),
    AddAircraftForUser: ({ szTail, idModel, idInstanceType }) => {
      if (!db.aircraft.some((a) => a.TailNumber === szTail)) db.aircraft.push({ AircraftID: ++db.nextId, TailNumber: szTail, ModelID: idModel, InstanceTypeID: idInstanceType, ModelDescription: "New" });
      return db.aircraft;
    },
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    const form = Object.fromEntries(new URLSearchParams(body));
    if (u.pathname.endsWith("/mvc/oAuth/Authorize")) {
      const q = Object.fromEntries(u.searchParams);
      if (q.client_id !== db.clientId || q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge) return fail(res, 400, "bad authorize request");
      const code = `code-${++db.nextId}`;
      db.codes.set(code, q);
      res.writeHead(302, { Location: `${q.redirect_uri}?code=${code}&state=${q.state}&iss=x` });
      return res.end();
    }
    if (u.pathname.endsWith("/mvc/oAuth/OAuthToken")) {
      if (form.client_id !== db.clientId) return json(res, 401, { error: "invalid_client", error_description: "Unknown client" });
      if (form.grant_type === "authorization_code") {
        const q = db.codes.get(form.code);
        db.codes.delete(form.code);
        if (!q || q.redirect_uri !== form.redirect_uri) return grantError(res, "Invalid authorization code");
        if (createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== q.code_challenge) return grantError(res, "PKCE verification failed");
        return issue(q.scope, res);
      }
      db.refreshRequests++;
      const r = db.refresh.get(form.refresh_token);
      if (!r || r.used) return grantError(res, "Refresh token has already been used");
      r.used = true;
      return issue(r.scope, res);
    }
    if (u.pathname.endsWith("/mvc/oAuth/Revoke")) {
      db.revoked.push(form.token);
      return json(res, 200);
    }
    const name = /\/mvc\/oAuth\/OAuthResource\/(\w+)$/.exec(u.pathname)?.[1];
    if (!name || !api[name]) return fail(res, 500, "No service call was requested");
    const scope = db.access.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]);
    if (scope === undefined) return fail(res, 401, "Invalid, expired, or missing oAuth2 access token");
    if (!scope.split(" ").includes(SCOPES[name])) return fail(res, 401, `Requested action requires scope "${SCOPES[name]}", which is not granted.`);
    if (Object.values(form).some((v) => /<[a-z!/?]|&#/i.test(v))) return fail(res, 500, "A potentially dangerous Request.Form value was detected from the client");
    const args = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, ["szTail", "idpending"].includes(k) ? v : JSON.parse(v)]));
    db.calls.push({ name, args, language: req.headers["accept-language"] });
    try {
      const out = api[name](args);
      json(res, 200, out == null ? undefined : strip(out));
    } catch (e) {
      fail(res, 500, e.message);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { db, base: `http://127.0.0.1:${server.address().port}/logbook`, close: () => (server.closeAllConnections(), server.close()) };
}
