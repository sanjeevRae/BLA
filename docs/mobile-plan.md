# BLA mobile delivery plan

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
- Production-mode Chromium at 390 × 844 with a simulated native bridge. Eight roles reached their own homes, received scoped menus, queried their identity and signed out. Rider access to the vendor dashboard redirected. Admin and super admin reached mandatory MFA with identity access denied pending verification. A dual-role account switched from finance to support and signed out. The staff scan event populated the receiving field. With JavaScript disabled, login posted with an empty query string. The subsequent 320 and 390 CSS pixel runs did not reproduce the earlier driver overflow.
- Android and iOS JavaScript exports succeeded. Mobile npm audit reported zero known vulnerabilities. Both native projects generated locally. The Android release build stopped at HTTP 403 downloading react-android 0.88.2 from repo.reactnative.dev. No signed iOS build was attempted on Linux.
- Outstanding checks include multi-role switching on device, MFA completion, network interruptions during writes, hardware permissions, actual GPS accuracy and stop conditions, proof uploads, downloads, printing, low-memory recovery, background privacy and latency under concurrent use. Keep release blocked pending device and signed-build evidence.

## Mobile UI and reliability update

1. Build the five reference home screens on the existing scoped data models. Keep the operational forms available below them. Use local assets, permission-filtered tabs, and no prefetch for quick links. Test at 320 and 390 CSS pixels.
2. Handle loss of connectivity. Keep the current screen in memory, prevent repeating a write and describe when a result is unknown. Never store recipient data, proof photos, session tokens or OTPs in an offline queue. Re-enter via a fresh GET after an explicit reload. Preserve GPS controls and the existing tracking engine.
3. Verify slow startup recovery, login, QR handoff, link destinations, permission checks, responsive layouts, offline transitions, and both JS bundles. Check security advisories and run regression suites with a disposable database.
4. Release gates remain a real Android and iOS installation, native camera and location, lock/resume, signed distribution, and an authorised pilot on the target VPS. Durable offline delivery confirmation, payments and photo syncing require a separate server idempotency and reconciliation design.

### Results from the mobile redesign

- The shared app now has themed home screens for rider, driver, warehouse staff, vendor and customer. Other workspaces keep their existing dashboards. The native app uses its own tabs and scanner. Narrow browsers use a link bar. Both use the server menu. The five mobile dashboards use the same navy and blue palette, with one local WebP photo per home screen (18,706–39,770 bytes). The images and winged BLA mark are generated assets. They do not represent actual staff, vehicles or facilities. Quick links disable speculative prefetch. Driver overview and action forms reuse the same authorized trip and manifest reads within a server render.
- Offline support is limited to the loaded session. A browser offline signal pauses ordinary dashboard buttons, links and submissions. The current screen remains visible, the GPS controls stay accessible and the banner requires a reload after reconnection. Reloading discards edits. No offline order or payment queue exists. A weak connection can fail without an offline event. Check the server record after an uncertain submission. A cold launch needs a connection. The native shell times out a stalled initial load after 30 seconds.
- Two complementary test runs passed against disposable local PostgreSQL with the JS adapter. The 26-file run covered 214 checks including the component suite, bookings, bulk bookings and the line-haul model. The 43-file run covered 454 unit and integration checks including role permissions, customer/vendor, rider/driver, tracking, warehouse and transfer workflows. The web production build, mobile type check, iOS and Android bundle exports, and production dependency audits passed. The Next build still warns about the middleware convention, cache headers and file tracing.
- Mobile web verification used Chromium with synthetic data. The five homes fit 320 and 390 CSS pixels. Browser tests opened batch details, reports, booking creation, receiving and public tracking. Offline then online left the rider page in place without a write until explicit reload. Simulated scanner events selected one matching assignment, rejected a repeated and out-of-batch scan, and populated the staff lookup field. This covers the web side of the bridge. Verify the native camera, permission prompts, GPS, AppState, network transitions, back button, uploads and sign-out on physical devices before releasing.

## Flat mobile interface

The shared mobile style uses white surfaces, a single blue action colour, section dividers and touch targets of at least 44 CSS pixels for primary actions. The current app is light-only. The five main workspaces load their own photo from the existing BLA origin. Dashboard content reuses scoped service responses. The customer Active and Delivered buttons switch between the recent records supplied by the server. The full list remains below. Login masks the password on initial render and again on submit.

Before releasing, verify sign-in and password visibility, photo framing, the tabs and full menus, long organisation names, the screen reader order, larger system fonts, offline recovery and field permissions on signed builds. Do not count simulated scanner events as physical camera tests. App branding changes require a new native build. The updated web screens require the matching BLA server release.
