# Reference: Design System — "Quiet Luxury"

Loaded when: building or restyling any UI.

## 6. Design System: "Quiet Luxury"

The visual language is **"Warm Modern"** — minimalist, high-contrast, natural textures.

### 6.1. Color Palette (in `client/src/index.css`)

- **Primary (Warm Beige):** `#F5F1ED` (background), `#2D2D2D` (text)
- **Accent (Warm Steel):** `#8B7355` (wood/bronze tones)
- **Secondary (Stone Gray):** `#A9A9A9` (subtle accents)
- **Success (Earthy Green):** `#6B8E23` (project milestones)
- **Warning (Warm Amber):** `#D4A574` (alerts, budget impacts)

### 6.2. Typography

- **Headings:** `'Playfair Display', serif` (luxury, editorial)
- **Body:** `'Inter', sans-serif` (clean, modern)
- **Monospace:** `'Courier Prime', monospace` (data, ledgers)

### 6.3. Micro-Interactions

- Smooth transitions (300ms easing) on all interactive elements.
- Hover states: subtle scale (1.02x) and shadow elevation.
- Loading states: animated gradient pulse (not spinners).
- Tactile feedback: button press animations using Framer Motion.

### 6.4. Charts (Recharts 3)

- Colors and tooltip chrome come from `CHART_COLORS`, `CHART_TOOLTIP_STYLE`
  and `keepSeriesOrder` in `client/src/pages/admin/Analytics.tsx` — both
  dashboards import them. Every `<Tooltip>` takes
  `itemSorter={keepSeriesOrder}`: Recharts 3 otherwise sorts rows by name.
- Tooltip `formatter` values are `number | string | array` in v3 — coerce
  with `Number(v)` before formatting money or percentages.
- Bar event data and custom `shape` props carry the row on `payload`; v3
  drops a top-level `id`. Read task ids with `barTaskId()` (`lib/ganttMath`).
- Give charts stable `data` / prop references (no fresh `[]` defaults that
  feed effects) — a new reference every render can loop the chart store.
- jsdom has no layout: tests swap `ResponsiveContainer` for a fixed size
  (see `GanttDependencies.test.tsx`).

---
