# Withings Sleep for Homey

<p align="center">
  <img src="docs/images/overview.png" alt="Withings Sleep for Homey: the Sleep Analyzer reports to the Withings cloud, which calls Homey" width="100%">
</p>

<p>
  <a href="https://homey.app/a/com.thomastorp.withings-sleep/"><img src="docs/images/badge-homey.svg" alt="Homey: App Store"></a>
  <img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fthotorp%2Fhomey-withings-sleep%2Fmain%2Fapp.json&query=%24.version&label=version&color=2ea44f" alt="App version">
  <img src="https://img.shields.io/badge/Homey%20Pro-%E2%89%A5%2012.2.0-475569" alt="Requires Homey Pro 12.2.0 or newer">
</p>

**[Installation](#installation)** · **[Screenshots](#screenshots)** · **[Flow cards](#flow-cards)** · **[How it works](#how-it-works)** · **[Run your own copy](docs/SELF_HOSTING.md)** · **[Development](#development)**

**Withings Sleep for Homey** brings bed presence and sleep data from the Withings Sleep
Analyzer into Homey. It is built to survive the failure that silences the official
integration: Withings can drop the bed notifications without anything reporting an error.

> [!IMPORTANT]
> You need a Homey Pro, a Withings Sleep Analyzer and the Withings account it belongs to.
> The app goes through the Withings cloud, so it needs an internet connection.

## Highlights

- **Bed in, bed out.** Withings calls Homey when someone gets into or out of bed, and Flows
  start as soon as the call arrives. Some mats are minutes behind.
- **Watches its own subscriptions.** The app checks both bed subscriptions every hour and
  recreates any that have vanished. The state is shown on the device, and a Flow can warn you.
- **Corrects missed events.** If a scored night has no out-of-bed event, the state is put
  right afterwards and the subscriptions are rebuilt.
- **Recovers from an outage.** Every five minutes the app makes sure that notifications still
  get all the way to Homey, and if not, it keeps trying until they do. After ten minutes or
  more, the device says that bed events may have been missed, and two buttons put the bed
  status right.
- **Asks again on request.** One button in the device settings fetches the newest night and
  reconnects the notifications, and the device shows how it went.
- **Sleep data.** Bedtime and wake-up time, and with history in Insights the time in bed, the
  length of the night and the figures Withings has for it.
- **13 languages.**

## Installation

1. Install [Withings Sleep from the Homey App Store](https://homey.app/a/com.thomastorp.withings-sleep/).
2. Add the device in Homey and sign in to Withings.

That is all. Building from source or using your own Withings application takes more steps,
described in [Run your own copy](docs/SELF_HOSTING.md).

## Screenshots

<p>
  <a href="docs/screenshots/device.png"><img src="docs/screenshots/device.png" alt="Bed presence" width="250"></a>
  <a href="docs/screenshots/sleep-data.png"><img src="docs/screenshots/sleep-data.png" alt="Sleep data" width="250"></a>
  <a href="docs/screenshots/maintenance.png"><img src="docs/screenshots/maintenance.png" alt="Buttons under Maintenance in the device settings" width="370"></a>
</p>

The times and sleep values shown are sample data.

## Flow cards

| Type | Card |
| --- | --- |
| Trigger | Someone gets into bed |
| Trigger | Someone gets out of bed |
| Trigger | An out-of-bed event went missing |
| Trigger | Withings stopped sending bed notifications |
| Trigger | A new sleep summary is available |
| Trigger | The Withings connection needs authorizing again |
| Condition | Someone is / isn't in bed |
| Condition | Time in bed is / is not more than |
| Action | Change the bed status to In bed / Out of bed |
| Action | Renew the Withings notification subscription |

"Change the bed status" does what an event from the mat does, and starts the same Flows.
With it a button or another sensor can step in where Withings is slow or silent. An event
from before the card ran does not change the status back, however late it arrives.

Three triggers are there so that you hear about a fault instead of discovering it weeks
later: one for a sign-in that Withings no longer accepts, which only you can renew, one for
a subscription that a check finds gone at Withings, and one for a scored night that no
out-of-bed event arrived for. If Withings still lists the subscriptions but drops both
events of a night, none of them starts. The app then sees that the mat has reported to
Withings in the meantime, and rebuilds the subscriptions by itself. "Last bed event" on
the device shows the time of the last one that came in, as Withings stamped it.

"An out-of-bed event went missing" fires when Withings has scored a night that
no out-of-bed notification arrived for. It waits until Withings has closed the night,
which it does about two hours after the end, since a night can go on until then. (If
Withings closes it sooner, the app still gives the notification half an hour to arrive.)
The app corrects the state itself at
that moment, silently, because replaying the transition as live would run a
morning routine hours late. The trigger exists for the things that must simply
be true regardless, such as a sleeping flag, and it carries the time Withings
says you got up along with how late the correction was. The same evidence also
rebuilds the notification subscriptions at once: Withings will happily list a
subscription that no longer delivers, but a scored night with no bed-out is
proof that the pipe dropped something. When something newer says that someone is in
bed, the night is left at that: a power cut at the mat ends a night too. If nothing does,
and the bed is emptied with someone still in it, getting up starts its Flows all the same.

If nothing has corrected a lost get-up, the device still says "In bed" the next evening.
Getting into bed after more than twelve hours in it therefore counts as a new night, and
starts its Flows.

After a power cut the mat calibrates, and can say that the bed is empty while someone lies
in it. So for the first 20 minutes after Homey or the app has started, a get-up waits four
minutes before it counts. If the mat takes it back, nothing starts. A power cut at the mat
alone cannot be seen from Homey.

If you also sleep with a Withings watch, its nights arrive in the same list as those from
the mat. "Skip nights from a watch" in the advanced settings of the device leaves them out.
It is off to begin with, since a profile with only a watch would have no nights otherwise.

## How it works

```
Sleep Analyzer  ──▶  Withings cloud  ──webhook──▶  Homey  ──▶  Flows
```

| What the app does by itself | How often |
| --- | --- |
| Sends itself a message the way Withings does, to see that it gets through | Every 5 minutes |
| Checks that Withings still has both subscriptions | Every hour |
| Looks for a new night | Every hour, and every 15 minutes once someone has been in bed for an hour |
| Asks for live sleep data, which not every mat has | Every 15 minutes, once no bed event has come in for 30 hours |

For each mat that is around 120 requests to Withings on an ordinary day, and 190 a day through
a long holiday.

### Why bed events go missing

Withings' notification API uses a **separate subscription per data category**
(`appli`). The official Homey app subscribes once at pair time and never checks
again. When the bed-in (`50`) and bed-out (`51`) subscriptions lapse, weight
(`appli 1`) keeps flowing, the OAuth token stays valid, and the device looks
perfectly healthy in Homey's developer tools, but the bed triggers never fire
again, with nothing anywhere reporting an error.

This app verifies both bed subscriptions on a timer and recreates any that have
vanished, exposing the subscription state as a capability so the failure is
visible instead of silent.

### After a power cut or an internet outage

What happens at the bed while Homey cannot be reached is not sent again: Homey's cloud
tells Withings that all is well even then. After a power cut Homey is often up minutes
before the internet, and the internet can also go while Homey keeps running. When the
app's messages to itself stop coming through, it sets up its webhook again until they do:
every half minute for ten minutes, and after that every two minutes. If that has gone well
for three hours and they still do not come through, the app takes it that only its own
messages are stopped, and goes on without them.

After an outage of ten minutes or more, the device shows a warning with the times, since
the bed status may be wrong. A short one, such as a restart of the router, is often over
before the app has found out, and is not mentioned. The next bed event clears the warning.
So do the two buttons under maintenance in the device settings, **Change to "In bed"** and
**Change to "Out of bed"**. They start the same Flows as the real event and renew the
subscriptions. The wrong one is taken back by pressing the other within ten minutes.

If someone got into bed during an outage that the device has told about, the status still
says that the bed is empty in the morning. Getting up then starts its Flows all the same,
since nobody can leave an empty bed. It works the other way round too, when it was getting
up that went unheard.

What the app cannot see is a mat that has lost its own Wi-Fi.

After a press the device shows what happened, as a yellow message that goes away by itself.

## Development

```bash
npm test                    # node --test, no network
npm run validate            # homey app validate
homey app run --remote      # upload to the Homey Pro and run there
```

Use `--remote`. Without it, CLI v4 builds the app into a local Docker container
and requires Docker Desktop to be running; `--remote` uploads straight to the
Homey Pro instead and needs no Docker.

The full setup with your own webhook and Withings application is in
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md). Version history is in
[.homeychangelog.json](.homeychangelog.json).

## Disclaimer

This is a community project. It is not made by, affiliated with or endorsed by Withings.
Product names and logos belong to their owners and are used only to show what the app
works with. The Homey logo is a trademark of Athom B.V.
