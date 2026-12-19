# Claude Dashboard

A local web page that shows what a Claude Code session and its sub-agents are doing: live status, a tool map, charts, task progress and an activity list.

No packages to install. It needs Node.js.

```
node server.js          # start it, or report the one already running
node server.js --find   # print the address of the running dashboard
node --test             # run the tests
```

Open the printed address. Add `?session=<session id>` to pin one session.

- It only reads Claude Code's logs in `~/.claude`, and listens on this computer only.
- It uses port 17474, or the next free one (47474 and up as a fallback). Set `DASHBOARD_PORT` to start somewhere else.
- **Shut down dashboard** stops it. **Restart dashboard** works for one minute afterwards (set `DASHBOARD_STANDBY_MS` to change how long).
- It relies on Claude Code's internal log format, so a Claude Code update could break parts of it.
