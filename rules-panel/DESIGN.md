# Operating design

## Direction
The daily review follows the approved compact tables (variant A). The entire
Baza i lokalizacje section retains the original navigation and styling.
Pricing, evidence sources, publication gates, authentication, baseline,
scraper and schedules stay unchanged.

## Structure
Four main sections: Pulpit, Ceny i rynek, Zasady cenowe, Baza i lokalizacje.
Price review defaults to a branch/date map; the branch table remains available.
A branch uses exact Excel bands 2, 3-4, 5-7 and 8-20 (market observations: the collected lengths, since 21.12.2026 8, 11 and 14).
A side panel explains all observed durations, the base/import rates, and current
minimum separately from the historical Excel decision. No averaging of rates.
The calendar shows MM, competitor and absolute daily gap for each selected
duration, followed by a week-by-week comparison. The dashboard uses the same
loaded report as the market workspace. The branch ranking and Top1 table
include ties and count only confirmed pairs of prices in their percentages.
The 3 vs 4 day view keeps market quotes separate from the shared Excel band.
Adjacent rental lengths with identical offers may share one reserve row.
Each individual scenario remains available.
Diagnostics and technical sources are disclosures; incident status remains
visible on the dashboard. Import/recommendations links retain their scoped IDs.

## Visual system
Local IBM Plex Sans 400/500/600 and IBM Plex Mono 500 for codes. Tabular numbers,
zero letter spacing, right-aligned numeric table columns. White and cool gray
surfaces, charcoal text, blue actions. The desktop menu is horizontal with
a charcoal background. Yellow marks the brand, active tab and navigation count.
Segments use a dark selection.
Each surface has one primary action. Repeated metric items may have a 6px radius;
sections remain unframed with hairline separators.

## Finish layer
`src/compact.css` follows `src/polish.css`. Scope all overrides to the
`.compact` shell to preserve Baza i lokalizacje. Loaded weights are
400/500/600, so no intermediate weights. Text is at least 12px (11px inside dense
grids). Dense desktop filters use 32px controls. Regular fields use 40px
controls (44px on phones) with a 3:1 border, a drawn
chevron and an accent focus edge; buttons use the single `--accent` blue. Numeric
headers align with their numbers. Rule and class lists sit in one 8px-radius sheet.
On phones, tabs stay on one scrollable row.

## Price language
The source gap is competitor minus MM; presentation is always MM minus competitor.
Positive is MM more expensive, negative cheaper. Preserve the actual sign even
inside the neutral +/-5 PLN range. Colors accompany a sign, value or state label.
Missing MM means a confirmed missing offer; hatched question marks mean no
confirmed data. No inference of pricing permission from a market gap alone.
Dates use Polish labels and weekdays. Large changes use PLN and a multiplier
instead of very large percentages. Local browser storage is not described as
shared between users/computers.

## Interaction and evidence
Native buttons, links, disclosure and dialogs; focus-visible and keyboard tabs.
Side panels use a mobile modal bottom sheet; up/down selects adjacent days in
the same band, Escape closes. Desktop/mobile page must not scroll horizontally.
Wide comparisons scroll inside their own container with a sticky first column.
Current rules (including draft) are not historical recommendation evidence.
Never substitute stale classes or mismatched runs; keep warnings, hashes,
confirmation gates and pinned Excel reuse. No new API endpoints or reads beyond
the existing shared market load.
