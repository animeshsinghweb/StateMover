# Privacy Policy

> The canonical, always-current version lives at
> <https://animeshsingh.in/StateMover/privacy.html>.

**State Mover** works entirely inside your browser. It does not transmit, sell or
share any data.

## What the extension reads

When you open the popup, State Mover reads the `localStorage` and
`sessionStorage` **key names and sizes** of the tab you are looking at, so it
can list them. It reads a key's **value** only when you expand that key to
preview it, or when you export a snapshot that includes it.

## What the extension stores

Two things, both in your browser's own extension storage, and neither containing
any values:

- **On disk:** the names of the keys you ticked, grouped by site origin, so the
  popup can restore your selection next time. Unticking everything on a site
  removes that site's record.
- **In memory only:** the key names and sizes last seen on up to 25 recent
  sites, so reopening the popup is instant. This is never written to disk and is
  gone when the browser closes.

In a private or incognito window, neither is stored. None of it ever leaves your
browser.

## Data types, as the extension stores name them

The stores count data that never leaves the device. For State Mover:

- **Website content:** the storage key names, sizes and values above.
- **Authentication information:** only because a value you preview, export or
  import can be a login token.
- **Web history:** only the origins of sites where you ticked keys, plus the
  recent sites held in memory. No page address, title or time of visit.

## What the extension sends

Nothing. State Mover has no server, no analytics, no telemetry, no remote code,
and no host permissions. It cannot make network requests.

Exported snapshots go to your clipboard or to a file you choose to download.
Where they go from there is entirely up to you.

## Permissions

| Permission | Purpose |
| --- | --- |
| `activeTab` | Temporary access to the tab you are on, granted only when you click the toolbar icon. |
| `scripting` | Run the read/write snippet in that tab. |
| `storage` | Save your per-origin key selection, and keep recent key lists in memory. |

## Contact

Open an issue at <https://github.com/animeshsinghweb/StateMover/issues>.

_Last updated: 25 December 2026._
