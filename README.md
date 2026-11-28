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

## Google Shared Drives

Sign in with the Google account that is a member of the client's shared drive, then pick the drive and folder.
Files upload in order in 64 MiB chunks; after a dropped connection the upload asks Google what it already has and
carries on from there, including after a restart. Each file is checked against the SHA-256 Google reports for it
(MD5 where Google gives no SHA-256).

Google takes at most 750 GB a day from one account, across all drives. The app counts what each account has sent
and warns before a transfer that would go over; uploads made outside the app aren't counted.

## OneDrive and SharePoint

Sign in with a work or school Microsoft account, then pick your OneDrive or a SharePoint site's library and a
folder. Large files go up in fragments of about 50 MiB, in order; after a dropped connection or a restart the upload
asks Microsoft which part it still needs and carries on. Each file is checked against the QuickXorHash Microsoft
stores for it. OneDrive and SharePoint take files up to 250 GB, so anything bigger is split into playable parts.
