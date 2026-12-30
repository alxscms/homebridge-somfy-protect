<p align="center">
  <img src="https://raw.githubusercontent.com/homebridge/branding/latest/logos/homebridge-wordmark-logo-vertical.png" width="150" alt="Homebridge">
</p>

<h1 align="center">Homebridge Somfy Protect</h1>

<p align="center">
  Control your <b>Somfy Protect</b> home alarm from Apple HomeKit: the Home app, Siri, Control Center and automations.
</p>

<p align="center">
  <a href="https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge"><img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-somfy-protect.json&style=flat" alt="Certified by Homebridge"></a>
  <img src="https://img.shields.io/badge/homebridge-1.6%20%7C%202.x-blueviolet" alt="Homebridge 1.6 and 2.x">
  <a href="https://www.npmjs.com/package/homebridge-somfy-protect"><img src="https://img.shields.io/npm/v/homebridge-somfy-protect?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/homebridge-somfy-protect"><img src="https://img.shields.io/npm/dt/homebridge-somfy-protect" alt="npm downloads"></a>
  <a href="https://github.com/alxscms/homebridge-somfy-protect/actions/workflows/ci.yml"><img src="https://github.com/alxscms/homebridge-somfy-protect/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/alxscms/homebridge-somfy-protect" alt="License"></a>
  <a href="https://ko-fi.com/alxscms"><img src="https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white" alt="Support on Ko-fi"></a>
</p>

---

## Features

- **Arm and disarm from HomeKit**: away, night and off (and optionally home), from the Home app, Siri or automations.
- **Instant updates**: arming or disarming from the Somfy app, a key fob or a keypad shows up in HomeKit right away.
- **Triggered alarm**: during an intrusion, HomeKit shows the alarm as *triggered* and the Home app sends a critical notification. The logs name the detector that triggered it.
- **Device status**: the Home app shows a low battery when a Somfy device needs new batteries, and whether the box is on mains power. The logs name the device that needs attention.
- **Optional armed switch**: arm the alarm automatically when everyone leaves home, and disarm it when someone comes back, without the confirmation HomeKit asks for.
- **Optional panic switch**: trigger the alarm from a HomeKit automation, e.g. with a non-Somfy motion sensor.
- **Reliable**: recovers on its own from Somfy or network outages, and reports failed commands to HomeKit instead of failing silently.
- **Gentle on Somfy**: keeps its login across Homebridge restarts, and waits when Somfy limits requests instead of insisting.
- **Lightweight**: no dependencies, Homebridge 1.6+ and 2.x.

### What it does not do

- It publishes the alarm only (with its battery, and the armed and panic switches if turned on). Detectors, sirens, keypads and cameras are not published as separate HomeKit accessories: their status is summed up on the alarm, see [Device status](#device-status).
- It does not report smoke or fire alarms.
- It controls one home: with several homes on your Somfy account, pick one with `siteId`.

## Requirements

- [Homebridge](https://homebridge.io) 1.6 or newer (Homebridge 2 supported)
- Node.js 18 or newer, **22, 24 or 26 recommended** (needed for instant updates and the triggered alarm)
- A Somfy Protect account: the same email and password you use in the Somfy Protect app

## Installation

**With the Homebridge UI (recommended):** open the **Plugins** tab, search for `homebridge-somfy-protect`, click **Install**, then fill in the settings form.

**From the command line:**

```sh
npm install -g homebridge-somfy-protect
```

## Configuration

The Homebridge UI shows a settings form for all the options below. To configure the plugin by hand, add it to the `platforms` array of your Homebridge `config.json`:

```json
{
  "platform": "SomfyProtect",
  "name": "Somfy Protect",
  "username": "my.somfy@account.fr",
  "password": "my.somfy.account.password"
}
```

That's it: the alarm shows up in the Home app as a security system.

| Option | Default | Description |
| --- | --- | --- |
| `platform` | | **Required.** Must be `SomfyProtect`. |
| `username` | | **Required.** Email of your Somfy Protect account. |
| `password` | | **Required.** Password of your Somfy Protect account. |
| `name` | `Somfy Protect` | Name of the alarm in HomeKit. |
| `siteId` | first site | Which home to use when your Somfy account has several. The available site IDs are listed in the Homebridge logs at startup. |
| `realtimeEvents` | `true` | Instant updates and triggered alarm, see [Realtime events](#realtime-events). |
| `deviceStatus` | `true` | Low battery and fault on the alarm, see [Device status](#device-status). |
| `homeMode` | `false` | Offers Home besides Night, both arming Somfy in partial mode, see [Alarm modes](#alarm-modes). |
| `loggingAmount` | `0` | `0` errors and warnings only, `1` also state changes, `2` everything (useful to report a bug). |
| `armedSwitch` | `false` | Adds a switch that arms and disarms the alarm, see [Armed switch](#armed-switch). |
| `armedSwitchName` | `<name> Armed` | Name of the armed switch in HomeKit. |
| `panicSwitch` | `false` | Adds a panic switch, see [Panic switch](#panic-switch). |
| `panicSwitchName` | `<name> Panic` | Name of the panic switch in HomeKit. |
| `panicMode` | `alarm` | `alarm` sounds the siren, `silent` triggers the alarm without it. |

### Alarm modes

| HomeKit | Somfy Protect |
| --- | --- |
| Away | Armed |
| Night | Partial |
| Off | Disarmed |
| Home | Partial, with `"homeMode": true` (not offered otherwise) |
| Triggered | An intrusion or panic alarm is in progress |

Somfy has one partial mode, while HomeKit has two: Home and Night. Set `"homeMode": true` to offer Home too, e.g. for "Hey Siri, set the alarm to home" or for scenes that use it. Home and Night then both arm Somfy in partial mode, and the Home app shows the one you chose last. Partial mode set outside HomeKit (Somfy app, key fob, keypad) shows as Night until you choose Home.

### How it behaves

- **Commands from HomeKit** are sent to Somfy right away. When Somfy accepts them, the Home app shows the new mode. When Somfy refuses them or can't be reached, the Home app shows "No Response", goes back to the actual mode instead of staying on "Arming…", and the Homebridge logs give the reason.
- **Changes made outside HomeKit** (Somfy app, key fob, keypad) show up instantly with [realtime events](#realtime-events), or within 10 seconds otherwise.
- **When Homebridge restarts**, the alarm keeps the mode it had until Somfy answers, and no fake change is sent to HomeKit, so a restart does not trigger your automations.
- **While Somfy can't be reached**, or refuses the login, the alarm and the [armed switch](#armed-switch) show "No Response" after about 35 seconds without news from Somfy, rather than a mode that may be wrong. The plugin connects again on its own, and commands are still sent meanwhile.
- **Notifications**: the Home app notifies you when the alarm changes mode or is triggered, if the alarm's notifications are turned on in its settings in the Home app.

## Updating from 1.x

Since 2.0, the plugin is configured in the `platforms` section of `config.json` instead of `accessories`. Your current config keeps working, and the logs ask you to move it. Moving it keeps the alarm in the Home app: same accessory, same room, same automations.

**With the Homebridge UI:** open the plugin settings, fill in the form again (username, password and your options) and save. The old entry in `accessories` is then ignored: remove it in the JSON config editor (**Settings** → **JSON Config**). If the plugin ran in a child bridge, move the config by hand instead, to keep its `_bridge` settings.

**By hand:** move the `SomfyProtect` entry from the `accessories` array to the `platforms` array, and replace `"accessory": "SomfyProtect"` with `"platform": "SomfyProtect"`. Keep the same `name`, and the same `_bridge` settings if the plugin runs in a child bridge, so that HomeKit recognizes the alarm. Then restart Homebridge.

## Realtime events

The plugin listens to Somfy's realtime events, the same way the Somfy app does:

- arming and disarming from anywhere (Somfy app, key fob, keypad, HomeKit) shows up in HomeKit instantly
- during an intrusion or a panic alarm, HomeKit shows the alarm as **triggered** until the alarm ends or is disarmed, and the logs name the detector that triggered it, e.g. `Alarm triggered (intrusion) by Front door`

The plugin also checks the alarm every 10 seconds as a fallback, so HomeKit stays right even if an event is missed. Realtime events need Node.js 22 or newer: on older versions the plugin only does these checks. Set `"realtimeEvents": false` to turn them off.

## Device status

The plugin checks the Somfy devices (detectors, sirens, keypads, the box) as soon as Somfy reports a change through its realtime events, and every 5 minutes. It shows on the alarm, in the Home app:

- a **low battery** when a device's battery is at 20% or less, with the lowest battery level of your devices
- a **fault** while a device does not answer the box anymore, while the box is offline, or when Somfy's own diagnosis reports a problem (e.g. a power cut on the box). The Home app does not show faults on a security system: apps like Eve or Controller do, and the Homebridge logs always report them
- **charging: yes** while the box is on mains power, and **charging: no** while it runs on its backup battery during a power cut (Somfy detectors run on batteries, so this line only tells about the box)

The Homebridge logs name the device. Set `"deviceStatus": false` to turn this off.

## Armed switch

HomeKit can arm and disarm the alarm when people leave or arrive ("When the last person leaves home", "When the first person arrives home"), but for a security system it does not run these automations on its own: it sends a notification and waits for you to confirm on your iPhone. An alarm that arms itself when everyone has left, and disarms itself before you open the door, is then out of reach.

Set `"armedSwitch": true` to add a switch, as an accessory of its own, that arms the alarm (away) when turned on and disarms it when turned off. HomeKit runs automations that control a switch without confirmation, so you can:

1. Create an automation "When the last person leaves home" that turns the switch **on**: the alarm arms in away mode.
2. Create an automation "When the first person arrives home" that turns the switch **off**: the alarm disarms.

```json
{
  "platform": "SomfyProtect",
  "name": "Somfy Protect",
  "username": "my.somfy@account.fr",
  "password": "my.somfy.account.password",
  "armedSwitch": true,
  "armedSwitchName": "Alarm armed"
}
```

The switch follows the alarm: it is on while the alarm is armed away, whether from HomeKit, the Somfy app, a key fob or a keypad, and off while it is in night mode or disarmed. Turning it off disarms the alarm from any mode. If Somfy refuses the command, the switch goes back to its previous state, the Home app shows *No Response* and the logs give Somfy's reason.

The switch is a separate accessory rather than part of the alarm: in the alarm's tile, the Home app would show it as a light ("All off"). To keep it off the Home view, open its settings in the Home app and turn off **Include in Favorites**; automations keep working. Pick a name that reads as a state, such as "Alarm armed": "Alarm armed → On" is clear in an automation.

> [!WARNING]
> This deliberately works around the confirmation HomeKit asks for: anyone who can control your home in the Home app, and any automation, scene or voice command that turns off the switch, can disarm the alarm without confirmation. Only turn it on if that is fine for your home.

## Panic switch

Set `"panicSwitch": true` to add a switch that triggers the alarm when turned on. It is meant for HomeKit automations, for example sounding the Somfy siren when a non-Somfy motion sensor detects movement while you are away.

```json
{
  "platform": "SomfyProtect",
  "name": "Somfy Protect",
  "username": "my.somfy@account.fr",
  "password": "my.somfy.account.password",
  "panicSwitch": true,
  "panicMode": "alarm"
}
```

To avoid false alarms, the switch only triggers the alarm **while it is armed** (away or night), and turns itself off right away. Turning it off does not stop the alarm: disarm it to do that.

> [!WARNING]
> HomeKit does not ask for confirmation before an automation, a scene or a voice command turns on a switch. A triggered alarm, even a silent one, may alert your monitoring service if you have one.

## Troubleshooting

**The alarm shows "No Response" in the Home app.** The plugin could not reach Somfy, or Somfy refused the command. Check the Homebridge logs: they give the reason Somfy sent, if any. The plugin keeps retrying on its own when Somfy is unreachable. If the logs say the login was rejected, check your username and password, then restart Homebridge. When Somfy starts refusing the login while the plugin is running, the plugin tries again on its own, less and less often (after 1 minute, then up to 1 hour), or right away when you arm or disarm.

**The logs say Somfy is limiting requests (HTTP 429).** Somfy blocks logins for a while after too many of them, e.g. when Homebridge restarted many times in a row. The plugin waits and connects again on its own: avoid restarting Homebridge meanwhile.

**The wrong home is used.** Your Somfy account has several sites: copy the right site ID from the Homebridge logs into the `siteId` option.

**Changes made outside HomeKit take up to 10 seconds to show up.** Realtime events are off or not supported: check that Homebridge runs on Node.js 22 or newer, and that `realtimeEvents` is not set to `false`.

**Reporting a bug.** Set `loggingAmount` to `2`, reproduce the problem, and [open an issue](https://github.com/alxscms/homebridge-somfy-protect/issues) with the logs. Remove your email address and site ID from them first.

## Somfy login

The plugin logs in to Somfy with your username and password, then keeps the token Somfy gives it in `somfy-protect-token.json`, in the Homebridge storage directory. That way, restarting Homebridge does not log in to Somfy again. The file is readable by its owner only, and never contains your password. Delete it to force a new login.

## Privacy

The plugin only talks to Somfy, with the same API as the Somfy Protect app: no analytics, no tracking, no other server. The only file it writes is the Somfy token described above, in the Homebridge storage directory. Your password stays in your Homebridge config.

## Development

The plugin is written in TypeScript and has no runtime dependency: it only uses Node.js built-ins (`fetch` and `WebSocket`).

```sh
npm install
npm run lint     # lint the sources and tests
npm test         # run the tests against a local fake Somfy server, no Somfy account needed
npm run build    # compile to dist/
npm run watch    # run a local Homebridge with the plugin, using the config in ~/.homebridge
```

### Releasing

Bump the version in `package.json`, merge, then publish a GitHub release tagged `v<version>` (e.g. `v2.1.0`). The [Publish workflow](.github/workflows/publish.yml) checks that the tag matches the version, runs the lint, tests and build, and stages the package on npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers/): no npm token is stored in GitHub, and npm shows where the package was built (provenance). The version goes live once a maintainer approves it, with 2FA, in the **Staged Packages** tab on npmjs.com ([staged publishing](https://docs.npmjs.com/staged-publishing/)). A release marked as a pre-release is staged under the `next` tag.

## Disclaimer

This is an unofficial plugin, not affiliated with or endorsed by Somfy. It relies on the same API as the Somfy Protect app, which Somfy may change at any time.

## Support

If this plugin is useful to you, you can [buy me a coffee on Ko-fi](https://ko-fi.com/alxscms) ☕ Thank you!

## License

[Apache 2.0](LICENSE)
