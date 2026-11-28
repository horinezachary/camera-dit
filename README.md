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
