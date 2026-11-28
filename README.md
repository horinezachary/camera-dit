# camera-dit

A desktop app that reads show recordings off drives in USB SATA sleds, shows them as cards, and sends the chosen
recordings to preset destinations (folders, Box, Google Shared Drives, OneDrive and SharePoint) with a hash check at
every hop.

The design is in the project's design doc, "Show Record Transfer Tool: Design".

## Website

`site/` is the project's GitHub Pages site: a home page and the privacy policy and terms of use that the Box, Google
and Microsoft app registrations link to. `.github/workflows/pages.yml` publishes it when it changes on main, once
Pages is set to deploy from GitHub Actions (Settings > Pages > Source). Keep the privacy page in step with what the
app does with sign-ins and files.
