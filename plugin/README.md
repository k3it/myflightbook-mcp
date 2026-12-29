# MyFlightbook Logbook (unofficial)

A community plugin for [MyFlightbook](https://myflightbook.com). It is not made or endorsed by MyFlightbook LLC.

It lets Claude search your pilot logbook, read totals and currency, and add or correct flights. You need a MyFlightbook account and an OAuth client ID, which you [register once](https://github.com/k3it/myflightbook-mcp#setup). Then ask Claude to "sign in to MyFlightbook".

**Data sent:** requests go to `myflightbook.com`. Results go to Claude. The author collects nothing. See the [privacy policy](https://github.com/k3it/myflightbook-mcp#privacy-policy) and [full documentation](https://github.com/k3it/myflightbook-mcp#readme).

`server/index.mjs` is generated from [src/](https://github.com/k3it/myflightbook-mcp/tree/main/src) with `npm run build:bundles`.
