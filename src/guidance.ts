export const guidance = `Shared Browser CDP service

Commands
  shared-browser --help
  shared-browser help
  shared-browser start [--local]
  shared-browser stop
  shared-browser status
  shared-browser logs [--tail N] [--follow]

The CLI only controls service lifecycle and operational logs. Remove all browser tabs
or page actions from this CLI; agent browser work uses Hermes native browser tools.

Connection and readiness
  CDP discovery defaults to http://127.0.0.1:9222 (BROWSER_CDP_PORT defaults to 9222).
  The endpoint is loopback-only. VNC is also localhost-only. Managed Chromium receives an explicitly unavailable session D-Bus address to prevent host-bus autolaunch; desktop portal dialogs, Secret integration, and GlobalShortcuts may be unavailable. The supervisor and native-local Chromium keep the normal session bus. Tailscale/VNC forwarding,
  if required, is configured and operated separately; this service does not configure it.
  status reports service state, mode, component state, CDP readiness, and the stable
  cdpUrl HTTP discovery root (for example http://127.0.0.1:9222). The browser WebSocket
  URL is discovered from that endpoint and may change after restart. Status does not
  expose tabs, page URLs, page text, form values, cookies, or profile contents.
  The default Hermes plugin configuration also sets 'browser.cdp_url' to 'http://127.0.0.1:9222' and 'browser.cloud_provider' to 'local'; these defaults correspond to this service's CDP default and local browser provider. An explicit Hermes profile value, including an explicit null or falsy value, takes precedence over plugin defaults. Configure those profile overrides intentionally; the service does not bootstrap itself from plugin configuration.

  Starts are idempotent for the current mode; stop before switching modes. Native headed
  mode skips Xvfb and VNC.

  The supervisor performs private supervisor-identity checks. A PID record is published only in a private runtime
  directory and publication refuses collisions. Cleanup preserves a detected record or
  directory replacement. This contract assumes cooperating instances and a trusted,
  validated private directory; uncooperative same-UID processes and privileged actors
  racing after validation are outside its guarantee. Unlink is not claimed to be atomic
  conditional on the checked inode.

  Build the checkout with npm run build, then explicitly install/enable the managed user unit with npm run install:service. Installation enables the unit but does not start it. Start it separately with shared-browser start (or npm start); use shared-browser start --local for native desktop mode. The installer does not build the checkout or automatically start the service.
  Help works offline and does not load .env or probe, start, or modify the service.

Hermes browser use
  Use native browser_exec with a unique named profile/task session. A named session
  receives best-effort own-tab setup; it is not an isolated browser, account, or context.
  Browser control is shared raw CDP with full control. There are no enforced origin,
  tab-ownership, page-content, or form-submit guards. Choose an appropriate tab, and
  explicitly take over an existing tab only after verifying it is the intended page.
  After a service/browser restart, recheck the restored page identity before acting.
  Shared logins and account changes affect every profile. Manual VNC activity does not
  pause agents; coordinate concurrent use with the operator. Close disposable research
  tabs when finished; retain unfinished forms and tabs explicitly saved for follow-up.
  If an operation fails, stop and inspect current state; do not switch browsers or
  replay a failed mutation automatically.

Consent and actions
  Cookie consent means only an unmistakable accept-all-cookie choice. It does not cover
  applicant data terms, legal terms, account/login consent, or other permissions. No
  automatic page actions run in this service. Follow the governing task permission for
  every consequential action. Do not submit job applications or send external
  communications: the job-search workflow reserves final actions for Kevin.

Sensitive data
  Do not inspect, export, or copy browser profiles, cookies, credentials, or secrets.
  Operational logs are for service diagnostics, not page content or form data.
`;
