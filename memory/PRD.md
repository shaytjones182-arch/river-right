# RiverRunner — Product Requirements (MVP)

## Vision
A river-focused GPS app for both whitewater and calmer river trips, surfacing live USGS flow data and curated river guide info for the United States.

## Audience
Kayakers, rafters, canoeists, and casual paddlers in the U.S.

## MVP Scope (built)
- **Live GPS tracking**: OSM map (Leaflet via WebView/iframe) with route trail, current speed (mph), distance (mi), elapsed time, max speed. Uses `expo-location` foreground permission.
- **USGS flow data**:
  - Nearby gauges by current location + radius (default 50 mi)
  - Browse by U.S. state (19 paddler-relevant states)
  - Filter/search by river name or site ID
  - Per-site detail with CFS, gauge height (ft), status badge (Low / Runnable / High / Flood) and mini map
- **River guidebook**: 8 curated rivers (whitewater + mixed + calm) with class rating, hazards, put-in / take-out coordinates, and live flow data joined from USGS.
- **Bottom-tab navigation**: Home, Track, Gauges, Rivers, plus pushable detail screens (`/river/[id]`, `/gauge/[id]`).

## Tech
- **Frontend**: Expo SDK 54, expo-router, react-native-webview, expo-location, Leaflet + OpenStreetMap.
- **Backend**: FastAPI proxy to `waterservices.usgs.gov/nwis/iv/` (no API key needed).
- **Storage**: None for MVP (no auth, no trip history).

## Out of scope (future)
- Trip logging / history persistence
- Offline maps and offline gauge cache
- International (non-USGS) flow sources
- Authentication
- Per-river runnable CFS ranges (current status uses heuristic global buckets)

## Smart enhancement opportunity
Add a "Trip Sharing" feature — generate a shareable link/QR of a completed GPS track + the day's river flow snapshot. Drives organic growth via paddling communities (Facebook groups, AW boater forums) and creates a content loop back into the app.

## Update — June 2026 (build 8)
- Fixed "Redeem special offer code" doing nothing in TestFlight: root cause was `Linking.canOpenURL("itms-apps://...")` always returning false on iOS because `itms-apps` was not declared in `LSApplicationQueriesSchemes`. Fix: removed the canOpenURL gate in `src/iap/storekit.ts` (openURL directly, with `https://apps.apple.com/redeem` universal-link fallback) and added `LSApplicationQueriesSchemes: ["itms-apps"]` to `app.json` ios.infoPlist.
- Bumped versions per standing rules: 1.0.7 / iOS build 8 / Android versionCode 8.

## Update — June 2026 (build 9): offer-code transactions never delivered into app
- Root cause: NO `purchaseUpdatedListener` was ever registered (comments claimed initStoreKit installed one, but it didn't). Offer-code redemptions completed at Apple but the app had no callback receiving the transaction. Paid purchases only worked because purchaseRun() polls getAvailablePurchases() afterwards.
- Fix in `src/iap/storekit.ts`:
  - `armTransactionListeners()`: registers `purchaseUpdatedListener` + `purchaseErrorListener` BEFORE `initConnection()` so queued transactions are delivered on connect. Every event traced; unlock + finishTransaction each wrapped in try/catch that traces errors.
  - `armForegroundResync()`: on AppState "active", calls restoreRuns() and unlocks all Apple-owned rivers (safety net when returning from App Store).
  - Trace log now persisted to AsyncStorage (`@riverright:storekit_trace_v1`); Diagnostics alert shows previous-session tail + current session.
  - restoreRuns() now traces getAvailablePurchases results/failures instead of silent console.warn.
- Versions bumped: 1.0.8 / iOS build 9 / Android versionCode 9.

## Update — June 2026 (build 10): StoreKit native calls were deadlocking
- Evidence from user's build-9 trace: "resyncing owned products" lines appeared but the result lines (`getAvailablePurchases: N items`, `fetchProducts: returned`) NEVER did — the native expo-iap promises were hanging, not returning empty.
- Root cause: iOS StoreKit ops via expo-iap must not run concurrently (hyochan/expo-iap#130). App fired them concurrently (startup init + _layout restore + AppState resync on every foreground), locking the queue so no promise ever resolved.
- Fix in `src/iap/storekit.ts`:
  - `iapCall(label, fn, timeoutMs)`: serializes ALL native calls (initConnection, fetchProducts, getAvailablePurchases, requestPurchase, finishTransaction) through a single promise chain; each call has a hard timeout (15s default, 120s for requestPurchase) that traces "TIMEOUT — native call never resolved" instead of silent hang.
  - Foreground resync now single-flight (`_resyncInflight` guard) — skips + traces if previous resync still pending.
- Versions bumped: 1.0.9 / iOS build 10 / Android versionCode 10.

## Update — June 2026 (build 11): startup zombie-transaction drain
- User's build-9 trace confirmed native calls hanging (fetchProducts never returned even solo at launch); Apple's "already purchased but hasn't been downloaded" suggests a stuck unfinished transaction from a prior session.
- Added `drainZombieTransactions()` in storekit.ts: runs right after initConnection — `getAvailablePurchases({ onlyIncludeActiveItemsIOS: false, alsoPublishToEventListenerIOS: true })` to fetch ALL (incl. unfinished/inactive) transactions, unlocks mapped rivers, finishes every transaction. All through the serialized+timeout queue with full tracing (`drain:` prefixed lines).
- NOTE: user has only field-tested build 9. Build 10 (queue serialization + timeouts) and build 11 (drain) are both untested on device — build 11 contains everything.
- Versions bumped: 1.0.10 / iOS build 11 / Android versionCode 11.

## Update — June 2026 (build 12): passive drain + AppStore.sync kick
- Build-11 trace was definitive: calls now run SERIALIZED and ALONE, yet every StoreKit query (getAvailablePurchases, fetchProducts) still times out at 15s while initConnection resolves instantly, and purchaseUpdated has NEVER fired in any session. => Not a JS concurrency issue; the device's StoreKit daemon appears wedged (purchases worked on this same iPad in earlier builds).
- Changes in storekit.ts:
  - Removed active drainZombieTransactions (was burning 15s in the same jammed pipe). Replaced with passive probe: after initConnection, logs "drain: passive — listening..." then after 3s logs how many purchaseUpdated events iOS pushed (`_purchaseEventCount` counter in listener). Answers Claude's key diagnostic: does purchaseUpdated fire at all post-init.
  - New `restoreRunsWithSync()`: calls ExpoIap.syncIOS() (Apple AppStore.sync(), 30s timeout, traced) before getAvailablePurchases — the one in-app call that can un-wedge a stuck daemon; may prompt App Store sign-in, so only used on explicit Restore tap. PaywallSheet handleRestore now uses it.
- USER GUIDANCE GIVEN: reboot the iPad fully + check Settings→App Store sandbox account before testing build 12 (classic fix for wedged storekitd).
- Versions bumped: 1.0.11 / iOS build 12 / Android versionCode 12.

## Update — June 2026 (build 13): auto-sync after offer-code redemption
- PRODUCTION CONFIRMED (user's iPhone, published app): purchases/restore fully work; offer codes redeem at Apple but the unlock only appears after tapping Restore Purchases — offer-code transactions are NOT pushed to purchaseUpdated on return; they require AppStore.sync() to surface.
- Fix: `markOfferCodeRedemptionStarted()` sets `_pendingOfferCodeSync` when the offer-code deep link opens; the next foreground resync automatically uses `restoreRunsWithSync()` (AppStore.sync + getAvailablePurchases — same path as the working Restore button) instead of plain restoreRuns. Seamless: redeem → return → unlock appears.
- Versions bumped: 1.0.12 / iOS build 13 / Android versionCode 13.

## River card load speed (v1.0.13, build 14)
- River detail renders instantly from the bundled data (`getBundledRiver`); only the flow box shows a spinner while live flow loads.
- Live flow migrated from legacy `waterservices.usgs.gov/nwis/iv` to `api.waterdata.usgs.gov/ogcapi/v0/collections/latest-continuous` (in `offlineCache.ts`). Multi-gauge summing (Main Salmon) preserved. USGS API migration backlog item is DONE for river cards.
- Attribution + privacy policy text updated to the new USGS domain.

## Terms acceptance gate relaxed
- First-launch Terms modal: checkbox can be ticked immediately; opening the ToS/Privacy dropdowns and scrolling to the bottom is no longer required (owner request). Hint text removed.
