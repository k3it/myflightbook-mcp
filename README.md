# myflightbook-mcp

An [MCP](https://modelcontextprotocol.io) server for [MyFlightbook](https://myflightbook.com), the free online pilot logbook. It lets Claude (or any MCP client) search your flights, read totals and currency, and add or correct entries.

**Unofficial.** This is a community project, not made or endorsed by MyFlightbook LLC. Sister project: [flysto-mcp](https://github.com/k3it/flysto-mcp).

Status: v0.1, early. It is tested against a local mock written from MyFlightbook's [open-source server](https://github.com/ericberman/MyFlightbookWeb). The live site publishes the same sign-in endpoints, but signing in and using a real logbook have not been tested yet. Keep a backup of your logbook (MyFlightbook can download it as CSV) before letting any tool write to it.

## Tools

Read

| Tool | What it does |
| --- | --- |
| `myflightbook_list_flights` | Search flights by date, aircraft, airport, model, category/class, text, properties and features (night, approaches, tailwheel, signed and so on), with paging |
| `myflightbook_get_flight` | One entry with all fields, properties and signature state |
| `myflightbook_get_totals` | Totals computed by MyFlightbook, for the whole logbook or any of the same filters |
| `myflightbook_get_currency` | Passenger, instrument, flight review, medical, certificate and aircraft currency |
| `myflightbook_list_aircraft` | Your aircraft with IDs, models and notes |
| `myflightbook_find_models` | Search makes and models |
| `myflightbook_list_property_types` | The extra fields a flight can have, such as Block Out or Night Takeoffs |
| `myflightbook_list_visited_airports` | Airports with number of visits, first and last visit |
| `myflightbook_list_pending_flights` | Drafts that are not in the logbook yet |
| `myflightbook_check_flight` | MyFlightbook's own checks for mistakes in an entry |
| `myflightbook_download_flight_path` | Save a flight's recorded path as GPX |

Write (left out when `MYFLIGHTBOOK_READ_ONLY=1`)

| Tool | What it does |
| --- | --- |
| `myflightbook_add_flight` | Add a flight, or save it as a pending draft. `dry_run` checks it and shows flights already logged that day |
| `myflightbook_update_flight` | Change only the fields you name; returns the entry before and after |
| `myflightbook_delete_flight` | Delete an entry |
| `myflightbook_update_pending_flight`, `myflightbook_commit_pending_flight`, `myflightbook_delete_pending_flight` | Work through pending flights |
| `myflightbook_add_aircraft` | Add an aircraft or simulator to your account |

Sign-in: `myflightbook_sign_in`, `myflightbook_status`, `myflightbook_sign_out`.

Write tools carry MCP annotations (`destructiveHint` and so on), so clients like Claude ask before running them. A flight that an instructor signed can't be changed or deleted unless you explicitly allow it, because a change invalidates the signature.

## Setup

MyFlightbook has no personal API tokens. It uses OAuth, so you register a client once and then sign in from Claude. This server never sees your password.

### 1. Register an OAuth client

Sign in to MyFlightbook, open <https://myflightbook.com/logbook/mvc/oAuth>, choose **Add a client** and enter:

| Field | Value |
| --- | --- |
| Client ID | A name of your own that nobody else uses, for example `mcp-yourname` (45 characters at most) |
| Client Secret | Tick **Create as a public client, using PKCE** instead |
| Client Name | What the approval page will show, for example `Claude logbook` |
| Callback URL(s) | `https://127.0.0.1:8377/callback` |
| Requested Scopes | Retrieve your flying currency, flying totals, flights, aircraft and visited airports. To let Claude make changes, also Add/Modify flights and Add/Modify aircraft |

Enter the callback exactly as shown, with `https`. MyFlightbook refuses `http` ones.

### 2. Install

**Claude Desktop extension.** Download `myflightbook-mcp.mcpb` from the [latest release](https://github.com/k3it/myflightbook-mcp/releases/latest), double-click it, and enter your client ID.

**Claude Code plugin.**

```
/plugin marketplace add k3it/myflightbook-mcp
/plugin install myflightbook-logbook@myflightbook
```

**From source.**

```sh
git clone https://github.com/k3it/myflightbook-mcp.git
cd myflightbook-mcp
npm install
claude mcp add myflightbook -e MYFLIGHTBOOK_CLIENT_ID=mcp-yourname -- node "$PWD/dist/index.js"
```

Or in Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "myflightbook": {
      "command": "node",
      "args": ["/absolute/path/to/myflightbook-mcp/dist/index.js"],
      "env": { "MYFLIGHTBOOK_CLIENT_ID": "mcp-yourname" }
    }
  }
}
```

It has to run on the computer whose browser you sign in with.

### 3. Sign in

1. Ask Claude to "sign in to MyFlightbook". Your browser opens MyFlightbook's approval page.
2. Approve it. The browser then shows a page that can't load. That is expected: the address points at your own computer, where nothing answers `https`.
3. Copy the full address of that page and paste it into the same chat within 10 minutes. It holds a one-time code that is useless without a key kept inside this server.

The sign-in renews itself, so this is normally needed only once.

If MyFlightbook says the redirect URI is not registered, the callback registered for your client must be exactly `https://127.0.0.1:8377/callback`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `MYFLIGHTBOOK_CLIENT_ID` | (required) | Your OAuth client ID |
| `MYFLIGHTBOOK_CLIENT_SECRET` | none | Only for a client registered with a secret |
| `MYFLIGHTBOOK_READ_ONLY` | off | `1` hides all write tools and asks for read access only |
| `MYFLIGHTBOOK_REDIRECT_URI` | `https://127.0.0.1:8377/callback` | Must match the registered callback exactly |
| `MYFLIGHTBOOK_TOKEN_FILE` | `~/.myflightbook-mcp/token.json` | Where the sign-in is kept |
| `MYFLIGHTBOOK_NO_BROWSER` | off | `1` only prints the sign-in link |
| `MYFLIGHTBOOK_BASE_URL` | `https://myflightbook.com/logbook` | Override for testing |

## Example prompts

- "Am I current to take passengers at night? What about instruments?"
- "How many hours of tailwheel PIC do I have, and how many in the last 12 months?"
- "Log today's flight: N12345, KDEN to KASE and back, 2.4 total, all PIC and cross-country, 2 full-stop day landings."
- "Go through my pending flights, show me each one, and commit the ones I confirm."
- "Which flights from 2026 have night time but no night landings?"
- "Compare my FlySto logs from December with MyFlightbook and list flights I haven't logged." (with [flysto-mcp](https://github.com/k3it/flysto-mcp))

## Notes

- Times are decimal hours. Engine, flight and block times are UTC and need a time zone.
- `landings` is the total. The two full-stop counts are part of it, not added to it.
- Saving the same new flight twice does not create a duplicate: MyFlightbook returns the existing entry.
- If an aircraft has a default role in your account, MyFlightbook fills in PIC, SIC or CFI time on new flights.
- Uploading images and telemetry, and changing aircraft maintenance dates, are not supported.
- Currency is an aid. The pilot in command decides whether a flight is legal.

## Privacy policy

This server runs on your computer. It sends requests only to MyFlightbook (`myflightbook.com`), and the results go to the MCP client you use, such as Claude, whose own privacy policy applies. The author collects nothing.

The sign-in token is stored unencrypted in `~/.myflightbook-mcp/token.json`, readable only by your user account (on Windows, with your home folder's normal permissions). `myflightbook_sign_out` revokes it and deletes the file. You can also remove access in MyFlightbook under your account's authorized apps.

## Development

```sh
npm install
npm test                # builds, then runs the server against a local mock (made-up data only)
npm run build:bundles   # plugin/server/index.mjs and build/myflightbook-mcp.mcpb
```

MyFlightbook asks developers not to test against the live site. Contact them for access to a staging server and point `MYFLIGHTBOOK_BASE_URL` at it.

## License

MIT
