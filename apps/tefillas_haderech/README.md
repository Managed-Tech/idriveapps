# Tefillas Haderech for BMW MGU (iDrive 7 & 8)

A full-screen Traveler's Prayer (*Tefillas Haderech*) custom app for BMW MGU head units, rendered at 60 fps via `mgu-renderd` (with automatic software PNG fallback).

## Features

- **Edge-to-Edge Full Screen**: Opens directly into an illuminated full-screen prayer plaque with no header bar or bottom button bar (`Hide left Home/Back bar` configurable in Settings).
- **Three Authentic Nusachim**: Ashkenaz, Sefard / Ari, and Edot HaMizrach.
- **Four Display Views**: Hebrew (`עברית`), Bilingual (`עברית + English`), English, and Transliteration.
- **Halachic Options**: Toggleable same-day return clause (`ותחזירנו לשלום`) and optional closing *Pesukim* (`ויעקב הלך לדרכו`, `לישועתך קויתי ה׳`, `כי מלאכיו יצוה לך`).
- **Four Curated Liturgical Themes**: Midnight Gold, Warm Parchment, Night Amber, and Sapphire Ivory.
- **Smart Auto-Fit Typography**: Automatically sizes the prayer to fill the display cleanly without scrolling, or choose `Large` / `Extra Large` with smooth touch-drag & iDrive rotary scrolling.
- **Unobtrusive Auto-Hiding Controls**: Minimal bottom dock fades away after 6.5 seconds for pure, distraction-free reading. Tap anywhere on the screen to show or hide controls, and tap **Amen** for a peaceful *Safe Travels* blessing with 1-tap return to iDrive.

## Build & Preview

```bash
python kit/tools/build.py tefillas_haderech
node kit/tools/preview.js dist/tefillas_haderech preview/tefillas_haderech render
```
