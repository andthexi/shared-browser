This repository runs a persistent Chromium instance. Its CLI owns service lifecycle only; browser pages are controlled through native Hermes browser tools.

Run `shared-browser --help` or `shared-browser help` for canonical operational guidance. Help is available offline and before the service starts. The built-in status reports service mode, component state, and CDP readiness without returning tabs, URLs, page text, or form values.

CDP discovery defaults to `http://127.0.0.1:9222` and remains bound to loopback. The supervisor publishes its PID record in a private runtime directory. Publication refuses existing entries rather than replacing them. PID records are removed only while the service still observes its original record and directory identity. This contract is for cooperating service instances and processes using a trusted private, validated directory; it does not protect against uncooperative processes running as the same UID or privileged actors racing after validation. Unlink is not claimed to be conditional and atomic with the inode check.

`shared-browser start` controls the existing user unit `shared-browser.service`; it never installs or enables it. Managed Chromium receives an explicitly unavailable session D-Bus address to prevent host-bus autolaunch; desktop portal dialogs, Secret integration, and GlobalShortcuts may be unavailable. The supervisor and native-local Chromium keep the normal session bus. Run `npm run install:service` explicitly to render/install the unit after building. `shared-browser stop` stops the managed unit without enabling automatic restart. `start --local` instead launches native headed Chromium and skips Xvfb/VNC; stop before switching modes.

## Optional KasmVNC display deployment

`deploy/kasm/` contains reusable per-user systemd templates and a display supervisor. This is an explicit Ubuntu Resolute amd64 example, not an installer. Templates intentionally use placeholders; render/copy them for the operator's own absolute paths. This deployment does not install OS packages, edit the active browser profile, or configure Tailscale. Keep `runtime/` private and untracked; it contains the live profile, control socket, PID file, and logs.

The display supervisor requires Python 3, `xauth`, `xdpyinfo`, `dbus-run-session`, and `xfwm4` at the `/usr/bin` paths shown in the template. It checks for the extracted package's `usr/bin/Xkasmvnc` and `usr/share/kasmvnc/www`. It creates a per-user display cookie in a private runtime directory, runs X with `-nolisten tcp`, Kasm web service on loopback, and never enables idle shutdown. On unexpected child exit it exits nonzero for systemd restart; on orderly stop it terminates its owned children and systemd also applies `KillMode=control-group`.

### Acquire and extract KasmVNC (Ubuntu Resolute amd64)

Obtain the official KasmVNC 1.5.2 package from the [upstream release](https://github.com/kasmtech/KasmVNC/releases/tag/v1.5.2). Its asset is `kasmvncserver_ubuntu_resolute_1.5.2_amd64.deb` with SHA-256 `caaae8b563570cabed436914187b961f7b563f9e4473e3bb3b09d99e0fd3348d`. Verify before extraction:

```sh
sha256sum kasmvncserver_ubuntu_resolute_1.5.2_amd64.deb
```

Install nothing system-wide for this private extracted-package approach. Extract as your user to a private stable location; set `KASMVNC_PACKAGE_ROOT` to the extraction root containing `usr/bin/Xkasmvnc`:

```sh
install -d -m 700 "$HOME/.local/share/kasmvnc-package"
dpkg-deb -x ./kasmvncserver_ubuntu_resolute_1.5.2_amd64.deb "$HOME/.local/share/kasmvnc-package"
```

The machine must already provide the runtime prerequisites above and a user systemd manager. Use a package matching the host OS release and architecture; the pinned checksum applies only to the named Ubuntu Resolute amd64 asset.

### Render and enable per-user units

Build the repository first. Choose absolute paths without spaces for the package root, supervisor checkout, Kasm runtime root, shared-browser checkout/runtime, Playwright browser cache, and private temporary directory. Create the Kasm runtime directory before starting the unit because systemd enters it as `WorkingDirectory`:

```sh
npm run build
install -d -m 700 "$HOME/.local/share/shared-browser-kasm"
```

Copy `deploy/kasm/shared-browser-kasm.service.in` to `~/.config/systemd/user/shared-browser-kasm.service` and replace `@KASMVNC_PACKAGE_ROOT@`, `@KASMVNC_RUNTIME_ROOT@`, and `@KASMVNC_SUPERVISOR@` with the package extraction root, Kasm runtime directory, and absolute path to this checkout's `deploy/kasm/run-display.py`. Keep the remaining display values as desired, checking for display and port conflicts first.

Copy `deploy/kasm/shared-browser.service.d-override.conf.in` to `~/.config/systemd/user/shared-browser.service.d/override.conf` and replace `@KASMVNC_RUNTIME_ROOT@`, `@SHARED_BROWSER_RUNTIME_ROOT@`, `@PLAYWRIGHT_BROWSERS_PATH@`, and `@PRIVATE_TMPDIR@` with the matching absolute paths. The override deliberately keeps the repository's existing `ExecStart` unchanged; its dependency binds the managed Chromium unit to the display unit. Preserve `Restart=on-failure` and `KillMode=control-group` from the base unit. Review both rendered files and run `systemd-analyze --user verify shared-browser-kasm.service shared-browser.service` where supported before enabling. This resolves the installed browser unit and its drop-in through the user's unit search path; it does not alter unit state.

Before enabling or starting `shared-browser-kasm.service`, the administrator must configure and verify an effective host-firewall rule that blocks inbound UDP destination port 8444 from untrusted/non-loopback ingress. Use the existing persistent firewall manager; this repository does not enable or change UFW, other host firewall rules, or network security groups. See [Network and rollback boundary](#network-and-rollback-boundary) for the pinned KasmVNC listener checks and an illustrative temporary rule.

Start in dependency order, then use the existing CLI:

```sh
systemctl --user daemon-reload
systemctl --user enable --now shared-browser-kasm.service
shared-browser start
shared-browser status
```

Stop the browser first; stopping the display unit also stops the bound browser service:

```sh
shared-browser stop
systemctl --user disable --now shared-browser-kasm.service
```

A normal stop preserves the Chromium profile between runs. Do not delete `runtime/chromium-profile` to troubleshoot; it holds shared account state.

### Network and rollback boundary

KasmVNC 1.5.2's configured web TCP endpoint is loopback-only on port 8444, but the pinned [KasmVNC 1.5.2 UDP listener source](https://raw.githubusercontent.com/kasmtech/KasmVNC/v1.5.2/common/network/webudp/WuNetwork.cpp) binds to `INADDR_ANY`: host TCP loopback does not make UDP port 8444 loopback-only. Treat blocking inbound UDP 8444 from untrusted/non-loopback ingress as a mandatory administrator firewall prerequisite before enabling or starting the display unit. Do not assume the wildcard listener is reachable externally: a wildcard bind alone does not establish firewall or upstream network reachability.

After starting, verify both listeners on the host with `sudo ss -lntup '( sport = :8444 )'`. Confirm TCP is bound only to `127.0.0.1:8444` (and/or `[::1]:8444` if IPv6 is configured), and inspect the UDP result: a wildcard address such as `0.0.0.0:8444` means the required firewall block must remain in force. Check the effective firewall policy/rules using the host's normal firewall manager and confirm inbound UDP destination port 8444 is blocked from every untrusted/non-loopback ingress path; verify persistence according to that manager. Do not enable UFW or change global firewall policy just for this example. For an illustrative temporary IPv4 iptables block only, an administrator can use `sudo iptables -I INPUT ! -i lo -p udp --dport 8444 -j DROP`; this is not persistent, does not cover IPv6, and must be replaced with the operator's normal persistent firewall configuration or an equivalent network control before relying on it. Recheck the actual listeners and effective rules after firewall changes.

KasmVNC here has `-DisableBasicAuth=1` and `-SecurityTypes None`; it is not an authenticated public endpoint. Keep it private behind an administrator-controlled, authenticated and access-controlled tailnet/proxy path. CDP remains loopback-only on 9222. This repository does not change any Tailscale Serve/Funnel/routes/firewall configuration; only the system administrator should do so. In the current deployment, tailnet port 1001 is the administrator-managed route for the Kasm web endpoint; no alternate port 1002 route is part of these templates.

To roll back, stop the browser before disabling the Kasm display service, remove only the Kasm drop-in and display unit you added, then daemon-reload. If restoring the prior native VNC service, the administrator must also restore its tailnet route to the old raw VNC listener on port 5900 before expecting remote access; removing the Kasm units alone does not repair that route. Confirm any restored raw VNC endpoint remains protected by the intended network controls.

## Offline Chromium preloading preference

`node scripts/configure-preloading.mjs --profile-dir /absolute/path/to/profile` sets only `Default/Preferences` → `net.network_prediction_options: 2`. It operates offline, does not atomically exclude an uncooperative simultaneous Chromium launch; close the race by keeping the profile offline while configuring it. Existing JSON keys and file mode are retained; the write uses a same-directory atomic replacement and rejects symlinked paths. It can create a new profile directory with private permissions. The command prints only the profile path and whether it changed the setting, never preference contents. This preference disables Chromium's network preloading; it does not disable other site-initiated network fetches.

### Build and test

```sh
npm run build
npm test
```

The live CDP service and VNC are intentionally not started by the offline profile configuration command.

The reusable Hermes skill lives in the separate shared configuration repository; it points back to CLI help and native Hermes browser tools.
