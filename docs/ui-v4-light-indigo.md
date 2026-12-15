# BLA V4 — Light Indigo Dashboard UI

**Status:** current visual direction from 2026-12-15. It supersedes the
colour and shell treatment in `docs/ui-design-system.md` (V3 Teal &
Graphite). The V3 document remains useful for layout, density, status,
field-work, and honesty rules that V4 does not replace.

V4 is presentation only. It does not change schema, authentication,
permissions, lifecycle rules, warehouse isolation, finance logic, GPS
storage, or tracking APIs.

## Reference direction

The owner supplied reference screenshots and explicitly asked for that
indigo/violet colour family instead of teal. The resulting interface uses:

- a white grouped sidebar with small uppercase section labels;
- an indigo active navigation pill, left indicator, and trailing dot;
- a blue-violet gradient rounded-square brand mark with an Enterprise chip;
- a light grey canvas and white rounded cards with soft shadows;
- search plus pill quick actions in the top bar;
- KPI cards with uppercase labels, large tabular values, and tinted icon
  chips;
- status pills that always combine an icon with a text label;
- a two-column booking detail with labels and documentation in the right
  rail on wide screens.

## Colour tokens

Tokens live in `src/app/globals.css`. Existing token names were retained so
all role dashboards inherit the redesign without page-by-page colour forks.

| Token | Value | Job |
|---|---|---|
| `--color-primary` | `#4F46E5` | Primary action, active navigation, links, focus |
| `--color-primary-dark` | `#4338CA` | Hover and stronger indigo text |
| `--color-primary-light` | `#EEF2FF` | Selected navigation and brand tint |
| `--color-page` | `#F7F8FA` | Application canvas |
| `--color-card` | `#FFFFFF` | Cards, sidebar, controls |
| `--color-surface-2` | `#EEF1F6` | Quiet inset and hover surfaces |
| `--color-ink` | `#0F172A` | Headings and primary text |
| `--color-ink-2` | `#475569` | Secondary text |
| `--color-border` | `#E2E8F0` | Decorative card and divider borders |
| `--color-border-control` | `#718096` | Functional form-control boundaries |

Indigo is reserved for interaction, selection, and navigation. Green remains
success-only so a global colour change never turns operational success into
a brand state.

## Status colours

| Tone | Text | Background |
|---|---|---|
| Success | `#065F46` | `#D1FAE5` |
| Warning | `#92400E` | `#FEF3C7` |
| Danger | `#9F1239` | `#FFE4E6` |
| Information | `#1E40AF` | `#DBEAFE` |
| Neutral | `#475569` | `#F1F5F9` |

Statuses must remain icon plus label, never colour alone. Unknown backend
states must not be presented as success.

## Shape and elevation

- Standard controls use an 8px radius.
- Cards and major panels use a 16px radius.
- Pill shapes are reserved for top-bar shortcuts, badges, and selected
  filter-style controls.
- Cards use a soft two-layer shadow. Popovers use the stronger pop shadow.
- Focus is a 2px indigo outline with a 2px offset.

## Operational guardrails

- Do not fabricate trends, sparklines, progress denominators, ETAs, or
  all-clear states.
- Progress bars require a real numerator and denominator.
- Dense queues keep table density controls, tabular numerals, readable IDs,
  and permission-filtered navigation.
- Mobile field surfaces keep large touch targets and must not depend on
  hover-only actions.
- Print labels remain black on white with the real tracking identifier and
  QR payload.
- Decorative borders may be pale; form-control boundaries must stay visible.
