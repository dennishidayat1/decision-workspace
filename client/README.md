# Decision Workspace client

The Angular/Ionic client serves the web application and the local Capacitor Android/iOS projects.

## Web

Run commands from this directory:

```powershell
npm ci
npm start
npm test -- --watch=false
npm run build
```

Production browser assets are written to `dist/decision-workspace-web/browser`.

## Native development

The local application ID is `id.my.dennishidayat.decisionworkspace` on both platforms. Creating these project files does not register an identifier with Apple or Google.

```powershell
npm run native:sync:android
npm run native:open:android
```

Android requires Android Studio, a Gradle-compatible JDK (the Capacitor Android sources target Java 21), Android SDK Platform 36, build tools, and an emulator or USB-debugging-enabled device. Android Studio maintains the ignored `android/local.properties` SDK path. To build a debug APK after configuring the toolchain:

```powershell
cd android
.\gradlew.bat assembleDebug
```

On a Mac with Xcode 26 or newer:

```sh
npm ci
npm run native:sync:ios
npm run native:open:ios
```

The iOS project uses Swift Package Manager and targets iOS 15 or newer. Device signing, provisioning, and store accounts must be configured separately. Windows can generate/sync project files but cannot compile or run the iOS app.

## API access

Native sync scripts build the production client, using the existing HTTPS API. Assets are packaged locally; `server.url` and cleartext transport exceptions are not configured.

The backend supports `FrontendUrl` (legacy scalar), `FrontendUrls` (web allowlist), and `NativeFrontendUrls` (additional native allowlist). Native origins match the explicit Capacitor configuration: Android `https://localhost`, iOS `capacitor://localhost`. Backend source/config changes must be deployed separately before installed apps can use the hosted API; no deployment is performed by native sync.

A development API at `localhost:5207` is not reachable from a physical device as the host PC. Use a reachable HTTPS development API when device-specific development configuration is needed.

For Android emulator live reload at `http://10.0.2.2:4200`, the development build uses `http://10.0.2.2:5207/api` (the emulator's host bridge). Desktop development continues to use `http://localhost:5207/api`. Run the API with the Development environment to allow both exact live-reload origins; restart the API after changing its CORS configuration. The emulator needs its own Supabase sign-in because browser storage is scoped to each origin. Production builds and packaged native API access are unchanged.

## Release status

Generated icons/splash screens are development placeholders. Release signing, final branding, privacy disclosures, account/data deletion, real-device validation, and store submission remain separate milestones. Keep keystores, provisioning profiles, and credentials out of Git.
## Local Supabase workspace adapter

The default Angular development command still uses the ASP.NET Core workspace API at `http://localhost:5207/api`. The `supabase-local` configuration opts into Supabase workspace reads and writes and uses local Supabase Auth. Production builds continue to use the existing ASP.NET Core workspace API.

Use a dedicated local Supabase CLI project with the API on `55421`, PostgreSQL on `55422`, the Data API enabled locally, and email confirmation disabled for disposable test users. Initialize the database with the existing ASP.NET Core EF migrations. Apply the workspace SQL files as the local table owner in the following order.

1. `database/p0/migrations/001_workspace_rls.sql`
2. `database/p1/migrations/001_workspace_contracts.sql`
3. `database/p1/migrations/002_workspace_rpcs.sql`

Run these commands from `client/`.

```powershell
npm.cmd start -- --configuration supabase-local
npm.cmd test -- --configuration supabase-local --watch=false --include=src/app/features/decisions/services/supabase-decision-api.local.spec.ts
```

The local configuration uses the standard Supabase CLI public development anon key. A local stack with a different public key can pass `--define "DW_LOCAL_SUPABASE_ANON_KEY='your-local-public-key'"` to the dev server. Use disposable local accounts for manual testing. The integration test creates its own two isolated local users and removes its decisions.

In Supabase mode, marketplace previews and image recovery call the authenticated `workspace-marketplace` Edge Function. Imports use public Storage URLs and older Tokopedia CDN URLs use the restricted `marketplace-image` Edge Function. The default ASP.NET mode retains its original marketplace endpoints. See the [Edge Function configuration and production checklist](../edge-poc/README.md#production-cutover-checklist).

Supabase workspace lists, child collections, and comparison data are paged through PostgREST. Bulk saves use the existing transactional RPCs and read the complete saved collection afterward.

The future hosted Supabase build uses the explicit `production,supabase-production` configuration. This keeps production optimization, hashing, and the service worker. An ordinary production build still selects ASP.NET Core. The regular `npm.cmd start` portfolio workflow still targets the local ASP.NET Core API.
