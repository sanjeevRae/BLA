# BLA mobile delivery plan

## 1.1.0 pilot

Follow the [VPS and mobile handoff](1.1.0-rollout.md). Use Node 24 LTS and a clean install with the mobile lockfile. The Expo build toolchain uses a patched plist version through an npm override. Check iOS prebuild and the Expo Go kit whenever changing this dependency.

The phone retries a failed initial connection up to three times. A draft survives a brief internet interruption in the same open booking screen. Resume draft checks the current account, then updates the fee on single orders. Never assume a closed app retains a draft. The warehouse camera now looks up a valid parcel directly. An operator must still confirm each receipt. In-app unread counts pause while hidden and back off on failures.

## Goal

Ship one Android and iOS app. A person signs in with their existing BLA account and lands on the dashboard chosen by the server. Success means a rider can verify the right parcel before accepting custody, a warehouse operator can inspect a parcel before receiving it, and a shop can book and track it. Every step must work with existing labels and the current Supabase schema, on the existing BLA service and cron budgets.

## Workspaces and acceptance journeys

| Account | Home | Check before release |
| --- | --- | --- |
| Pickup and delivery rider | /rider | Open an assigned batch, match labels, confirm collection or handout, report an attempt, deliver with OTP and reconcile COD. Check shortages and reassignment. |
| Linehaul driver | /transport-driver | Open the assigned manifest, depart, record a checkpoint and delay, arrive, confirm location sharing stops. |
| Vendor | /vendor | Create an order as booking staff, follow its status, open invoices and settlements. Accounts staff must be denied creation. Try a different organisation's record. |
| Warehouse staff | /staff | Preview a label, receive, inspect, store, load and receive a manifest. Check duplicate and misrouted scans. |
| Warehouse admin | /warehouse | Switch assigned warehouses, assign a batch and reconcile transfers. Reject a warehouse outside membership. |
| Customer | /customer | View own parcels, tickets and billing. Test an unlinked account. |
| Support | /support | Find a ticket, reply and escalate a delivery exception within grants. |
| Finance | /finance | Check invoices, verify remittances and confirm approvals require the correct actor. |
| Admin and super admin | /admin and /super-admin | Check MFA, approvals, users, operational reports and restricted settings. |

## Delivery sequence

1. **Shared access.** Use Expo and React Native in apps/mobile with a dedicated lockfile. Keep mobile builds outside the VPS Docker context. Start at /go in an isolated WebView on the fixed BLA HTTPS origin. Reuse server sign-in, password change, MFA, session expiry, logout and page guards. The native layer receives a filtered navigation model without credentials. Multi-role accounts can switch only to workspaces assigned by BLA. Access checks remain in the server layouts and services.
2. **Field work.** Add native tabs, role switching, foreground privacy and recovery from a lost connection. Connect the phone camera to receiving, transfer loading and arrival, rider handout and collection, and returns to stock. Validate format, check digit, origin and form context. Require a separate confirmation for writes. Preserve manual entry, recipient OTP, proof, COD and audit checks. Exercise stale forms and duplicate scans.
3. **Verification.** Run service, integration, permission and UI tests with disposable PostgreSQL. Check the bridge with phone-sized browser sessions, type-check both projects, audit the app dependencies, export both native bundles and attempt a local Android build. Keep credentials, signing material, customer data and environment files out of the app and Git. Verify Expo Go against the installed SDK on an iPhone. Test camera denial, re-login, lock screen, phone links, GPS, proof uploads, keyboard and Android back on real hardware.
4. **Pilot.** Deploy the matching web changes through the normal BLA release. Check local and public health and test a controlled shipment with authorised test users. Distribute an internal APK and use Apple-signed development or TestFlight distribution when credentials are available. Compare request times, database pool waits, memory, GPS cadence and failed uploads with a web-only baseline before wider rollout. Revert the app build or web release independently on failure. No new database service, migration or worker is planned.
5. **Later capabilities.** Measure demand for fully native screens, offline work, background location and notifications. Offline mutations need durable per-action deduplication, explicit conflicts and reconciliation after uncertain results. Keep the first release online, use existing foreground GPS and avoid automatic write retries. Background tracking needs explicit consent, work-scoped stop conditions, permission and battery tests. Push needs a revocable device registration design and a private payload policy.

## Release criteria

Block rollout for any cross-account data, duplicate delivery or charge, lost manual workflow, exposed secret, or unexpected permission request. Check that scanning alone never moves a package. Sign out, change users and try returning to a previously open screen. Exercise slow Singapore connections and simultaneous warehouse and rider actions. Record evidence for each platform separately. A JavaScript export checks packaging only. Physical-device acceptance and signed distribution are separate milestones.

## Running the pilot

Use Node 24. From the repository root run the following commands.

```sh
cd apps/mobile
npm ci
npm run typecheck
npm audit
npx expo install --check
npm run export
npm start -- --go
```

For an iPhone without a Mac, use a trusted development computer on the same network and scan the terminal QR with the iPhone camera. Expo Go must support SDK 58. Expo Go uses its own permissions and native settings. Only a standalone build can validate the release permission prompts and privacy settings.

The app opens the live BLA HTTPS site. Use designated accounts and controlled test shipments only. Deploy the matching Next.js changes before testing the tabs, Android location handshake and scanning. Mobile builds require no Supabase key, BLA password or production environment file. Keep secrets outside the build context. Choose the organisation's Expo account, confirm ownership of the application ID and review the upload archive before starting a hosted build. Run from a clean checkout inside apps/mobile.

```sh
npx eas-cli login
npx eas-cli init
npx eas-cli build --platform android --profile preview
npx eas-cli build --platform ios --profile production
```

The Android preview is an APK. The production Android profile creates an AAB. Keep signing credentials in the organisation's custody. Apple distribution requires membership and provisioning. TestFlight also requires App Store Connect submission. Review store privacy declarations and app functionality requirements before submission.

## Verification record

- Disposable local PostgreSQL, with the local Prisma JS adapter. All 1,420 tests passed before the last login and pickup checklist changes. All 176 component tests passed after those changes.
- Production-mode Chromium at 390 × 844 with a simulated native bridge. Eight roles reached their own homes, received scoped menus, queried their identity and signed out. Rider access to the vendor dashboard redirected. Admin and super admin reached mandatory MFA with identity access denied pending verification. A dual-role account switched from finance to support and signed out. The staff scan event populated the receiving field. With JavaScript disabled, login posted with an empty query string. Recheck the driver dashboard for intermittent horizontal overflow on narrow phones.
- [Test downloads and checksums for f281ba8](https://github.com/sanjeevRae/BLA/tree/e205fd22674aa40e035e174aeaec026f63fa436f) include the ARM64 Android APK and iPhone Expo Go kit. From `apps/mobile`, run `Start-BLA.cmd` on Windows or `sh start-bla.sh` on Linux with Node.js 24 LTS. Leave the terminal open while using Expo Go.
- The Android build compiled React Native 0.88.2 from source after the prebuilt library download failed. The test-signed APK passed signature, alignment, manifest and embedded bundle checks. The Expo Go kit passed a clean install, TypeScript checks and local delivery of the iOS bundle and assets. No signed iOS build was attempted on Linux.
- Outstanding checks include multi-role switching on device, MFA completion, network interruptions during writes, hardware permissions, actual GPS accuracy and stop conditions, proof uploads, downloads, printing, low-memory recovery, background privacy and latency under concurrent use. Keep release blocked pending device and signed-build evidence.

## Mobile UI and reliability update

1. Build the five reference home screens on the existing scoped data models. Keep the operational forms available below them. Use local assets, permission-filtered tabs, and no prefetch for quick links. Test at 320 and 390 CSS pixels.
2. Handle loss of connectivity. Keep the current screen in memory, prevent repeating a write and describe when a result is unknown. Never store recipient data, proof photos, session tokens or OTPs in an offline queue. Re-enter via a fresh GET after an explicit reload. Preserve GPS controls and the existing tracking engine.
3. Verify slow startup recovery, login, QR handoff, link destinations, permission checks, responsive layouts, offline transitions, and both JS bundles. Check security advisories and run regression suites with a disposable database.
4. Release gates remain a real Android and iOS installation, native camera and location, lock/resume, signed distribution, and an authorised pilot on the target VPS. Durable offline delivery confirmation, payments and photo syncing require a separate server idempotency and reconciliation design.

### Results from the mobile redesign

- The shared app now has themed home screens for rider, driver, warehouse staff, vendor and customer. Other workspaces keep their existing dashboards. The native app uses its own tabs and scanner. Narrow browsers use a link bar. Both use the server menu. Each main dashboard uses a single local stock photograph (14–50 KB). Quick links disable speculative prefetch. Driver overview and action forms reuse the same authorized trip and manifest reads within a server render.
- Offline support is limited to the loaded session. A browser offline signal pauses ordinary dashboard buttons, links and submissions. The current screen remains visible, the GPS controls stay accessible and the banner requires a reload after reconnection. Reloading discards edits. No offline order or payment queue exists. A weak connection can fail without an offline event. Check the server record after an uncertain submission. A cold launch needs a connection. The native shell times out a stalled initial load after 30 seconds.
- Two complementary test runs passed against disposable local PostgreSQL with the JS adapter. The 26-file run covered 214 checks including the component suite, bookings, bulk bookings and the line-haul model. The 43-file run covered 454 unit and integration checks including role permissions, customer/vendor, rider/driver, tracking, warehouse and transfer workflows. The web production build, mobile type check, iOS and Android bundle exports, and production dependency audits passed. The Next build still warns about the middleware convention, cache headers and file tracing.
- Mobile web verification used Chromium with synthetic data. The five homes fit 320 and 390 CSS pixels. Browser tests opened batch details, reports, booking creation, receiving and public tracking. Offline then online left the rider page in place without a write until explicit reload. Simulated scanner events selected one matching assignment, rejected a repeated and out-of-batch scan, and populated the staff lookup field. This covers the web side of the bridge. Verify the native camera, permission prompts, GPS, AppState, network transitions, back button, uploads and sign-out on physical devices before releasing.

## Mobile appearance and motion

The five main dashboards use the light reference palette with charcoal actions, mint progress indicators and white cards. Each home loads one locally hosted WebP file on small screens. The rest of the dashboard remains available below the summary. Delivery and loading progress use server counts, with no percentage when there is no total.

The BLA mark in public/mobile/bla.svg was traced from the supplied logo. The app icon and separate transparent wings and letters use the same paths. React Native Animated runs the 1.22 second introduction while the web view loads. A single flag in AsyncStorage records the first launch. Clearing app data can reset it. Reduced motion skips the introduction. The system launch screen and ordinary startup, reconnect and camera indicators are independent of the intro. A native rebuild is required for the new dependency, icon and intro. Deploy the matching web build for the dashboards.

On a lost response, the booking, pickup and delivery forms warn that the result is uncertain and never retry automatically. Check the affected record before resubmitting. Before release test a fresh install, a second cold launch, reduced motion, interrupted submissions and camera startup on both mobile platforms.

### Photograph credits

The photographs are stock illustrations of logistics and are not evidence of a particular shipment, vehicle or facility. Files are resized and converted to WebP for local use. Sources are listed with the original IDs and the copies used for this build.

- Courier — Tima Miroshnichenko, [Pexels 6169060](https://www.pexels.com/photo/6169060/), [source copy](https://github.com/Enyiafreedom/logistics-for-me/blob/main/assets/img/pexels-tima-miroshnichenko-6169060.jpg)
- Truck — Kendall Henderson, [Unsplash Pj6TgpS_Vt4](https://unsplash.com/photos/Pj6TgpS_Vt4), [source copy](https://github.com/Alex-Kovshov/logistic/blob/main/assets/images/benefits/kendall-henderson-Pj6TgpS_Vt4-unsplash1.jpg)
- Stock — Tiger Lily, [Pexels 4481327](https://www.pexels.com/photo/4481327/), [source copy](https://github.com/itsraihaan/Walmart-Warehouse/blob/main/src/main/webapp/pexels-tiger-lily-4481327.jpg)
- Warehouse — Tiger Lily, [Pexels 4483610](https://www.pexels.com/photo/4483610/), [source copy](https://github.com/itsraihaan/Walmart-Warehouse/blob/main/src/main/webapp/pexels-tiger-lily-4483610.jpg)

See the [Pexels license](https://www.pexels.com/license/) and [Unsplash license](https://unsplash.com/license).
