# Glass audit (whole-app liquid glass pass)

Goal: every surface that should be glass is glass, in one consistent material vocabulary taken from the tab bar and the
Library page header, without hurting legibility or scrolling. This file is the inventory and the decision record.

## Materials (tiers)

| Tier | Name | What it is | Where it lives |
|---|---|---|---|
| A | **lens** | `.glass-float` material (per-side rim, sheen, drop shadow) + SVG refraction lens from `src/lib/glass/navLens.ts`. Liquid mode + Chromium only. Budgeted (see below). | `styles/glass/navglass.css`, `lib/glass/navLens.ts` |
| A- | **float, no lens** | Same `.glass-float` material with the pre-lens frosted blur (`blur(30px) saturate(200%)`). Used when a float is too large for a lens or loses the budget. | `navglass.css` |
| B | **glass group** | Translucent tint + ONE `backdrop-filter` (blur 20, saturate 1.4, brightness) per group container + per-side rim drawn with inset shadows (no layout change) + specular top-edge gradient + soft shadow. No refraction. | `styles/glass/surfaces.css` (`.glass-group` + aliases) |
| B | **glass bead** | Control material: translucent fill + per-side rim + inner bead light + tiny shadow, no blur. `--media` variant adds a small blur for controls floating straight over artwork. Selected/primary = accent glass. | `surfaces.css` (`.glass-bead` + aliases) |
| B | **glass well** | Recessed material for fields, selects in forms, toggle tracks, slider rails, segmented grooves, progress rails. | `surfaces.css` (`.glass-well`, `.glass-toggle`, segmented, slider) |
| C | **dense** | Same rim, near-opaque fill (`--gm-fill-dense`), no blur: long or monospaced text. | `surfaces.css` (`.glass-dense` + aliases) |

Tokens: `--gm-*` (dark default on `:root`, `.glass-float--dark`, `.vp`, `.vp-sheet`; light under `prefers-color-scheme`).
Mode handling: `data-glass="liquid"` and `"frosted"` share Tier B/C (frosted uses a quieter rim); `"solid"` and
`prefers-reduced-transparency` swap every `--gm-*` token to opaque fills + hairlines + no blur; `forced-colors` falls back
to `Canvas`/`CanvasText` with real borders. Press feedback everywhere = the tab bar gel (`scale(.97)` + `brightness(1.14)`,
spring `cubic-bezier(.34,1.56,.64,1)`); `prefers-reduced-motion` removes the transforms.

Rules: never a `backdrop-filter` inside another one's subtree (nested groups / beads use `--gm-fill-inner`, no filter);
never animate `backdrop-filter`; glass belongs on chrome, posters and artwork stay image-first.

## Lens budget (Tier A)

`lib/glass/navLens.ts`: `MAX_ACTIVE_LENSES = 3`. Every surface bound with `useNavLens` / `useGlassFloat` is a candidate.
Candidates that are on screen (IntersectionObserver), inside the size limits (min 24 px, per-surface `maxArea`) and not
covered by an open modal sheet compete by priority:
tab bar 100 > sheets / menus / toasts 90 > Back 80 > mini player 70 > page header 60 > default 50 (ties: first bound).
Losers keep the Tier A- frosted float material and carry `[data-lg-over]`. While a `GlassSheet` is open, only surfaces
inside the top-most sheet layer compete (the dimmed page underneath drops to frosted). Lenses of the legacy app-wide
`[data-lens]` engine (`lib/glass/lenses.ts`, now unused by default) count against the same budget.
Diagnostics > Glass shows mode, active lenses `n of 3`, which surfaces are lensed, over-budget count, refraction support,
reduced transparency / motion (live).

## Coverage

Legend: current = material before this pass. "flat" = `--jg-fill` translucent fill + 1px hairline, no rim/blur.

| Surface | File(s) | Current | Tier now | Done |
|---|---|---|---|---|
| Tab bar | `GlassTabBar.tsx`, `navglass.css` | A lens | A (priority 100) | yes (unchanged) |
| Back chip | `BackButton.tsx/.css` | A lens | A (priority 80) | yes |
| Library / Collections sticky header | `GlassHeaderSurface.*`, `Library.css` | A lens | A (priority 60) | yes |
| Mini player | `music/MiniPlayer.tsx` | A lens | A (priority 70) | yes |
| Player chrome (back, centre, bottom bar, up next) | `player/VideoPlayer.tsx`, `player.css` | A lens | A (3 in player, no tab bar) | yes (unchanged) |
| Player toast / offline chip / local warning | `VideoPlayer.tsx`, `player.css` | A- float | A- | unchanged (already float) |
| Player error card | `VideoPlayer.tsx` (`GlassPanel`) | `.glass` + app-wide lens | A- float, dark pinned, thick tint; details list Tier C | yes |
| Seek bar / volume | `SeekBar.tsx`, `player.css`, `GlassSlider` | white dot, plain rail | rail = well, thumb = glass bubble (swells + turns clear while scrubbing) | yes |
| GlassSheet (all sheets) | `GlassSheet.tsx`, `glass.css`, `surfaces.css` | `.glass--thick` + app-wide lens (any size up to 260k px²) | A- float material with sheet tint; lens only for dialog-sized sheets (<= 150k px², priority 90) | yes |
| Option sheets (player, landscape side panel, fullscreen portal) | `OptionSheet.tsx`, `player.css` | same as above | same, `dark` pinned | yes; landscape side panel + portal re-verified (e2e) |
| Interactive search sheet + release cards | `arr/InteractiveSearchSheet.tsx`, `arr.css` | sheet + surface cards with hairline border | sheet A-; cards = nested group (inner fill, inner rim, no blur); filter chips = beads; filter field = well | yes |
| Grab-anyway / delete / remove-from-queue / sign-out confirms | `InteractiveSearchSheet.tsx`, `ManageGroup.tsx`, `RequestsPage.tsx`, `Settings.tsx` | sheet + lens | A (small sheet lens) | yes |
| Request sheet | `arr/RequestSheet.tsx` | sheet | A- + nested group + wells + glass toggles | yes |
| Integration (Radarr/Sonarr) sheet, connection test result | `arr/IntegrationsSection.tsx` | sheet, `--jg-surface` box | A- ; `.arr-test` = nested group | yes |
| Fix CORS sheet | `arr/CorsHelpSheet.tsx` | sheet, code box on `--jg-surface` | A- ; code = Tier C dense; segmented = groove + bubble | yes |
| Track picker / Add audio tracks | `offline/TrackPicker.tsx` | sheet | A- | yes |
| Offline compat prompt | `ItemActions.tsx` | sheet | A- | yes |
| Now Playing / Queue sheets | `music/NowPlaying.tsx`, `QueueSheet.tsx` | full-height sheet | A- (too big for a lens); transport stays A float | yes |
| Menus (`GlassMenu`) | `GlassMenu.tsx` | `.glass--thick` + lens | A (priority 90, <= 120k px²) | yes (no current call site) |
| Song row menu | `music/music.css` | opaque `--jg-bg-elevated` | Tier C dense (it sits inside the song-list group, a backdrop root) | yes |
| Toasts (`GlassToast`) | `GlassToast.tsx` | `.glass--thick` + lens | A (priority 90) | yes |
| Login card | `pages/Login.tsx` (`GlassPanel thick`) | `.glass--thick` + lens | A- float, thick tint; fields = wells | yes |
| Install / update banners | `pwa/InstallBanner.tsx` (`GlassPanel`) | `.glass` | A- float, panel tint | yes |
| Settings groups (all sections) | `Settings.tsx/.css` | B-ish (blur + faint rim) | B group (alias `.settings__group`) | yes |
| Settings toggles | `.settings__switch` (Settings, ManageGroup, RequestSheet, Integrations, Requests confirm) | white disc on flat track | `.glass-toggle`: well track, glass bubble thumb, spring, gel stretch on press | yes |
| Appearance segmented (Glass / Wallpaper) | `GlassSettingsPicker.tsx` | flat track + thumb | groove + sliding bubble | yes |
| Diagnostics groups | `Diagnostics.tsx/.css` | B-ish | action groups B; result groups with long text = Tier C dense; new Glass group | yes |
| Downloads storage card + meter | `offline/DownloadsPage.tsx`, `offline.css` | B-ish, flat meter | B group; meter = well + accent fill with specular | yes |
| Downloads rows / Details panel | `offline.css` | B-ish list, flat details box | list = B group; play = bead; Details = recessed well inside the group (no second blur) | yes |
| Downloads warning banner | `offline.css` | `--jg-surface` | B group | yes |
| Requests page (Queue / Missing / Calendar) | `arr/RequestsPage.tsx`, `arr.css` | groups, flat segmented, flat icon buttons | groups B; segmented groove + bubble; icon buttons beads; progress = well | yes |
| ItemDetail actions (Play, Played, Favourite, Download) | `ItemActions.tsx`, `glass.css` | solid accent / flat | Play = accent glass pill; others = beads; Played / Favorited = tinted beads | yes |
| Manage in Radarr/Sonarr group | `arr/ManageGroup.tsx` | group + flat action buttons | B group; actions = beads (accent ink); toggles = glass toggles | yes |
| Genre / season chips | `ItemDetail.tsx` | flat | beads (season selected = accent glass) | yes |
| Cast avatars | `CastRow.tsx`, `media.css` | plain circle | image-first + glass ring (rim + specular above the photo) | yes |
| Home hero buttons (Resume, Details), Settings orb | `Hero.tsx`, `Home.tsx` | Details: app-wide lens on EVERY slide (5 lenses + tab bar = 6 live lenses) | Resume = accent glass; Details / Settings = `.glass-bead--media` (small blur, white ink); no lens | yes |
| Home library chips | `Home.tsx` | flat | beads | yes |
| Library segmented (Movies / Collections) | `components/media/Segmented.tsx` | flat track, static active pill | groove + sliding bubble thumb (spring) | yes |
| Library sort / genre selects, filter chips | `Library.tsx`, `Library.css` | flat | beads (selects keep a chevron) | yes |
| Search field | `Search.tsx` (`GlassInput`) | flat field | well; focus ring + lighter well while typing | yes |
| Recent search chips | `Search.tsx` | flat | beads | yes |
| Search request results (arr) | `arr/RequestSection.tsx` | group | B group; status pills unchanged (tinted) | yes |
| Music tabs (Albums / Artists / Playlists / Songs) | `MusicPage.tsx`, `music.css` | flat track + static pill | groove + sliding bubble (role=tab kept) | yes |
| Music library chips, Now Playing Download pill | `music.css` | flat | beads | yes |
| Album card play button | `music.css` | solid accent disc | accent glass orb | yes |
| Song list | `music.css` | B-ish | B group | yes |
| Requests chip badge, poster badges | `arr.css`, `media.css` | solid pills | accent glass rim; played badge = dark glass (no blur: grids would mean dozens of filters) | yes |
| Progress bars (cards, downloads, requests, storage, mini player) | various | flat rails | wells / dark glass rail on posters (hero progress left as is: it sits on the hero scrim) | yes |
| Skeleton loaders | `media.css` | opaque `--jg-bg-elevated` blocks | translucent glass placeholders (no blur) | yes |
| Row scroll arrows (desktop) | `media.css` | ad-hoc blur button | `.glass-bead--media` | yes |
| Media cards / posters / hero art / episode thumbs | `MediaCard.tsx`, `media.css` | image | **left alone** (image-first) | n/a |
| Detail page backdrop scrim, hero scrim, top scroll edge | `ItemDetail.css`, `media.css`, `Shell.css` | gradients | **left alone** (legibility scrims, not surfaces) | n/a |
| Overview / long body text on detail pages | `ItemDetail.css` | text on scrimmed art | **left alone** (no glass on reading text) | n/a |
| Empty / error states (`StateMessage`) | `media.css` | text on wallpaper | **left alone** (no container; buttons inside are beads) | n/a |
| Wallpaper | `wallpaper.css`, `GlassBackdrop.tsx` | ambient / aurora | **left alone** | n/a |

## Dead CSS removed

`glass.css`: old grouped-surface block, flat `.glass--control`, flat button / primary / chip / segmented-track fills,
indicator colours, slider thumb colours, input field fill + focus, sheet/menu/toast `--lg-fill` tints.
Page CSS: `background: var(--jg-surface)` on every group alias, flat `--jg-fill` backgrounds on beads, `.settings__switch`
styles (moved to `.glass-toggle`), `.miniplayer.glass` (dead: the mini player is a `.glass-float`), `.arr-isearch
.settings__group` hairline border, Library select chevron (moved next to the bead fill so it is not overwritten).

## Known limits

- Refraction (Tier A) is Chromium-only by design; everything else is CSS and behaves the same on WebKit / Gecko.
- Verified in headless desktop Chromium 158 with an Android UA (390x844 @2x), dark + light, liquid / frosted / solid
  spot checks. Not verified on a phone.
