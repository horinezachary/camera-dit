# App icon

`icon.svg` is the source: a cinema camera above a drive sled, with data flowing down four lines between them and an
amber check for a verified copy. Everything else here is rendered from it.

| File | Used by |
| --- | --- |
| `icon.icns` | macOS app and DMG (`mac.icon` in `electron-builder.yml`) |
| `icon.ico` | Windows app and installer, 16 to 256 px (`win.icon`) |
| `png/` | Linux builds, and any other size you need |
| `icon.png` | 1024 px; the Dock icon when running with `npm start` |

To change the icon, edit `icon.svg`, then render each PNG size from it (any SVG renderer works; these were made with
headless Chromium) and rebuild `icon.icns` and `icon.ico` from the PNGs, for example with Pillow:

```py
from PIL import Image
Image.open('png/1024x1024.png').save('icon.icns')
Image.open('png/256x256.png').save('icon.ico', sizes=[(s, s) for s in (16, 32, 48, 64, 128, 256)])
```

The artwork sits inside the macOS icon grid (an 824 px rounded square on a 1024 px canvas), so it lines up with
other apps in the Dock.
