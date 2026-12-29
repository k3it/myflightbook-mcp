// End-to-end tests: the built server over stdio, against a local mock of MyFlightbook. All data is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMock } from "./mock.mjs";

const freePort = () =>
  new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });

async function start(t, { env = {}, signIn = true } = {}) {
  const mock = await startMock();
  const dir = await mkdtemp(join(tmpdir(), "mfb-test-"));
  const tokenFile = join(dir, "sub", "token.json");
  const redirect = `http://127.0.0.1:${await freePort()}/callback`;
  const connect = async (extra = {}) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [new URL("../dist/index.js", import.meta.url).pathname],
        stderr: "ignore",
        env: {
          PATH: process.env.PATH,
          MYFLIGHTBOOK_CLIENT_ID: "test-client",
          MYFLIGHTBOOK_CLIENT_SECRET: "${user_config.client_secret}", // an unset optional setting
          MYFLIGHTBOOK_BASE_URL: mock.base,
          MYFLIGHTBOOK_REDIRECT_URI: redirect,
          MYFLIGHTBOOK_TOKEN_FILE: tokenFile,
          MYFLIGHTBOOK_NO_BROWSER: "1",
          ...env,
          ...extra,
        },
      }),
    );
    t.after(() => client.close());
    const raw = async (name, args = {}) => {
      const r = await client.callTool({ name: `myflightbook_${name}`, arguments: args });
      return { error: !!r.isError, text: r.content[0].text };
    };
    const call = async (name, args) => {
      const r = await raw(name, args);
      assert.equal(r.error, false, r.text);
      return JSON.parse(r.text);
    };
    const err = async (name, args) => {
      const r = await raw(name, args);
      assert.equal(r.error, true, `expected an error, got ${r.text}`);
      return r.text;
    };
    return { client, call, err };
  };
  t.after(async () => {
    mock.close();
    await rm(dir, { recursive: true, force: true });
  });
  const s = await connect();
  if (signIn) {
    const { url } = await s.call("sign_in");
    assert.equal((await fetch(url)).status, 200);
  }
  return { ...s, mock, db: mock.db, tokenFile, dir, connect };
}

test("sign-in: PKCE over the loopback redirect, private token file, sign-out revokes", async (t) => {
  const s = await start(t, { signIn: false });
  assert.match(await s.err("get_currency"), /myflightbook_sign_in/);
  const { url } = await s.call("sign_in");
  const u = new URL(url);
  // A forged callback is refused and does not end the real sign-in.
  const forged = await fetch(`${u.searchParams.get("redirect_uri")}?code=evil&state=wrong`);
  assert.equal(forged.status, 400);
  assert.equal((await fetch(url)).status, 200);
  const st = await s.call("status");
  assert.equal(st.signedIn, true);
  assert.deepEqual(st.missingPermissions, []);
  assert.equal((await stat(s.tokenFile)).mode & 0o777, 0o600);
  const { refreshToken } = JSON.parse(await readFile(s.tokenFile, "utf8"));
  assert.deepEqual(await s.call("sign_out"), { signedOut: true, revoked: true });
  assert.deepEqual(s.db.revoked, [refreshToken]);
  await assert.rejects(stat(s.tokenFile));
});

test("sign-in by default uses the https callback, and the address is pasted back", async (t) => {
  const s = await start(t, { signIn: false, env: { MYFLIGHTBOOK_REDIRECT_URI: "" } });
  const { url, next } = await s.call("sign_in");
  assert.equal(new URL(url).searchParams.get("redirect_uri"), "https://127.0.0.1:8377/callback");
  assert.match(next, /callback_url/);
  const r = await fetch(url, { redirect: "manual" });
  assert.equal((await s.call("sign_in", { callback_url: r.headers.get("location") })).signedIn, true);
});

test("a rejected access token is refreshed once, and the rotated refresh token is saved", async (t) => {
  const s = await start(t);
  const before = JSON.parse(await readFile(s.tokenFile, "utf8"));
  s.db.access.clear();
  await Promise.all([s.call("get_currency"), s.call("list_aircraft"), s.call("get_totals")]);
  assert.equal(s.db.refreshRequests, 1); // parallel calls share one refresh
  const now = JSON.parse(await readFile(s.tokenFile, "utf8"));
  assert.notEqual(now.refreshToken, before.refreshToken);
});

test("two copies of the server share one sign-in", async (t) => {
  const s = await start(t);
  const other = await s.connect();
  s.db.access.clear();
  await s.call("get_currency");
  await other.call("get_currency");
  // A refresh token that is used up, with no newer one on disk, means signing in again.
  const stale = JSON.parse(await readFile(s.tokenFile, "utf8"));
  s.db.refresh.get(stale.refreshToken).used = true;
  s.db.access.clear();
  assert.match(await s.err("get_currency"), /expired or was revoked.*myflightbook_sign_in/);
});

test("read-only mode asks for read scopes only and hides write tools", async (t) => {
  const s = await start(t, { env: { MYFLIGHTBOOK_READ_ONLY: "true" } });
  const names = (await s.client.listTools()).tools.map((x) => x.name);
  assert.ok(names.includes("myflightbook_list_flights"));
  assert.ok(!names.some((n) => /add|update|delete|commit/.test(n)), names.join());
  const st = await s.call("status");
  assert.ok(!st.permissions.some((p) => p.startsWith("add")));
  // The same token in a read-write server gives a clear message, not a refresh loop.
  const rw = await s.connect({ MYFLIGHTBOOK_READ_ONLY: "false" });
  assert.match(await rw.err("delete_pending_flight", { pending_id: "p-1" }), /requires scope "addflight".*myflightbook_sign_in/s);
});

test("currency: a status left out of the response means NOT CURRENT", async (t) => {
  const s = await start(t);
  const c = await s.call("get_currency");
  assert.equal(c[0].status, "NOT CURRENT");
  assert.equal(c[1].status, "current");
  assert.equal(s.db.calls.at(-1).language, "en-US");
});

test("flights: filters, paging, and compact output without private links", async (t) => {
  const s = await start(t);
  const p1 = await s.call("list_flights", { limit: 1 });
  assert.equal(p1.next_offset, 1);
  assert.equal(p1.flights[0].flight_id, 1002);
  const p2 = await s.call("list_flights", { limit: 1, offset: 1 });
  assert.equal(p2.next_offset, undefined);
  const f = p2.flights[0];
  assert.deepEqual(f.properties, [{ id: 166, name: "Name of Student(s)", value: "Pat" }, { id: 73, name: "Night Takeoffs", value: 2 }]);
  assert.equal(f.images, 1);
  assert.ok(!JSON.stringify(f).includes("secret-link"));

  await s.call("list_flights", { from_date: "2026-12-01", to_date: "2026-12-31", aircraft: ["n123ab"], airports: ["!kden"], category_class: ["Helicopter"], has: ["night", "tailwheel"], properties: ["Block Out"], aircraft_kind: "real", text: "a <b> & c" });
  assert.deepEqual(s.db.calls.at(-1).args.fq, {
    DateRange: 9, DateMin: "2026-12-01T00:00:00", DateMax: "2026-12-31T00:00:00", GeneralText: "a <b> & c", AirportList: ["!KDEN"], AircraftIDList: [11],
    CatClasses: [{ IdCatClass: 7 }], PropertyTypes: [{ PropTypeID: 187 }], PropertiesConjunction: 1, HasNight: true, IsTailwheel: true, AircraftInstanceTypes: 1,
  });
  assert.match(await s.err("list_flights", { from_date: "2026-02-30" }), /real date/);
  assert.match(await s.err("list_flights", { aircraft: ["N000"] }), /not in this MyFlightbook account/);
});

test("other reads", async (t) => {
  const s = await start(t);
  assert.deepEqual((await s.call("get_totals"))["Category/class"], [{ name: "ASEL", value: 2.5, unit: "hours" }]);
  const ac = await s.call("list_aircraft");
  assert.equal(ac.aircraft.length, 1);
  assert.equal(ac.hidden, 1);
  assert.equal((await s.call("find_models", { search: "172 cessna" })).models[0].model_id, 5);
  assert.equal((await s.call("list_property_types")).matches, 2);
  assert.equal((await s.call("list_property_types", { search: "tach" })).properties[0].type, "decimal");
  assert.equal((await s.call("list_visited_airports", { search: "aspen" })).airports[0].code, "KASE");
  const { saved } = await s.call("download_flight_path", { flight_id: 1001, dest_dir: s.dir });
  assert.equal(await readFile(saved, "utf8"), "<gpx/>");
  await writeFile(saved, "mine");
  assert.match(await s.err("download_flight_path", { flight_id: 1001, dest_dir: s.dir }), /EEXIST/);
  assert.match(await s.err("download_flight_path", { flight_id: 1002, dest_dir: s.dir }), /no recorded path/);
});

test("add: dry run saves nothing and shows same-day flights; saving keeps odd text intact", async (t) => {
  const s = await start(t);
  const entry = {
    date: "2026-12-05", aircraft: "N123AB", route: "KDEN KAPA", comments: "wind <b>gusty</b> & 20kt &#39; \u00e9", total_time: 0.7, landings: 1, engine_start: "2026-12-05T11:00:00-07:00",
    properties: [{ property: "block out", value: "2026-12-05T18:01:00Z" }, { property: 40, value: true }, { property: "Tachometer Start", value: 1234.5 }],
  };
  const dry = await s.call("add_flight", { ...entry, dry_run: true });
  assert.equal(dry.already_logged_that_day[0].flight_id, 1002);
  assert.equal(s.db.flights.length, 2);
  const { saved } = await s.call("add_flight", entry);
  assert.equal(saved.comments, entry.comments);
  assert.equal(saved.engine_start, "2026-12-05T18:00:00Z");
  assert.deepEqual(saved.properties.map((p) => p.value), ["2026-12-05T18:01:00Z", true, 1234.5]);
  assert.equal(s.db.flights.length, 3);
});

test("add: bad input is refused before anything is sent", async (t) => {
  const s = await start(t);
  const base = { date: "2026-12-05", aircraft: 11 };
  assert.match(await s.err("add_flight", { ...base, engine_start: "2026-12-05T18:00:00" }), /time zone/);
  assert.match(await s.err("add_flight", { ...base, properties: [{ property: 73, value: 1.5 }] }), /whole number/);
  assert.match(await s.err("add_flight", { ...base, properties: [{ property: 166, value: "x".repeat(128) }] }), /127/);
  assert.match(await s.err("add_flight", { ...base, properties: [{ property: "nope", value: 1 }] }), /No property/);
  assert.match(await s.err("add_flight", { ...base, total_time: -1 }), /total_time/);
  assert.equal(s.db.flights.length, 2);
});

test("update: changes only the given fields and can remove a property", async (t) => {
  const s = await start(t);
  const { before, after } = await s.call("update_flight", { flight_id: 1001, night: 0.5, full_stop_day_landings: 0, properties: [{ property: 73, value: null }, { property: 166, value: "Alex" }] });
  assert.equal(before.night, undefined);
  assert.equal(after.night, 0.5);
  assert.equal(after.full_stop_day_landings, undefined);
  assert.deepEqual(after.properties, [{ id: 166, name: "Name of Student(s)", value: "Alex" }]);
  const sent = s.db.calls.find((c) => c.name === "CommitFlightWithOptions").args.le;
  assert.equal(sent.SomeFutureField, "keep me");
  assert.deepEqual(sent.Videos, [{ ID: 3 }]);
  assert.equal(sent.Comment, "Smooth");
  assert.equal(sent.FlightStart, "2026-12-01T18:00:00Z");
  assert.equal("FlightImages" in sent, false);
  assert.equal("FlightData" in sent, false); // sending it would replace the telemetry
  assert.deepEqual(sent.CustomProperties.map((p) => p.PropID), [501, 502]);
});

test("signed flights need explicit permission to change or delete", async (t) => {
  const s = await start(t);
  assert.match(await s.err("update_flight", { flight_id: 1002, comments: "x" }), /signed by Sam Instructor/);
  assert.match(await s.err("delete_flight", { flight_id: 1002 }), /signed by Sam Instructor/);
  assert.ok(!s.db.calls.some((c) => /Commit|Delete/.test(c.name)));
  const { after } = await s.call("update_flight", { flight_id: 1002, comments: "x", allow_signed: true });
  assert.match(after.signature.state, /no longer valid/);
  assert.equal((await s.call("delete_flight", { flight_id: 1002, allow_signed: true })).deleted.flight_id, 1002);
  assert.match(await s.err("delete_flight", { flight_id: 9999 }), /not in this logbook/);
});

test("pending flights: create, change aircraft, commit, delete", async (t) => {
  const s = await start(t);
  const made = await s.call("add_flight", { date: "2026-12-20", aircraft: 11, total_time: 1, as_pending: true });
  assert.equal(made.saved_as_pending.length, 1);
  assert.equal(s.db.flights.length, 2);
  await s.call("update_pending_flight", { pending_id: "p-1", aircraft: "N9XY", total_time: 0.6 });
  const pf = s.db.pending.find((p) => p.PendingID === "p-1");
  assert.equal(pf.AircraftID, 12);
  assert.equal(pf.TailNumDisplay, "N-9XY"); // the server matches by tail first
  assert.equal(pf.FlightData, "LAT,LON\n1,2");
  const { committed, still_pending } = await s.call("commit_pending_flight", { pending_id: "p-1" });
  assert.equal(committed.total_time, 0.6);
  assert.ok(committed.flight_id > 1002);
  assert.equal(still_pending, 1);
  await s.call("delete_pending_flight", { pending_id: made.saved_as_pending[0].pending_id });
  assert.equal(s.db.pending.length, 0);
  assert.match(await s.err("commit_pending_flight", { pending_id: "p-1" }), /no pending flight/);
});

test("add aircraft", async (t) => {
  const s = await start(t);
  assert.equal((await s.call("add_aircraft", { tail: "N77ZZ", model_id: 5 })).added[0].tail, "N77ZZ");
  assert.match((await s.call("add_aircraft", { tail: "N77ZZ", model_id: 5 })).note, /already/);
  assert.match(await s.err("add_aircraft", { model_id: 5 }), /tail number/);
});
