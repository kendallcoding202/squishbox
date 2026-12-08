# Shipping Squishbox to TestFlight and the App Store

The web app is the whole app. Capacitor wraps `dist/` in a native iOS shell so it can go through
App Store Connect. Everything below happens on a Mac with Xcode installed and your Apple Developer
account signed in to Xcode (Xcode > Settings > Accounts).

## 0. What is already done in the repo

- The Xcode project lives in `ios/` and is committed. It uses Swift Package Manager, so there is
  no CocoaPods to install. Xcode downloads the Capacitor Swift package from GitHub the first time
  the project opens, so be online. `npm install` is still needed for the sync step.
- Bundle ID is `com.kendallcoding202.squishbox` (in `capacitor.config.ts` and the Xcode project).
  Change both before the first upload if you want a different one; it cannot change afterwards.
- Deployment target iOS 15.0, iPhone and iPad, version 1.0, build 1. All icon and splash sizes
  are generated in `ios/App/App/Assets.xcassets`.
- **App name.** "Squishbox" is set in `capacitor.config.ts`. Check the name is free in App Store
  Connect when you create the app record; if it is taken, pick a variant there and in the config.

## 1. First build on the Mac

```sh
git clone https://github.com/kendallcoding202/squishbox.git
cd squishbox
npm install
npm run ios:sync       # builds the web app and copies it into ios/App/App/public
npm run ios:open       # opens the project in Xcode
```

## 2. Signing in Xcode

Select the **App** target > **Signing & Capabilities** > tick *Automatically manage signing* and
choose your Team. Xcode registers the bundle id with your account on the spot.

Run once on a simulator or a plugged-in iPad (Product > Run) and open every tab.

## 3. Every later change

```sh
npm run ios:sync       # rebuilds the web app and copies it into the iOS project
```

Then Product > Archive in Xcode. Bump the build number in Xcode (General > Build) before each
upload; App Store Connect rejects a repeated build number. Pick "Any iOS Device (arm64)" as the
run destination first, or Archive is greyed out.

## 4. TestFlight (the friends-and-family test)

1. In App Store Connect create the app record: **My Apps > + > New App**, platform iOS, the bundle
   id from step 0, SKU anything (e.g. `squishbox-1`).
2. In Xcode: Product > Archive > Distribute App > App Store Connect > Upload. Wait for the
   "processing" email (usually 10 to 30 minutes).
3. In App Store Connect > TestFlight, fill in **Test Information** (what to test, your email).
4. Under **External Testing** create a group, enable a **Public Link**, and add the build. The first
   build in an external group goes through Beta App Review, typically within a day.
5. Send parents the public link. They install the TestFlight app, tap the link, tap Install.
   Builds expire after 90 days; upload a new one before then.

## 5. App Store submission

Fill these in on the app record. All of them are required before "Submit for Review".

| Field | What to enter |
|---|---|
| Category | Games > Family, or Entertainment. Also opt into the **Kids** category (ages 6-8 or 9-11). |
| Age rating | Answer the questionnaire honestly; result should be 4+. Say **No** to "Unrestricted Web Access", "Gambling", and "Contests". Simulated gambling: **No** (no real stakes, odds shown, nothing cashable). |
| Privacy policy URL | `https://kendallcoding202.github.io/squishbox/privacy.html` |
| Support URL | `https://github.com/kendallcoding202/squishbox` (or any page you control) |
| App Privacy | With friend trading on, the app sends an anonymous id, a chosen basket name, and the inventory list to the trading post. Declare **User Content → Other User Content** and **Identifiers → User ID**, both "Not linked to you" and "Not used for tracking", purpose "App Functionality". If you ship with friend trading off, "Data Not Collected" is accurate. |
| Screenshots | Ready-made in `store/screenshots/`: six per device at Apple's exact sizes (iPhone 6.9" 1320x2868, iPad 13" 2064x2752). Upload the `iphone69-*` set and the `ipad13-*` set. Regenerate after visual changes with the Playwright script described in the README. |
| Description | See below. |
| Keywords | dumpling, squishy, blind box, collect, trade, kids, mystery box |
| Copyright | Your name, 2026 |
| Content rights | You own all content (the art is generated in-app). |

Suggested description:

> Open steamer baskets, collect squishy dumplings, and trade spares with neighbors. Every box shows
> its odds before you open it. No ads, no purchases, no accounts: coins are free once a day and
> everything stays on your device. A Parent corner with a PIN lets grown-ups set a daily box limit
> and turn trading off.

## 6. Kids Category rules that apply to us

Apple reviews Kids apps against guideline 1.3. Squishbox complies as built; keep it that way:

- No third-party analytics or advertising SDKs. Do not add any.
- No links out of the app without a parental gate. The one link out is "Rate Squishbox" in the
  Parent corner, which is behind the PIN. (The privacy page has a link too, and is not reachable
  from inside the app.)
- No asking a child for a rating. Apple's rating sheet is requested only when a grown-up unlocks
  the Parent corner, after enough play, at most every 120 days (src/game/review.ts).
- No purchases. If coin packs are ever added, they must be behind a parental gate and the odds
  disclosure must stay on every box (guideline 3.1.1).
- Nothing personal collected from children (COPPA). The only network calls go to the trading post, and only when a parent leaves friend trading on. See `docs/SERVER.md` for exactly what it receives.

## 7. Common first-review rejections and the fix

- **"Minimum functionality / web wrapper" (4.2).** Usually avoided because the app works offline
  and has native-feeling interaction. If it comes up, reply that the app is fully functional
  offline and stores state locally; do not add a website link.
- **Missing iPad screenshots.** The 13" iPad set is mandatory because the app supports iPad.
- **Build number reused.** Increment and re-upload.
- **Age rating questionnaire flagged "simulated gambling".** Reply explaining the boxes are
  free, non-purchasable, show odds, and nothing has cash value. Keep the answer "No".
