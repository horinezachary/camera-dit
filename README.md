# camera-dit

A desktop app that reads show recordings off drives in USB SATA sleds, shows them as cards, and sends the chosen
recordings to preset destinations (folders, Box, Google Shared Drives, OneDrive and SharePoint) with a hash check at
every hop.

The design is in the project's design doc, "Show Record Transfer Tool: Design".

## Transfer reports

After a transfer, each destination gets a report next to the files: which recordings went, whether each was split,
thumbnails, sizes and the SHA-256 of every delivered file. Import the same theme file the Rack Control Surface app
exports (`rcs-theme/2`, or the older `rcs-theme/1`) to put your logo, title and colours on it. Reports print on white,
so a theme's light version is used; a dark-only theme keeps its logo and a darkened accent. The desktop app saves
the report as a PDF; without it the engine writes the same report as HTML.

The imported theme also styles the app window: its colours and logo replace the default look, and the window follows
the system light or dark setting when the theme has both versions. Removing the theme brings the default look back.

Settings can also make a theme from scratch or edit the one in use: its name, the report title, and each version's
colours and logo, with the window showing each change as it is made. Export theme file saves it as an `rcs-theme/2`
file, written the way the Rack Control Surface app writes its own, so the same file loads in either app.

## Google Drive

Sign in with the Google account that is a member of the client's shared drive (or whose My Drive you're sending
to), then choose the folder in Google's folder picker. It has a tab for My Drive and one for shared drives.
Files upload in order in 64 MiB chunks; after a dropped connection the upload asks Google what it already has and
carries on from there, including after a restart. Each file is checked against the SHA-256 Google reports for it
(MD5 where Google gives no SHA-256).

Google takes at most 750 GB a day from one account, across all drives. The app counts what each account has sent
and warns before a transfer that would go over; uploads made outside the app aren't counted.

### Choosing the folder

The app signs in with Google's `drive.file` scope, so it can only reach folders chosen in Google's own folder picker
and what it makes in them. When setting up a Google destination, **Choose folder in Google** opens the picker page on
the project's website (`site/picker/`) in the browser; the chosen folder comes back to the app over a one-time
`127.0.0.1` address, like sign-in. Because the app can't see files other people put in that folder, a file of the same
name added by someone else isn't noticed, and Drive keeps both. Destinations set up with the earlier full-Drive
sign-in need their folder chosen again.

## OneDrive and SharePoint

Sign in with a work or school Microsoft account, then pick your OneDrive or a SharePoint site's library and a
folder. Large files go up in fragments of about 50 MiB, in order; after a dropped connection or a restart the upload
asks Microsoft which part it still needs and carries on. Each file is checked against the QuickXorHash Microsoft
stores for it. OneDrive and SharePoint take files up to 250 GB, so anything bigger is split into playable parts.

## Proxies

A destination can also get a small H.264 copy of each recording (720p, same length, timecode and audio tracks) in a
`Proxies` folder beside it, for editing on a laptop and relinking to the originals later. The proxy is made once from
the verified copy, never from the source drive, and every delivery of it is hash-checked like the recording. If a
proxy can't be made (ProRes RAW, for one, can't be decoded here) the recording is still delivered and the Queue says
why there is no proxy. Macs use the hardware encoder.

Each proxy gets its own name. Recordings that share a name apart from the extension (`A001.mov` and `A001.mp4`) get
`A001_proxy.mov` and `A001_proxy (2).mov`, and a proxy never replaces a file that is already in the folder. The reason
shown for a missing proxy, in the Queue and the report, names files but not the folders on this computer.

## ASC MHL

A folder destination can keep an [ASC MHL](https://theasc.com/society/ascmitc/asc-media-hash-list) history in each
delivery folder: an `ascmhl` folder with one hash list per transfer and a chain file that fingerprints them, readable
by the `ascmhl` tool, Silverstack, ShotPut Pro and the like. Each transfer adds a generation listing what it put
there: recordings or parts, proxies, checksum files, the manifest and the report. ASC MHL has no SHA-256, so when a
history is on the source read also takes MD5, in the same pass.

A history that is already in the folder is checked before it is added to: every earlier hash list must still match
its fingerprint in the chain file. If one doesn't, or the chain can't be read in full, the history is left exactly as
it is and the Queue shows a warning. The transfer itself is not affected.

## Running the app

`npm install`, then `npm start`. Drives in sleds appear on their own; **Add a folder…** covers card readers and
network shares. Pick recordings, tick destinations, **Review**, then **Start transfer**. The Queue shows each file's
read and each destination's upload, and says when a drive can come out (as soon as it has been read and hashed, before
uploads finish). Destinations and the report theme are set up on their own pages; settings, jobs and thumbnails are
kept in the app's data folder.

## Sign-in apps

Each cloud service signs in through an app your organisation registers once. A release build can carry these apps
built in (see "Building installers"), so operators never type them; any client ID entered in **Settings** replaces
the built-in one for that service. When running from source, the same `DIT_*` environment variables supply them.

- **Box**: a Custom App with *User Authentication (OAuth 2.0)*. Redirect URI `http://127.0.0.1:8723/callback`
  (change the port in Settings if it clashes). Scopes: read and write all files and folders. Copy the client ID and
  secret.
- **Google**: an OAuth client of type *Desktop app* in Google Cloud, with the Drive API and the Google Picker API
  enabled and the `https://www.googleapis.com/auth/drive.file` scope on the consent screen. That scope is
  non-sensitive, so the app only needs Google's basic verification. Copy the client ID and secret. Also make an
  **API key** in the same project, restricted to the Google Picker API and to the website that hosts the picker page
  (HTTP referrer `https://horinezachary.github.io/*`), and enter it as the Google API key (`DIT_GOOGLE_API_KEY` in
  builds).
- **Microsoft**: an app registration in Entra ID with *Supported account types* set to *Accounts in any
  organizational directory and personal Microsoft accounts*, platform *Mobile and desktop applications* with
  redirect URI `http://127.0.0.1/callback` (Microsoft ignores the port for it), and *Allow public client flows* on.
  Delegated permissions: `Files.ReadWrite.All`, `Sites.ReadWrite.All`, `User.Read`, `offline_access`. Copy the
  client (application) ID. Work and school accounts from any organisation can sign in; set a tenant only to limit
  sign-in to one. Personal accounts (Outlook.com, personal OneDrive) sign in with **Personal Microsoft account** on
  the Destinations page. They get their own OneDrive but no SharePoint, and the app doesn't ask them for it.

Client secrets and every sign-in are kept encrypted with a key held by the system keychain. On a Mac the key is the
Keychain entry "HorineTech Camera DIT Safe Storage". macOS asks for your Mac password before an app it doesn't
recognise opens that entry: click **Always Allow** and it won't ask again, since every signed release counts as the
same app. While macOS is asking, the app says what the prompt is for. Early builds used an entry named
"@dit/app Safe Storage"; the first launch of a newer version moves the sign-ins across, so nobody has to sign in again.

## Windows

The app runs on Windows too. Drives in USB sleds and card readers are found with a PowerShell query of USB, SD and
removable disks that have a drive letter; the system drive is never offered. File and folder names that Windows
refuses (`CON`, `AUX`, `COM1` and so on) get a `_` in front when they are written to a destination.

## Building installers

Each installer carries its own ffmpeg and ffprobe, so nothing needs installing on the Mac or PC it goes to.

```sh
cd packages/app
node scripts/fetch-ffmpeg.mjs mac arm64   # or: mac x64, win x64; no arguments means this machine
npm run dist -- --mac                     # or --win; installers land in packages/app/release
```

The **release** workflow does the same, on GitHub's Mac machines and on Zac's own Windows PC (a self-hosted runner
labelled `camera-dit`), on every merge to main and when run from the Actions tab. Each release has these downloads:

| File | For |
| --- | --- |
| `camera-dit-<version>-mac-apple-silicon.dmg` | Macs with Apple silicon (M1 and later) |
| `camera-dit-<version>-mac-intel.dmg` | Macs with an Intel processor |
| `camera-dit-Setup-<version>.exe` | Windows (64-bit) |

The Mac zips (`-mac-apple-silicon-arm64.zip`, `-mac-intel-x64.zip`), the blockmaps and `latest*.yml` are what
installed copies update from. The updater picks the Apple silicon zip by the `arm64` in its name, so the zips keep
it; `scripts/mac-download-names.mjs` gives the Mac files these names after electron-builder runs, and rewrites
`latest-mac.yml` to match. Each platform is signed once its settings
are in the repository (**Settings → Secrets and variables → Actions**) and builds unsigned until then: an unsigned
Mac build opens with right-click, **Open**, and an unsigned Windows installer shows a SmartScreen warning first.

### Releases and updates

Every merge to main is a release, versioned the same way as the Rack Control Surface app. The release workflow
works out the next version from the PR title and commit messages since the last tag:

| Message | Bump |
| --- | --- |
| `feat!: ...`, `fix(scope)!: ...`, or a line starting `BREAKING CHANGE:` | Major: 1.4.2 → 2.0.0 |
| `feat: ...` or `feat(scope): ...` | Minor: 1.4.2 → 1.5.0 |
| Anything else (`fix:`, `docs:` ...) | Patch: 1.4.2 → 1.4.3 |

Put `[skip release]` in a PR's title or a commit message to merge without a release. The first release is 0.1.0.

The workflow builds both platforms, tags the merge commit (`v1.5.0`), then publishes one GitHub Release with the
installers, the update files (`latest.yml`, `latest-mac.yml` and the `.blockmap`s) and notes listing the merged PRs.
The tag is the version, so `package.json` is never bumped. The Windows build runs on Zac's PC; a release waits for it
while that computer is off. Running the workflow by hand from the Actions tab makes a test build instead: installers
as workflow artifacts, numbered like `1.5.0-test.12`, with nothing tagged or published.

Installed copies check that repository's releases a few seconds after they start and every six hours after that.
**Settings → Updates** shows the version and has **Check now**. A transfer always comes first:

- **Windows**: a new version downloads once no transfer is running or waiting. It installs when the app quits, or
  straight away with **Restart to update**. That button waits while a transfer runs. Installing stops transfers at a
  checkpoint, the same as quitting, and they carry on in the new version. This works for unsigned builds too. Once
  Azure signing is on, an update must carry the same signature or it won't install.
- **macOS**: macOS only lets an app replace itself with a copy signed by the same Developer ID, so self-updating starts
  once Mac signing is set up (below). Until then the app checks as usual, then says a new version is out and links to
  its release page, where the operator downloads the DMG and drags it over the old copy.
- Copies run from source (`npm start`) never check.

### Built-in sign-in apps

Add any of these repository secrets and the release build carries that service's sign-in app, so operators can sign
in without filling in Settings. Leave a service out and the app asks for its details as before.

| Secret | Value |
| --- | --- |
| `DIT_BOX_CLIENT_ID`, `DIT_BOX_CLIENT_SECRET` | The Box app's client ID and secret (both needed) |
| `DIT_GOOGLE_CLIENT_ID`, `DIT_GOOGLE_CLIENT_SECRET` | The Google *Desktop app* client's ID and secret (both needed) |
| `DIT_GOOGLE_API_KEY` | The Google browser API key for the folder picker (restricted to the Picker API and the site) |
| `DIT_MICROSOFT_CLIENT_ID` | The Entra app's client (application) ID |
| `DIT_MICROSOFT_TENANT` | Optional: your tenant, to allow only your organisation's accounts. Default `organizations` |

Anything inside an installer can be read out of it, so treat these as public once a build is shared:

- **Microsoft** needs no secret. The app signs in as a public client with PKCE.
- **Google** needs its secret, but for *Desktop app* clients Google says the secret isn't confidential. Sign-in also
  uses PKCE, and Google only sends the result back to this computer.
- **Box** needs its secret for every sign-in and has no secret-free option for desktop apps. Someone who pulls it out
  could pose as this app on a Box sign-in page, but they still need a person to sign in, and Box only sends the result
  to `127.0.0.1`. If it leaks, make a new secret in the Box developer console, update the repository secret and ship
  a new build.

### Signing for macOS

1. In your Apple Developer account, make a **Developer ID Application** certificate and export it from Keychain
   Access as a `.p12` with a password.
2. Make an app-specific password for your Apple ID at appleid.apple.com, and note your team ID (Membership page).
3. Add these repository secrets:

| Secret | Value |
| --- | --- |
| `MAC_CERT_P12_BASE64` | The `.p12`, base64 encoded (`base64 -i cert.p12 \| pbcopy`) |
| `MAC_CERT_PASSWORD` | The `.p12` password |
| `APPLE_ID` | The Apple ID email |
| `APPLE_APP_PASSWORD` | The app-specific password |
| `APPLE_TEAM_ID` | The team ID |

The app is then signed with the hardened runtime and notarised by Apple, so it opens without a warning.

### Signing for Windows (Azure Trusted Signing)

Windows signing keys now have to live on secure hardware, so Windows builds are signed through Azure Trusted Signing
rather than a certificate file.

1. In Azure, create a **Trusted Signing account** and complete identity validation for the organisation. Then create
   a **Public Trust** certificate profile.
2. In Microsoft Entra ID, register an app and make it a client secret. On the signing account, give that app the
   **Trusted Signing Certificate Profile Signer** role.
3. Add these repository **secrets**: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`, from the app
   registration.
4. Add these repository **variables**:

| Variable | Value |
| --- | --- |
| `AZURE_SIGNING_ENDPOINT` | The account's endpoint for its region, such as `https://wus2.codesigning.azure.net` |
| `AZURE_SIGNING_ACCOUNT` | The Trusted Signing account name |
| `AZURE_CERT_PROFILE` | The certificate profile name |
| `AZURE_PUBLISHER_NAME` | The organisation name exactly as validated (the certificate's subject CN) |

Signing switches on when `AZURE_CLIENT_ID` is set, and the app and its installer are then signed. It costs about $10 a
month on the Basic plan.

The ffmpeg builds come from public static builds (GPL). Set `FFMPEG_URL` and `FFPROBE_URL` to pin a version for a
release.

## Website

`site/` is the project's GitHub Pages site: a home page, a releases page that lists GitHub Releases live (so it never
needs editing for a new version), the Google folder picker page, and the privacy policy and terms of use that the Box, Google
and Microsoft app registrations link to. `.github/workflows/pages.yml` publishes it when it changes on main, once
Pages is set to deploy from GitHub Actions (Settings > Pages > Source). Keep the privacy page in step with what the
app does with sign-ins and files.
