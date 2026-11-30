# Jukebox

Jukebox is an open-source music player with a Tauri desktop application and a
private mobile player served by the desktop app.

## Product constraints

- Music browsing and playback should be fast, simple, keyboard-friendly and
  uncluttered, including large libraries.
- Preserve the established charcoal and blue interface. Avoid decorative motion,
  redundant playback controls, eyebrows and machine-specific assumptions.
- Local music remains independent from optional server sources.

## Jellyfin scope

Each user connects their own server and account. Only authorized music libraries,
albums, artists and songs are in scope. Other media libraries are excluded.
Passwords are never saved. Session tokens and connection details stay in Rust
and the OS credential store, not in the catalog or browser. Sign-in survives app
restarts until disconnect or server revocation. Mobile sharing is an explicit
opt-in; remote music is not cached for offline playback.

Server music uses the existing player and queue. Desktop browsing is virtualized
and fetches bounded windows. Album and artist links open exact collection pages
using Jellyfin IDs. The desktop search bar filters the active library or
collection. Back restores the prior browse filter and scroll position.
