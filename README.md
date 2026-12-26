# Sportsball Go

Live sports scoreboard + ticker. Data comes from the official league API where one is available (MLB Stats API, NHL web API); ESPN's public scoreboard feed is the backup, used automatically when an official feed fails and for leagues without an open official API.
One React/Vite codebase, three targets:

| Target | Tech | Output |
|---|---|---|
| Web / dev | Vite + React | `npm run dev` |
| Windows & Linux desktop | Tauri v2 | NSIS `.exe`, portable `.zip`, AppImage |
| Android | Capacitor (WebView wrapper) | `.apk` |

## Develop
```bash
npm install
npm run dev              # browser
npm run tauri -- dev     # desktop window (needs Rust + platform deps)
```

## Android
```bash
npm run android:sync     # vite build + copy into android/
npm run android:open     # open in Android Studio, or:
cd android && ./gradlew assembleDebug   # -> app/build/outputs/apk/debug/app-debug.apk
```
CI (`.github/workflows/build-android.yml`) builds a debug APK on every push. For Play Store releases, add a keystore and an `assembleRelease`/`bundleRelease` step with signing secrets.

## CI
- `build-desktop.yml` – Windows + Linux artifacts
- `build-android.yml` – Android APK

App IDs: `app.sportsballgo.desktop`, `app.sportsballgo.mobile` (change before publishing).
Icons: edit `public/icon.svg` (desktop, web) and `assets/icon-android-*.svg` (Android adaptive layers), then run
`npx tauri icon assets/icon.json -o icon-out`. Copy the top-level files to `src-tauri/icons/` and `icon-out/android/*` to `android/app/src/main/res/`.
