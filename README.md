This repository runs a persistent Chromium instance. Its CLI owns service lifecycle only; browser pages are controlled through native Hermes browser tools.

Run `shared-browser --help` or `shared-browser help` for canonical operational guidance. Help is available offline and before the service starts. The built-in status reports service mode, component state, and CDP readiness without returning tabs, URLs, page text, or form values.

CDP discovery defaults to `http://127.0.0.1:9222` and remains bound to loopback. The supervisor publishes its PID record in a private runtime directory. Publication refuses existing entries rather than replacing them. PID records are removed only while the service still observes its original record and directory identity. This contract is for cooperating service instances and processes using a trusted private, validated directory; a detected replacement is preserved. It does not protect against uncooperative processes running as the same UID or privileged actors racing after validation. Unlink is not claimed to be conditional and atomic with the inode check.

`shared-browser start` controls the existing user unit `shared-browser.service`; it never installs or enables it. Managed Chromium receives an explicitly unavailable session D-Bus address to prevent host-bus autolaunch; desktop portal dialogs, Secret integration, and GlobalShortcuts may be unavailable. The supervisor and native-local Chromium keep the normal session bus. Run `npm run install:service` explicitly to render/install the unit after building. `shared-browser stop` stops the managed unit without enabling automatic restart. `start --local` instead launches native headed Chromium and skips Xvfb/VNC; stop before switching modes.

Dependencies and runtime setup are owned by the project environment. See `package.json` for build and test commands.

The reusable Hermes skill lives in the separate shared configuration repository; it points back to CLI help and native Hermes browser tools.
