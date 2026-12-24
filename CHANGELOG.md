# Changelog

## 1.3.1

- Restores the add-on ID the Firefox listing was published under, so existing Firefox installs can update. Nothing else changed since 1.3.0.

## 1.3.0

**Privacy**

- The remembered key lists that make reopening instant are now held in memory and disappear when the browser closes. 1.2.2 and 1.2.3 wrote them to disk, which the privacy policy did not say. The old lists are deleted the first time 1.3.0 opens, and the policy now describes both kinds of storage.
- Nothing is stored in private or incognito windows.
- Unticking everything on a site removes that site's saved record.
- The `clipboardWrite` permission is gone, and with it the "Modify data you copy and paste" install warning. Copy works as before, including on a page that takes several seconds to answer.

**Added**

- Export and import of Playwright storage state files, for tests and browser agents. `localStorage` only: the format has no `sessionStorage`, and State Mover does not read cookies.
- A line under the import box says how many keys are coming in, how many replace existing ones, and where they came from.

**Fixed**

- An import that ran out of space left the page half changed. It now puts every key back.
- A tick made just before closing the popup was lost.
- **None** cleared ticks hidden by the filter. It now matches **All** and only touches what is listed.
- Messages at the bottom of the popup blocked clicks on the import buttons under them.
- Refreshing an unchanged page keeps the scroll position while the list updates.
- Previews of very large values are cut at 20,000 characters, so opening one no longer stalls the popup. Exports are never cut.

## 1.2.3

**Removes the stall that made the popup take seconds to show anything.**

- `chrome.storage.sync` is gone from the extension entirely. It existed only to migrate a key list from 1.1, but it sat on the startup path and ran on every site with no saved selection. Sync storage talks to the browser's sync machinery, and on a profile that is signed out, throttled or offline that call can block for many seconds with nothing to show for it. With sync storage unresponsive, 1.2.0 never rendered the key list at all; without it, the list is up in about 20ms.
- Each site's cached key list is now its own storage entry, so opening the popup no longer deserialises every other site's list to find one.
- The popup reports its own timing. The status line shows the version and how long the last load took, and hovering it breaks that down by step: finding the tab, reading the saved selection, the cached list, and reading the page. A load over a second is highlighted.

Reading the page still means injecting a snippet into it, which is as fast as the page allows and no faster. The timing breakdown now says when that is what you are waiting for.

## 1.2.2

**The action buttons no longer sit below the fold.**

- The popup is now a flex column capped at the 600px a browser allows, with the key list as the only part that scrolls. Apply snapshot used to be 53px past the bottom of the popup at every key count, so reaching it always meant scrolling; it is now always on screen, whether the page has 12 keys or 3000.
- The Export and Import headings are visually gone and kept for screen readers, which gives the key list the space back.

**Reopening the popup is no longer a wait.**

- The key list for each site is remembered, so the popup paints immediately with the last list it saw and refreshes in place. On a busy page that answered in 930ms, the list is now on screen in 23ms.
- Reading the page starts before anything touches storage, rather than after.
- If the page never answers, the remembered list stays usable with a note and a Retry, instead of the whole popup being replaced by an error.
- A Refresh button re-reads the page without closing and reopening the popup.

## 1.2.1

**Fixes the popup hanging or coming up blank.**

- Every call into the page is now bounded by a timeout. A page whose main thread is busy used to leave the popup stuck on "Reading page..." with no way out; it now reports what happened after a few seconds and offers **Try again**.
- Detects a tab the browser discarded to reclaim memory, which is what happens when a lot of tabs are open, and offers **Reload the tab** instead of failing against a page that is no longer there.
- The saved selection and the page read now run in parallel, and neither can block the other. Sync storage, the slowest thing the popup touched, is no longer on the startup path at all: the 1.1 key migration runs once and is cached locally.
- Failures are reported with the reason and a way to recover, rather than a silent or blank popup. Nothing can leave the popup empty any more.
- Listing keys is around seven times faster and allocates nothing extra: sizes are read from string length rather than by encoding every value, which used to copy the whole store just to measure it. Sizes now match the browser's own quota accounting.
- One delegated listener for the key list instead of four per row, so filtering a long list no longer churns hundreds of closures per keystroke.
- Very long key lists render the first 400 rows with a note, instead of building thousands of DOM nodes.

## 1.2.0

**Rewritten popup.**

- Keys are now picked from a live checkbox list of what is actually on the page, with sizes, sorting, and a filter box. The comma-separated text field is gone.
- Expand any key to preview its value, pretty-printed when it is JSON.
- Selections are saved per origin and persist automatically - no "Save keys" button.
- Added **Download .json** and **Load file...** alongside clipboard copy/paste.
- Added an optional "reload the page after import" step.
- Replaced every `alert()` with in-popup toasts. Nothing interrupts the page any more.
- Clear message on pages where extensions cannot run (`chrome://`, add-on stores) instead of a silent no-op.
- Light and dark themes; keyboard focus styles throughout.

**Under the hood.**

- Export builds the snapshot in the popup via `navigator.clipboard`, instead of injecting a hidden `<textarea>` and calling the deprecated `document.execCommand("copy")` on the page.
- Snapshots no longer duplicate `localStorage` values into a legacy `data` field, halving payload size. Version 1.1 snapshots still import.
- Values are fetched lazily; opening the popup only reads key names and sizes.
- Injection failures are caught and surfaced instead of being swallowed.
- New custom logo, replacing the third-party stock icon.
- Firefox support via `manifest.firefox.json`, plus `scripts/build.sh` to produce store-ready zips.

## 1.1

- Added `sessionStorage` support alongside `localStorage`.
- Added a key browser and a JSON preview for selected keys.

## 1.0

- Export and import a fixed list of `localStorage` keys through the clipboard.
