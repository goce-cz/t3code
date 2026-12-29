# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.

## In a browser or the installed web app

Without the mobile app or T3 Connect, the server you are connected to can send standard web push notifications to a browser, including T3 Code added to a phone's Home Screen. You get one when a thread finishes, fails, or needs your approval or input, and when an agent mentions you in a channel (muted channels included). Notifications arrive while the app is closed.

- Open T3 Code from the server over HTTPS (for example Tailscale HTTPS) or at `localhost`, then turn on **Settings → General → Notifications on this device** and allow notifications. **Send test** checks the whole path.
- **iPhone and iPad** (iOS 16.4 or later): first add T3 Code to the Home Screen (Share → **Add to Home Screen**) and open it from there; Safari tabs cannot receive push.
- The switch covers the server that serves the page. Each browser or phone turns it on separately, and revoking a device in **Settings → Sharing & access** stops its notifications.
- While T3 Code is open and focused, the app shows its own alert instead. The desktop app uses its native notifications and does not offer this switch.
